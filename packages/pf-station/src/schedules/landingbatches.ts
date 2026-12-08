// landingbatches.ts — the built-in handler landing-batches: one project's lines of batches (its default branch, and
// the children branch of every open epic) each get a batch work item once enough landings came after the line's last
// batch. Per line: a batch still unfinished on it skips it; the landings since the newest done batch's end (its
// record's `main`) are counted by the batch lane's own counter (the one reading of a landing the lane's steps share)
// over this host's bare copies of the project's repos; a fire files the batch ready on the lane (a schedule's create:
// AIHub takes the ready status off the station's signed schedule stamp), once per line and previous batch (the
// idempotency key), whichever host fires first.
//
// The lane, its counter, the threshold and the attrs key a batch names its line under are the schedule's params,
// never this file's. The copies live under <data-dir>/landing-cache/<project>/<repo>.git, apart from any clone a
// person works in.
//
// Reach: the scheduler only; a step or task agent reaches no part of it.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CreateWorkItemRequest } from '@polyforge/pf-core/aihub';
import { wistatus, type api } from '@polyforge/pf-core/contract';
import { at as crashAt } from '@polyforge/pf-core/crashpoint';
import { errorText } from '@polyforge/pf-core/errors';
import { BatchAttr, childrenBranchTarget, frozenSince, ReleaseBundle, type GateWorkItem } from '@polyforge/pf-core/workflow';
import { command, env as gitEnv } from '@polyforge/pf-engine/taskrepo';

/** The handler's name (a Bundle schedule's run.builtin). */
export const BuiltinLandingBatches = 'landing-batches';
/** The landings that start a batch when the schedule's params name none. */
export const DefaultLandings = 3;
/** The work items read per list (a line's batches, an epic lane's epics, the version tickets). */
export const ListLimit = 1000;
/** How long one git call or one count may take. */
export const GitTimeoutMs = 120_000;
export const CountTimeoutMs = 300_000;

/** One run of a built-in schedule: its name, its project ('' for a global one), its params and the fire slot. */
export interface BuiltinRun {
  name: string;
  project: string;
  params: Readonly<Record<string, string>>;
  fire: Date;
  /** a project's params (a global schedule's run: the declared ones under that project's workspace yaml) */
  paramsFor?(project: string): Promise<Readonly<Record<string, string>>>;
}

/** The AIHub calls the trigger makes (the Cell's machine-signed client). */
export interface LandingBatchesHub {
  getProject(idOrName: string): Promise<Buffer | null>;
  listWorkItems(f: { project?: string; bundle?: string; limit?: number }): Promise<api.WorkItem[] | null>;
  /** source: the station's stamp, sent signed so AIHub takes it */
  createWorkItemIdempotent(req: CreateWorkItemRequest, source?: string): Promise<{ workItem: api.WorkItem; created: boolean }>;
}

/** What the trigger reads from its Cell. */
export interface LandingBatchesDeps {
  dataDir: string;
  /** the Bundle's workflows dir: the counter param is a path under it */
  workflowsDir: string;
  hub: LandingBatchesHub;
  /** the project's epic lanes (the lane set's lanes declaring epic and children_branch) */
  epicLanes(project: string): { name: string; childrenBranch: string }[];
  log(line: string): void;
  /** the Python the counter runs under (default python3 on PATH) */
  python?: string;
}

/** One line of batches: its branch ('' = each repo's default branch). */
interface Line {
  branch: string;
  frozen: boolean;
}

/** The answer of the counter (`<counter> count --json`): its details. */
interface CountDetails {
  heads?: Record<string, string>;
  landing_count?: number;
  threshold?: number;
  fire?: boolean;
  landings?: { repo?: string; sha?: string; tickets?: string[]; how?: string }[];
}

function attrsOf(it: api.WorkItem): Record<string, unknown> {
  return it.attrs !== null && typeof it.attrs === 'object' ? it.attrs : {};
}

function objectAt(o: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const v = o[key];
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** The branch a batch work item names under startKey, else its record's ('' = the default branch). */
export function batchBranch(it: api.WorkItem, startKey: string): string {
  for (const key of [startKey, BatchAttr]) {
    const b = objectAt(attrsOf(it), key)?.branch;
    if (typeof b === 'string' && b !== '') return b;
  }
  return '';
}

/** A repo name safe as one path element of the cache. */
function safeName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name) && !name.endsWith('.git');
}

async function git(dir: string, ...args: string[]): Promise<string> {
  const r = await command(AbortSignal.timeout(GitTimeoutMs), gitEnv(null), dir, ...args).run();
  if (r.err) {
    const msg = r.stderr.trim();
    throw new Error(`git ${args[0] ?? ''}: ${msg !== '' ? msg : r.err.message}`, { cause: r.err });
  }
  return r.stdout;
}

/** One repo's remote: its default branch and the heads it carries (ls-remote). */
async function remoteHeads(cwd: string, url: string): Promise<{ defaultBranch: string; heads: Set<string> }> {
  const out = await git(cwd, 'ls-remote', '--symref', '--', url, 'HEAD', 'refs/heads/*');
  let defaultBranch = '';
  const heads = new Set<string>();
  for (const line of out.split('\n')) {
    const sym = /^ref: refs\/heads\/(\S+)\tHEAD$/.exec(line);
    if (sym !== null) defaultBranch = sym[1]!;
    const head = /^[0-9a-f]{40,64}\trefs\/heads\/(\S+)$/.exec(line);
    if (head !== null) heads.add(head[1]!);
  }
  return { defaultBranch, heads };
}

/** runCount: the counter over the copies — exit 0 fires, 1 does not; anything else rejects. */
function runCount(python: string, script: string, args: string[], cwd: string): Promise<{ code: number; details: CountDetails }> {
  return new Promise((resolve, reject) => {
    const env: Record<string, string> = {};
    for (const kv of gitEnv(null)) {
      const i = kv.indexOf('=');
      if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1);
    }
    const p = spawn(python, [script, 'count', ...args, '--json'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let err = '';
    const timer = setTimeout(() => p.kill('SIGKILL'), CountTimeoutMs);
    p.stdout.on('data', (c: Buffer) => out.push(c));
    p.stderr.on('data', (c: Buffer) => {
      err = (err + c.toString('utf8')).slice(-2000);
    });
    p.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      let details: CountDetails = {};
      try {
        const line = Buffer.concat(out).toString('utf8').trim().split('\n').pop() ?? '';
        const doc = JSON.parse(line) as { details?: CountDetails };
        details = doc.details ?? {};
      } catch {
        // judged by the exit code below
      }
      if (code === 0 || code === 1) resolve({ code, details });
      else reject(new Error(`the count exited ${code ?? 'on a signal'}${err.trim() !== '' ? ': ' + err.trim().split('\n').pop() : ''}`));
    });
  });
}

/**
 * landingBatches: the handler bound to its Cell's deps — one run over one project. A line that cannot be judged
 * (a repo unreachable, a count that fails) is logged and skipped; the others still run.
 */
export function landingBatches(d: LandingBatchesDeps): (run: BuiltinRun) => Promise<void> {
  const noted = new Map<string, string>();
  const note = (topic: string, line: string): void => {
    if (noted.get(topic) === line) return;
    noted.set(topic, line);
    d.log(line);
  };
  return async (run) => {
    const project = run.project;
    if (project === '') return;
    const lane = run.params.lane ?? '';
    const startKey = run.params.attr ?? '';
    const counter = run.params.counter ?? '';
    const title = run.params.title ? run.params.title + ' ' : '';
    if (lane === '' || startKey === '' || counter === '') throw new Error('the schedule names no lane, attr or counter param');
    const landings = Number.parseInt(run.params.landings ?? '', 10);
    const threshold = Number.isInteger(landings) && landings >= 1 ? landings : DefaultLandings;
    const raw = await d.hub.getProject(project);
    const repos = ((raw === null ? null : (JSON.parse(raw.toString('utf8')) as { repos?: api.ProjectRepo[] | null }))?.repos ?? [])
      .filter((r) => safeName(r.name) && r.url !== '');
    if (repos.length === 0) return;
    const batches = (await d.hub.listWorkItems({ project, bundle: lane, limit: ListLimit })) ?? [];
    const lines: Line[] = [];
    // the default line: frozen once an open version ticket's gate found its milestone finished
    const versions = (await d.hub.listWorkItems({ project, bundle: ReleaseBundle, limit: ListLimit })) ?? [];
    lines.push({ branch: '', frozen: frozenSince(versions as unknown as GateWorkItem[]) !== '' });
    for (const epic of d.epicLanes(project)) {
      for (const it of (await d.hub.listWorkItems({ project, bundle: epic.name, limit: ListLimit })) ?? []) {
        if (wistatus.isTerminal(it.status)) continue;
        const b = childrenBranchTarget(epic.childrenBranch, it.seq, project);
        if (!lines.some((l) => l.branch === b)) lines.push({ branch: b, frozen: false });
      }
    }
    const cache = join(d.dataDir, 'landing-cache', project);
    await mkdir(cache, { recursive: true, mode: 0o700 });
    // each repo's copy brought up to date for every line at once
    const remotes = new Map<string, { defaultBranch: string; heads: Set<string> }>();
    for (const r of repos) {
      const dir = join(cache, r.name + '.git');
      try {
        if (!existsSync(join(dir, 'HEAD'))) await git(cache, 'init', '--quiet', '--bare', '--template=', dir);
        remotes.set(r.name, await remoteHeads(dir, r.url));
      } catch (err) {
        note(`remote:${project}:${r.name}`, `daemon: schedule ${run.name} (${project}): ${r.name} is not read: ${errorText(err)}`);
      }
    }
    const first = remotes.get(repos[0]!.name)?.defaultBranch ?? '';
    if (first === '') return;
    const label = (l: Line): string => (l.branch === '' ? first : l.branch);
    for (const r of repos) {
      const rem = remotes.get(r.name);
      if (rem === undefined) continue;
      const dir = join(cache, r.name + '.git');
      const specs = ['+refs/tags/green/*:refs/tags/green/*'];
      for (const l of lines) {
        const src = l.branch === '' ? rem.defaultBranch : l.branch;
        if (src !== '' && rem.heads.has(src)) specs.push(`+refs/heads/${src}:refs/remotes/origin/${label(l)}`);
        else await git(dir, 'update-ref', '-d', `refs/remotes/origin/${label(l)}`).catch(() => '');
      }
      try {
        await git(dir, 'fetch', '--quiet', '--no-tags', '--force', '--', r.url, ...specs);
        noted.delete(`fetch:${project}:${r.name}`);
      } catch (err) {
        note(`fetch:${project}:${r.name}`, `daemon: schedule ${run.name} (${project}): ${r.name} is not fetched: ${errorText(err)}`);
      }
    }
    const script = join(d.workflowsDir, counter);
    for (const l of lines) {
      const name = label(l);
      const mine = batches.filter((b) => {
        const bb = batchBranch(b, startKey);
        return (bb === first ? '' : bb) === l.branch;
      }).sort((a, b) => b.seq - a.seq);
      if (mine.some((b) => !wistatus.isTerminal(b.status))) continue; // one unfinished batch per line
      const finished = mine[0];
      const done = mine.find((b) => b.status === wistatus.StatusDone && objectAt(attrsOf(b), BatchAttr) !== null);
      const rec = done === undefined ? null : objectAt(attrsOf(done), BatchAttr);
      const main = (rec === null ? null : objectAt(rec, 'main')) ?? {};
      const from = join(cache, `.from-${process.pid}.json`);
      await writeFile(from, JSON.stringify(main), { mode: 0o600 });
      const args = ['--branch', name, '--project', project, '--from', from, '--landings', String(threshold)];
      for (const r of repos) if (remotes.has(r.name)) args.push('--repo', `${r.name}=${join(cache, r.name + '.git')}`);
      if (l.frozen) args.push('--frozen');
      let count: { code: number; details: CountDetails };
      try {
        count = await runCount(d.python ?? 'python3', script, args, cache);
        noted.delete(`count:${project}:${name}`);
      } catch (err) {
        note(`count:${project}:${name}`, `daemon: schedule ${run.name} (${project}): the landings on ${name} are not counted: ${errorText(err)}`);
        continue;
      }
      if (count.code !== 0) continue;
      const n = count.details.landing_count ?? 0;
      const after = finished?.id ?? 'none';
      const start: Record<string, unknown> = { trigger: { landings: n, frozen: l.frozen, heads: count.details.heads ?? {} } };
      if (l.branch !== '') start.branch = l.branch;
      const list = (count.details.landings ?? []).slice(0, 20).map((x) => `- ${x.repo ?? ''} ${(x.sha ?? '').slice(0, 12)} ${(x.tickets ?? []).join(' ') || x.how || ''}`.trimEnd());
      const req: CreateWorkItemRequest = {
        project,
        goal: `${title}${name}：${n} 次落地`,
        content:
          `由内置定时任务 ${run.name} 起批：${name} 在上一批（${finished?.slug || finished?.id || '无'}）之后有 ${n} 次落地` +
          `，门槛 ${count.details.threshold ?? threshold}${l.frozen ? '（封版中：每次落地起一批）' : ''}。\n\n${list.join('\n')}\n`,
        bundle_name: lane,
        status: wistatus.StatusReady,
        attrs: { [startKey]: start },
        idempotency_key: `${run.name}:${name}:after:${after}`,
      };
      const r = await d.hub.createWorkItemIdempotent(req, wistatus.SourceSchedulePrefix + run.name);
      crashAt('schedule.filed');
      if (r.created) d.log(`daemon: schedule ${run.name} (${project}): ${n} landing(s) on ${name}: filed ${r.workItem.slug || r.workItem.id}`);
    }
  };
}
