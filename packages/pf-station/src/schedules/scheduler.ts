// scheduler.ts — the Cell's schedules: which ones this host runs (the catalog) and when (the clock). The catalog is
// the Bundle's built-in schedules (workflows/_schedules/), each mapped workspace's own (.polyforge/schedules/) and
// the schedules installed in each project the Cell serves (the AIHub registry, kind schedule, fetched by content hash
// into <data-dir>/schedules/cache/). A built-in schedule runs unless this host switched it off (an opt-in one only
// once this host switched it on); any other runs only at the exact content this host's operator confirmed
// (scheduleconfirm.ts) — a changed file waits for a new confirmation. A project-scoped schedule runs once per project it applies to, a global one once per Cell.
//
// The clock ticks every second; a schedule whose run is still going skips its next fire. An interval fires one
// interval after the schedule entered the catalog and every interval after its last start; a cron expression fires
// at each matching UTC minute. Nothing here is persisted but the run log: a restart starts the intervals afresh.
//
// A run's params are the schedule's declared ones, each overridden by the project's workspace yaml
// (schedules.<project>.<name>.params), read at every run so an edit needs no restart. Only declared params are
// overridden; a global schedule reads a project's values through run.paramsFor.

import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { decodeWorkflowArchive, workflowArchiveHash } from '@polyforge/pf-core/aihub';
import type { api } from '@polyforge/pf-core/contract';
import type { WorkspaceConfig } from '@polyforge/pf-core/config';
import { errorText } from '@polyforge/pf-core/errors';
import {
  BuiltinSchedulesDir, builtinOn, cronMatches, isConfirmed, loadSchedule, nextCron, parseCron, readScheduleRecord, ScheduleScopeGlobal, scheduleDirs,
  scheduleHash, WorkspaceSchedulesDir, type ContractError, type Schedule, type ScheduleRecord,
} from '@polyforge/pf-core/workflow';
import { firedToday, RunLog } from './runlog.ts';
import { RunCheckError, runOnce, takeScheduleLock, type RunHub, type RunRecord } from './runner.ts';
import type { BuiltinRun } from './landingbatches.ts';

/** The built-in handlers the Bundle's schedules name (workflows/_schedules/<name>/schedule.yaml). */
export const BuiltinPullReady = 'pull-ready';
export const BuiltinAlertsScan = 'alerts-scan';
export const BuiltinBranchSweep = 'branch-sweep';
export const BuiltinPrepCascade = 'prep-cascade';

export const SourceBuiltin = 'builtin';
export const SourceWorkspace = 'workspace';
export const SourceInstalled = 'installed';

export const StateActive = 'active';
export const StateUnconfirmed = 'unconfirmed';
export const StateDisabled = 'disabled';
export const StateInvalid = 'invalid';

/** How often the catalog is read again, and the clock's tick. */
export const CatalogEveryMs = 60_000;
export const TickMs = 1_000;

/** One schedule this Cell knows, for one project ('' = global). */
export interface ScheduleEntry {
  key: string;
  name: string;
  source: string;
  project: string;
  dir: string;
  hash: string;
  /** the registry version an installed one is (0 otherwise) */
  version: number;
  schedule: Schedule | null;
  errors: ContractError[];
  state: string;
  /** the check's working directory */
  cwd: string;
}

/** The registry calls the catalog makes. */
export interface CatalogHub {
  projectSchedules(project: string): Promise<api.WorkflowInstallsList>;
  workflowArchive(contentHash: string): Promise<Uint8Array>;
}

/** What the scheduler reads from its Cell. */
export interface SchedulerDeps {
  dataDir: string;
  /** the Bundle's workflows dir ('' = none) */
  workflowsDir: string;
  projects(): string[];
  workspaceFor(project: string): string;
  workspaces(): string[];
  hub: RunHub & CatalogHub;
  /** the built-in handlers by name; a built-in schedule naming another is invalid */
  builtins: Readonly<Record<string, (run: BuiltinRun) => Promise<void>>>;
  submit(wi: string): Promise<void>;
  env: Readonly<Record<string, string | undefined>>;
  log(line: string): void;
  now(): number;
  /** false while the Cell must start nothing (shutting down) */
  admit(): boolean;
  /** the project's workspace yaml (null = none); a refusal leaves the declared params */
  workspaceConfig?(project: string): Promise<WorkspaceConfig | null>;
}

interface Clock {
  nextAt: number;
  running: boolean;
  last: RunRecord | null;
}

function hex(hash: string): string {
  return hash.replace(/^sha256:/, '');
}

export class Scheduler {
  readonly #d: SchedulerDeps;
  readonly #log: RunLog;
  #entries: ScheduleEntry[] = [];
  readonly #clocks = new Map<string, Clock>();
  #timer: ReturnType<typeof setInterval> | null = null;
  #lastCatalog = 0;
  #reading: Promise<void> | null = null;
  readonly #noted = new Map<string, string>();
  readonly #running = new Set<Promise<unknown>>();

  constructor(deps: SchedulerDeps) {
    this.#d = deps;
    this.#log = new RunLog(deps.dataDir);
  }

  get runLog(): RunLog {
    return this.#log;
  }

  /** start: reads the catalog and starts the clock. */
  start(): void {
    if (this.#timer !== null) return;
    void this.refresh();
    this.#timer = setInterval(() => this.tick(), TickMs);
  }

  /** stop: no new run starts; resolves once the runs under way end. */
  async stop(): Promise<void> {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    await Promise.allSettled([...this.#running]);
  }

  entries(): readonly ScheduleEntry[] {
    return this.#entries;
  }

  /** paramsFor: declared, each param the project's workspace yaml sets for the schedule name taking its value. */
  async paramsFor(name: string, declared: Readonly<Record<string, string>>, project: string): Promise<Record<string, string>> {
    const out = { ...declared };
    if (project === '' || this.#d.workspaceConfig === undefined) return out;
    let set: Map<string, string> | undefined;
    try {
      set = (await this.#d.workspaceConfig(project))?.schedules?.get(project)?.get(name);
    } catch {
      return out;
    }
    for (const [k, v] of set ?? []) if (Object.hasOwn(out, k)) out[k] = v;
    return out;
  }

  /** builtinParamFor: a built-in schedule's parameter for project, the Bundle's value under its workspace yaml ('' when absent). */
  async builtinParamFor(name: string, key: string, project: string): Promise<string> {
    const s = this.#entries.find((e) => e.source === SourceBuiltin && e.name === name)?.schedule;
    if (s === undefined || s === null) return '';
    return (await this.paramsFor(name, s.params, project))[key] ?? '';
  }

  lastRun(key: string): RunRecord | null {
    return this.#clocks.get(key)?.last ?? null;
  }

  /** refresh: the catalog read again (one read at a time; a caller during one awaits it). */
  refresh(): Promise<void> {
    if (this.#reading !== null) return this.#reading;
    this.#reading = this.#readCatalog().catch((err) => this.#note('catalog', `daemon: schedules: the catalog could not be read: ${errorText(err)}`)).finally(() => {
      this.#reading = null;
      this.#lastCatalog = this.#d.now();
    });
    return this.#reading;
  }

  #note(topic: string, line: string): void {
    if (this.#noted.get(topic) === line) return;
    this.#noted.set(topic, line);
    this.#d.log(line);
  }

  async #readCatalog(): Promise<void> {
    let rec: ScheduleRecord;
    try {
      rec = await readScheduleRecord(this.#d.dataDir);
    } catch (err) {
      this.#note('record', `daemon: schedules: ${errorText(err)}; no schedule but the built-in ones runs`);
      rec = { version: 1, confirmed: [], disabled: [], enabled: [] };
    }
    const projects = this.#d.projects();
    const out: ScheduleEntry[] = [];
    const add = (name: string, source: string, dir: string, version: number, builtin: boolean, onlyProject: string | null): void => {
      const { schedule, errors } = loadSchedule(dir, { builtin });
      let hash = '';
      try {
        hash = scheduleHash(dir);
      } catch {
        hash = '';
      }
      const targets = schedule !== null && schedule.scope === ScheduleScopeGlobal ? [''] : onlyProject !== null ? [onlyProject] : projects;
      for (const project of targets) {
        let state = StateActive;
        if (schedule === null || (builtin && schedule.builtin !== '' && this.#d.builtins[schedule.builtin] === undefined)) state = StateInvalid;
        else if (builtin && !builtinOn(rec, name, schedule.optIn)) state = StateDisabled;
        else if (!builtin && !isConfirmed(rec, name, hash)) state = StateUnconfirmed;
        const ws = project === '' ? '' : this.#workspace(project);
        out.push({
          key: `${source}:${name}@${project || '*'}`, name, source, project, dir, hash, version, schedule, errors, state,
          cwd: ws !== '' ? ws : this.#d.dataDir,
        });
      }
    };
    if (this.#d.workflowsDir !== '') {
      for (const dir of scheduleDirs(join(this.#d.workflowsDir, BuiltinSchedulesDir))) add(dir.split('/').pop()!, SourceBuiltin, dir, 0, true, null);
    }
    for (const ws of this.#d.workspaces()) {
      const mine = projects.filter((p) => this.#workspace(p) === ws);
      for (const dir of scheduleDirs(join(ws, '.polyforge', WorkspaceSchedulesDir))) {
        for (const p of mine) add(dir.split('/').pop()!, SourceWorkspace, dir, 0, false, p);
      }
    }
    for (const project of projects) {
      let installs: api.WorkflowInstall[];
      try {
        installs = (await this.#d.hub.projectSchedules(project)).installs ?? [];
      } catch (err) {
        this.#note(`installs:${project}`, `daemon: schedules: project ${project}'s installed schedules could not be read: ${errorText(err)}`);
        continue;
      }
      this.#noted.delete(`installs:${project}`);
      for (const inst of installs) {
        try {
          const dir = await this.#cached(inst);
          add(inst.name, SourceInstalled, dir, inst.version, false, project);
        } catch (err) {
          this.#note(`fetch:${inst.content_hash}`, `daemon: schedules: ${inst.name}@v${inst.version} could not be fetched: ${errorText(err)}`);
        }
      }
    }
    const keys = new Set(out.map((e) => e.key));
    for (const k of [...this.#clocks.keys()]) if (!keys.has(k)) this.#clocks.delete(k);
    for (const e of out) {
      if (e.state === StateInvalid) this.#note(`invalid:${e.key}`, `daemon: schedules: ${e.name} (${e.source}) does not run: ${e.errors.length > 0 ? e.errors.map((x) => x.code + ' ' + x.message).join('; ') : `no built-in handler ${e.schedule?.builtin}`}`);
    }
    this.#entries = out;
  }

  #workspace(project: string): string {
    try {
      return this.#d.workspaceFor(project);
    } catch {
      return '';
    }
  }

  /** #cached: an installed version's directory, fetched by its content hash and verified once. */
  async #cached(inst: api.WorkflowInstall): Promise<string> {
    const root = join(this.#d.dataDir, 'schedules', 'cache', hex(inst.content_hash));
    const dir = join(root, inst.name);
    if (existsSync(join(dir, 'schedule.yaml'))) return dir;
    const archive = await this.#d.hub.workflowArchive(inst.content_hash);
    if (workflowArchiveHash(archive) !== inst.content_hash) throw new Error(`its archive does not hash to ${inst.content_hash}`);
    const files = decodeWorkflowArchive(archive);
    await mkdir(join(this.#d.dataDir, 'schedules', 'cache'), { recursive: true });
    const tmp = await mkdtemp(join(this.#d.dataDir, 'schedules', 'cache', '.tmp-'));
    try {
      for (const f of files) {
        const p = join(tmp, inst.name, f.path);
        await mkdir(dirname(p), { recursive: true });
        await writeFile(p, f.bytes, { mode: f.path.startsWith('scripts/') ? 0o755 : 0o644 });
      }
      await mkdir(root, { recursive: true });
      await rename(join(tmp, inst.name), dir);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
    return dir;
  }

  /** tick: the catalog when due, then every active schedule whose time came. */
  tick(): void {
    const now = this.#d.now();
    if (now - this.#lastCatalog >= CatalogEveryMs) void this.refresh();
    if (!this.#d.admit()) return;
    for (const e of this.#entries) {
      if (e.state !== StateActive || e.schedule === null) continue;
      const c = this.#clock(e, now);
      if (c.running || now < c.nextAt) continue;
      void this.fire(e, new Date(now));
    }
  }

  #clock(e: ScheduleEntry, now: number): Clock {
    let c = this.#clocks.get(e.key);
    if (c === undefined) {
      c = { nextAt: this.#next(e.schedule!, now), running: false, last: null };
      this.#clocks.set(e.key, c);
    }
    return c;
  }

  #next(s: Schedule, from: number): number {
    if (s.everyMs > 0) return from + s.everyMs;
    const n = nextCron(parseCron(s.cron), new Date(from));
    return n === null ? Number.MAX_SAFE_INTEGER : n.getTime();
  }

  /** fire: one run of e now (the clock's, or the operator's); a run already going answers null. */
  async fire(e: ScheduleEntry, at: Date): Promise<RunRecord | null> {
    const c = this.#clock(e, at.getTime());
    if (c.running) return null;
    c.running = true;
    const s = e.schedule!;
    const work = (async (): Promise<RunRecord | null> => {
      try {
        if (s.builtin !== '') {
          const lock = s.lock ? await takeScheduleLock(this.#d.hub, s.name, e.project, this.#d.log) : null;
          if (lock !== null && !('release' in lock)) {
            if ('error' in lock) this.#d.log(`daemon: schedule ${s.name} (${e.project || 'global'}): ${lock.error}`);
            return null;
          }
          try {
            // a global run reads no yaml before its handler starts: a project's values come through paramsFor
            const params = e.project === '' ? { ...s.params } : await this.paramsFor(s.name, s.params, e.project);
            const paramsFor = (project: string) => this.paramsFor(s.name, s.params, project);
            await this.#d.builtins[s.builtin]!({ name: s.name, project: e.project, params, fire: at, paramsFor });
          } finally {
            await lock?.release();
          }
          return null;
        }
        const runs = await this.#log.read().catch(() => [] as RunRecord[]);
        const rec = await runOnce({
          schedule: { ...s, params: await this.paramsFor(s.name, s.params, e.project) }, source: e.source, project: e.project, cwd: e.cwd, fire: at, firedToday: firedToday(runs, s.name, e.project, at),
          env: this.#d.env, hub: this.#d.hub, submit: (wi) => this.#d.submit(wi), log: this.#d.log, now: this.#d.now,
        });
        c.last = rec;
        await this.#log.append(rec).catch((err) => this.#d.log(`daemon: schedules: the run log could not be written: ${errorText(err)}`));
        if (rec.result === RunCheckError || rec.result === 'action_error') this.#d.log(`daemon: schedule ${s.name} (${e.project || 'global'}): ${rec.result}: ${rec.detail}`);
        return rec;
      } catch (err) {
        this.#d.log(`daemon: schedule ${s.name} (${e.project || 'global'}): ${errorText(err)}`);
        return null;
      } finally {
        c.running = false;
        c.nextAt = this.#next(s, this.#d.now());
        if (s.cron !== '' && cronMatches(parseCron(s.cron), at)) c.nextAt = Math.max(c.nextAt, Math.floor(at.getTime() / 60_000) * 60_000 + 60_000);
      }
    })();
    this.#running.add(work);
    void work.finally(() => this.#running.delete(work));
    return work;
  }
}
