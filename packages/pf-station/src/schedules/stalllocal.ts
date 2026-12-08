// stalllocal.ts — the built-in handler stall-local: its model wait (modelwait.ts), then this host's stuck jobs. A
// running job whose step shows no sign of work for longer than its limit is ended here so the work item goes back
// to ready: its agent tree is killed (bounded), the task repos' uncommitted work is pushed as WIP, then this host
// ends its own session at the AIHub (force-end; the holder's operator may). The engine's session check then finds
// the session gone and kills, quarantines and drops the job. A tree that outlives its teardown gets no WIP push
// (its writer may still be alive): the session is ended without it.
//
// Killing the tree looks to the engine like the agent dying, so it may relaunch the step before the force-end
// lands; that relaunch is refused at its first push and ended by the session check.
//
// Not stuck: a job waiting out a retry backoff (a rate limit included), queued for a heavy-run slot or the landing
// lock, a session claim (current_step "session"), and a job with no live agent. The last sign of work is the latest
// of the execution record's and the session and log files' modification times, the step's start, the harness's
// last real work and the AIHub's current_step.since. The limit is the longest of the last 30 accepted runs of the
// same lane and step in this host's workspace, or, with fewer than 5 of them, 3 x the step's wall_minutes and at
// least 120 minutes; either is clamped to [stuck_floor, stuck_ceiling] (params, default 30m and 6h).
//
// Reach: the scheduler only; a step or task agent reaches no part of it.

import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { CapsuleJSON, DirLogs, DirSession, ExecutionJSON, Identity } from '@polyforge/pf-core/capsule';
import { decode, ERROR_CODES, type api } from '@polyforge/pf-core/contract';
import { asPfError, errorText } from '@polyforge/pf-core/errors';
import { parseDuration } from '@polyforge/pf-core/workflow';
import type { BuiltinRun } from './landingbatches.ts';
import { readExecutionFile } from '../jobs/watchsnap.ts';
import { currentStep, SessionStep } from './stallwatch.ts';

/** The handler's name (a Bundle schedule's run.builtin). */
export const BuiltinStallLocal = 'stall-local';

export const DefaultStuckFloorMs = 30 * 60_000;
export const DefaultStuckCeilingMs = 6 * 3600_000;
/** The fallback limit's lower bound, and its multiple of the step's wall_minutes. */
export const StuckFallbackMinMs = 120 * 60_000;
export const StuckWallFactor = 3;
/** Accepted runs read for a limit, and the fewest that make one. */
export const StuckSamples = 30;
export const StuckMinSamples = 5;
/** How long a workspace's accepted runs are reused. */
export const SampleCacheMs = 10 * 60_000;
export const KillBoundMs = 10_000;
export const WIPBoundMs = 60_000;

/** One running job as the handler sees it. */
export interface LocalJob {
  workItem: string;
  slug: string;
  project: string;
  capsuleDir: string;
  sessionFingerprint: string;
  transcript: string;
  /** a live agent tree to kill */
  live: boolean;
}

export interface StuckDeps {
  hub: {
    getWorkItem(idOrSlug: string): Promise<api.WorkItem>;
    forceEndSession(workItem: string, reason: string): Promise<void>;
  };
  /** this host's running jobs */
  jobs(): LocalJob[];
  /** a reason the job is waiting by design ('' = none): a retry backoff, a heavy-run or landing-lock queue */
  waiting(job: LocalJob): Promise<string>;
  /** the harness's last real work in the current dispatch (undefined = none seen) */
  lastWork(workItem: string): Promise<Date | undefined>;
  workspaceFor(project: string): string;
  /** the step's wall_minutes in the capsule's pinned lane (0 = none) */
  wallMinutes(capsuleDir: string, step: string): Promise<number>;
  /** kills the job's agent tree within boundMs; false when it outlived the bound */
  kill(workItem: string, boundMs: number): Promise<boolean>;
  saveWIP(signal: AbortSignal, workItem: string): Promise<void>;
  log(line: string): void;
  now?(): number;
}

interface Sample {
  at: number;
  ms: number;
}

/** limitFor: the stuck limit of a step from its accepted runs (newest first not required) and its wall_minutes. */
export function limitFor(samples: readonly Sample[], wallMinutes: number, floorMs: number, ceilingMs: number): number {
  let ms: number;
  if (samples.length < StuckMinSamples) {
    ms = Math.max(StuckWallFactor * wallMinutes * 60_000, StuckFallbackMinMs);
  } else {
    const recent = [...samples].sort((a, b) => b.at - a.at).slice(0, StuckSamples);
    ms = Math.max(...recent.map((s) => s.ms));
  }
  return Math.min(Math.max(ms, floorMs), Math.max(floorMs, ceilingMs));
}

async function mtime(path: string): Promise<number> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return 0;
  }
}

/** newestIn: the newest modification time of dir and its direct entries (0 when unreadable). */
async function newestIn(dir: string): Promise<number> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return 0;
  }
  let at = await mtime(dir);
  for (const n of names) at = Math.max(at, await mtime(join(dir, n)));
  return at;
}

function stamp(s: string | undefined): number {
  const t = Date.parse(s ?? '');
  return Number.isFinite(t) ? t : 0;
}

/** stuckJobs: the handler's second half; one instance keeps which sessions it ended. */
export function stuckJobs(d: StuckDeps): (run: BuiltinRun) => Promise<void> {
  const now = d.now ?? Date.now;
  const ended = new Set<string>();
  // a force-end that failed after the tree was killed: retried alone at the next run
  const owed = new Map<string, string>();
  const cache = new Map<string, { at: number; byStep: Map<string, Sample[]> }>();

  const samplesOf = async (ws: string, lane: string, step: string): Promise<Sample[]> => {
    let c = cache.get(ws);
    if (c === undefined || now() - c.at >= SampleCacheMs) {
      c = { at: now(), byStep: await readSamples(ws) };
      cache.set(ws, c);
    }
    return c.byStep.get(`${lane}\u0000${step}`) ?? [];
  };

  const endSession = async (job: LocalJob, key: string, reason: string): Promise<void> => {
    try {
      await d.hub.forceEndSession(job.workItem, reason);
    } catch (err) {
      const pe = asPfError(err);
      if (pe?.code !== ERROR_CODES.ErrCoreConflict && pe?.code !== ERROR_CODES.ErrCoreGone && pe?.code !== ERROR_CODES.ErrCoreNotFound) {
        owed.set(key, reason);
        d.log(`daemon: stall-local: ${job.slug || job.workItem}: its session could not be ended (retried at the next run): ${errorText(err)}`);
        return;
      }
      d.log(`daemon: stall-local: ${job.slug || job.workItem}: AIHub holds no session of it to end (${errorText(err)})`);
    }
    owed.delete(key);
    ended.add(key);
    d.log(`daemon: stall-local: ${job.slug || job.workItem} back to ready (${reason})`);
  };

  return async (run) => {
    const jobs = d.jobs();
    const live = new Set(jobs.map((j) => `${j.workItem}\u0000${j.sessionFingerprint}`));
    for (const k of [...ended]) if (!live.has(k)) ended.delete(k);
    for (const k of [...owed.keys()]) if (!live.has(k)) owed.delete(k);
    for (const job of jobs) {
      const key = `${job.workItem}\u0000${job.sessionFingerprint}`;
      if (ended.has(key) || job.sessionFingerprint === '') continue;
      const due = owed.get(key);
      if (due !== undefined) {
        await endSession(job, key, due);
        continue;
      }
      if (!job.live || (await d.waiting(job)) !== '') continue;
      const ex = await readExecutionFile(join(job.capsuleDir, ExecutionJSON));
      const step = ex?.current_step ?? '';
      if (ex === null || step === '') continue;
      const params = (await run.paramsFor?.(job.project)) ?? run.params;
      const floor = parseDuration(params['stuck_floor'] ?? '') ?? DefaultStuckFloorMs;
      const ceiling = parseDuration(params['stuck_ceiling'] ?? '') ?? DefaultStuckCeilingMs;
      let last = Math.max(
        await mtime(join(job.capsuleDir, ExecutionJSON)),
        job.transcript === '' ? 0 : await mtime(job.transcript),
        await newestIn(join(job.capsuleDir, DirSession)),
        await newestIn(join(job.capsuleDir, DirLogs)),
        stamp(ex.steps?.[step]?.step_started_at),
        (await d.lastWork(job.workItem))?.getTime() ?? 0,
      );
      let lane = '';
      try {
        lane = decode(Identity, await readFile(join(job.capsuleDir, CapsuleJSON), 'utf8'))?.bundle_name ?? '';
      } catch {
        lane = '';
      }
      let ws = '';
      try {
        ws = d.workspaceFor(job.project);
      } catch {
        ws = '';
      }
      const samples = ws === '' || lane === '' ? [] : await samplesOf(ws, lane, step);
      const limit = limitFor(samples, await d.wallMinutes(job.capsuleDir, step), floor, ceiling);
      if (now() - last < limit) continue;
      const wi = await d.hub.getWorkItem(job.workItem);
      if (currentStep(wi) === SessionStep) continue;
      const cs = wi.attrs?.['current_step'];
      if (cs !== null && typeof cs === 'object' && !Array.isArray(cs)) last = Math.max(last, stamp(String((cs as Record<string, unknown>)['since'] ?? '')));
      const idle = now() - last;
      if (idle < limit) continue;
      const name = job.slug || job.workItem;
      const reason = `stall-local: step ${step} showed no sign of work for ${Math.floor(idle / 60_000)} min (limit ${Math.ceil(limit / 60_000)} min)`;
      if (await d.kill(job.workItem, KillBoundMs)) {
        await d.saveWIP(AbortSignal.timeout(WIPBoundMs), job.workItem);
      } else {
        d.log(`daemon: stall-local: ${name}: its agent tree outlived ${KillBoundMs / 1000} s — no WIP push (the old writer may still be alive)`);
      }
      await endSession(job, key, reason);
    }
  };
}

/** readSamples: per `<lane>\0<step>`, the accepted runs the workspace's capsules record. */
async function readSamples(ws: string): Promise<Map<string, Sample[]>> {
  const out = new Map<string, Sample[]>();
  let names: string[];
  try {
    names = await readdir(join(ws, 'capsules'));
  } catch {
    return out;
  }
  for (const n of names) {
    const dir = join(ws, 'capsules', n);
    let lane = '';
    try {
      lane = decode(Identity, await readFile(join(dir, CapsuleJSON), 'utf8'))?.bundle_name ?? '';
    } catch {
      continue;
    }
    const ex = await readExecutionFile(join(dir, ExecutionJSON));
    if (lane === '' || ex === null) continue;
    for (const [step, st] of Object.entries(ex.steps ?? {})) {
      for (const a of st?.attempts ?? []) {
        if (a.cause !== 'accepted') continue;
        const from = stamp(a.started_at);
        const to = stamp(a.archived_at);
        if (from === 0 || to < from) continue;
        const k = `${lane}\u0000${step}`;
        let list = out.get(k);
        if (list === undefined) out.set(k, (list = []));
        list.push({ at: to, ms: to - from });
      }
    }
  }
  return out;
}

/** stallLocal: the handler — the model wait, then the stuck jobs; one failing does not keep the other from running. */
export function stallLocal(modelWait: (run: BuiltinRun) => Promise<void>, stuck: (run: BuiltinRun) => Promise<void>): (run: BuiltinRun) => Promise<void> {
  return async (run) => {
    const [a, b] = await Promise.allSettled([modelWait(run), stuck(run)]);
    if (a.status === 'rejected') throw a.reason;
    if (b.status === 'rejected') throw b.reason;
  };
}
