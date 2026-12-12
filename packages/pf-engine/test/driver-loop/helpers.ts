// The driver loop's test harness (polyforge#286 dev.29 D2c), after Go driver_test.go / supervision_test.go: a
// scripted spawner (one entry per expected dispatch, FIFO), an event log recorder, a stepping clock and a driver
// over a fresh temp capsule. Every wait is bounded; no real process runs.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as capsule from '../../../execution/src/capsule/index.ts';
import type { driver } from '../../src/seams/index.ts';
import { Link } from '../../../session/src/supervise/index.ts';
import { StatusDone, StatusBlocked as HandoffBlocked, StatusFail, type Handoff } from '../../src/stepcall/index.ts';
import { FailExitHost, FailExitModel, Workflow, type DriverCore, type StepSpec } from '../../src/driver/state/index.ts';
import { ExitedError } from '../../src/driver/prompt/index.ts';
import { newDriver } from '../../src/driver/loop/driver.ts';

/** One scripted dispatch (Go fakeEntry). */
export interface FakeEntry {
  res?: Partial<driver.StepResult> | null;
  err?: unknown;
  /** block wait until the signal aborts or terminate runs */
  hold?: boolean;
  /** what a held wait rejects with when its signal aborts (default: the signal's reason) */
  cancelErr?: unknown;
  /** makes spawnStep itself reject (a harness that died at startup) */
  spawnErr?: unknown;
  /** runs inside wait before the result is answered (the step's work on the tree) */
  act?: () => void | Promise<void>;
}

export class FakeRun implements driver.StepRun {
  terminated = false;
  readonly #release = Promise.withResolvers<void>();
  readonly sp: driver.StepSpawn;
  readonly e: FakeEntry;
  constructor(sp: driver.StepSpawn, e: FakeEntry) {
    this.sp = sp;
    this.e = e;
  }

  async wait(signal: AbortSignal): Promise<driver.StepResult> {
    if (this.e.hold) {
      const aborted = new Promise<'aborted'>((resolve) => {
        if (signal.aborted) resolve('aborted');
        else signal.addEventListener('abort', () => resolve('aborted'), { once: true });
      });
      if ((await Promise.race([aborted, this.#release.promise.then(() => 'released' as const)])) === 'aborted') {
        throw this.e.cancelErr ?? signal.reason;
      }
    }
    if (this.e.act) await this.e.act();
    if (!this.e.res) throw this.e.err;
    return {
      wiID: this.sp.wiID ?? '',
      stepID: this.sp.stepID ?? '',
      spawnN: this.sp.spawnN ?? 0,
      outcome: '',
      output: null,
      blocker: null,
      intent: null,
      submittedAt: null,
      handoff: null,
      handoffCall: 0,
      ...this.e.res,
    } as driver.StepResult;
  }

  async terminate(boundMs: number): Promise<void> {
    void boundMs;
    this.terminated = true;
    this.#release.resolve();
  }
}

/** Go fakeSpawner: one script entry per spawnStep call; an exhausted script rejects. */
export class FakeSpawner implements driver.StepSpawner {
  readonly spawns: driver.StepSpawn[] = [];
  readonly runs: FakeRun[] = [];
  script: FakeEntry[];
  constructor(script: FakeEntry[] = []) {
    this.script = script;
  }

  async spawnStep(signal: AbortSignal, sp: driver.StepSpawn): Promise<driver.StepRun> {
    void signal;
    const e = this.script.shift();
    if (e === undefined) throw new Error(`fake spawner: script exhausted (step "${sp.stepID}", spawn ${sp.spawnN})`);
    this.spawns.push(sp);
    if (e.spawnErr !== undefined) throw e.spawnErr;
    const run = new FakeRun(sp, e);
    this.runs.push(run);
    return run;
  }

  /** Go dispatched(): `step@n(resume=bool)` per spawn. */
  dispatched(): string[] {
    return this.spawns.map((sp) => `${sp.stepID}@${sp.spawnN}(resume=${sp.resume ?? false})`);
  }
}

export interface LoggedEvent {
  wi: string;
  kind: string;
  body: Record<string, unknown>;
}

/** Go eventLog: records every appended event. */
export class EventLog implements driver.EventLogger {
  readonly entries: LoggedEvent[] = [];
  fail: Error | null = null;
  async append(wi: string, kind: string, body: unknown): Promise<void> {
    if (this.fail !== null) throw this.fail;
    this.entries.push({ wi, kind, body: (body ?? {}) as Record<string, unknown> });
  }
  kinds(): string[] {
    return this.entries.map((e) => e.kind);
  }
  count(kind: string): number {
    return this.entries.filter((e) => e.kind === kind).length;
  }
}

/** A clock that advances one second per read (Go transition_test.go clock). */
export function steppingClock(start = '2026-09-20T08:00:00Z', stepMs = 1_000): () => Date {
  let t = Date.parse(start);
  return () => {
    t += stepMs;
    return new Date(t);
  };
}

/** handoffOf: the accepted hand-off the station records on the call ledger, as a run's wait answers it. */
export function handoffOf(status: string, reason = ''): Handoff {
  return reason === '' ? { status } : { status, reason };
}
export const done = (): FakeEntry => ({ res: { handoff: handoffOf(StatusDone) } });
export const gateFAIL = (): FakeEntry => ({ res: { handoff: handoffOf(StatusFail, 'tests red') } });
export const incomplete = (): FakeEntry => ({ res: { handoff: handoffOf(HandoffBlocked, 'build dependency unavailable') } });

/** Go supervision_test.go exitErr: a dispatch whose process exited without a hand-off. */
export const exitEntry = (code: number, lastError: string, turnError = false): FakeEntry => ({
  err: new ExitedError({ step: 's', spawnN: 1, exitCode: code, lastError, turnError }),
});

/** Go failEntryFor: an exit the classifier archives as cause (model / host class, else a crash: exit_other). */
export function failEntryFor(cause: string): FakeEntry {
  switch (cause) {
    case FailExitModel:
      return exitEntry(1, 'model not found');
    case FailExitHost:
      return exitEntry(1, 'no space left on device');
    default:
      return exitEntry(137, '');
  }
}

export const spec = (id: string): StepSpec => ({ id });
export const gateSpec = (id: string, target: string): StepSpec => ({ id, gate: true, onFail: { target } });
export const testLane = (maxRewinds: number, ...steps: StepSpec[]): Workflow => new Workflow({ steps, maxRewinds });

export interface Env {
  d: DriverCore;
  sp: FakeSpawner;
  log: EventLog;
  link: Link;
  dir: string;
  execPath: string;
  cleanup(): Promise<void>;
}

/** Go runEnv/newSupEnv: a driver over a fresh temp capsule and a scripted spawner (mod edits the config first). */
export async function runEnv(steps: StepSpec[], mod?: (cfg: driver.Config) => void): Promise<Env> {
  const dir = await mkdtemp(join(tmpdir(), 'd2c-'));
  const execPath = join(dir, capsule.ExecutionJSON);
  const sp = new FakeSpawner();
  const log = new EventLog();
  const link = new Link('wi_run');
  const cfg: driver.Config = {
    wi: { id: 'wi_run', capsuleDir: dir, bundleName: 'b' },
    execPath,
    workflow: testLane(4, ...steps),
    spawner: sp,
    log,
    link,
    sleep: async () => undefined,
  };
  mod?.(cfg);
  let d: DriverCore;
  try {
    d = await newDriver(cfg);
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
  return { d, sp, log, link, dir, execPath, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/** Polls cond every 2 ms for up to 5 s (Go waitUntil). */
export async function waitUntil(what: string, cond: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}
