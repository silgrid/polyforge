// cleanup.ts — the env-marker process sweep (polyforge#286 dev.29 D1b; converged in polyforge#572 S4). Go:
// internal/polyforge/runtime/cleanup.go (reference.md §6.2). One WI's agent tree — the agent itself, its step
// agents and their command children — is swept by the one layer both callers walk: every process whose
// environ carries this WI's and this daemon's markers is signalled TERM → bounded wait → KILL, because a
// surviving orphan keeps writing the capsule next to the re-derived agent (single-writer domain). The ppid
// snapshot, the process-group signal, the (pid, starttime) identity re-kill and the warn-only cwd scan died
// with their last caller, as did the spawn journal that named pids for the reap (#572 S4). The scan reads a
// LIVE process's environ, so the signals need no pid-reuse proof — the tiny window between the read and the
// signal is the one #572 S4 accepted for terminate().

import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { formatTime } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import { procEnviron, procListAll, procStat, procStillListed, readBootTime, type ProcStat } from './procinfo_linux.ts';

/**
 * The inter-poll pause of the bounded waits: each poll re-reads process state (a group-empty proof walks the
 * whole process list), so the cadence stays coarse — a teardown's bounds are seconds.
 */
export const cleanupPollMs = 100;

/** Go's runtime cleanupBound (recover.go:37): the bound of every sweep's bounded waits. */
export const cleanupBoundMs = 10_000;

/** How many /proc reads one walk keeps in flight. */
const walkConcurrency = 16;

/** One WI's marked processes: the markers the step environment stamps (stepenv.ts: PF_WI_ID, PF_DAEMON_ID). */
export interface CleanupTarget {
  wiID?: string;
  /**
   * The second env-marker half (PF_DAEMON_ID): the sweep kills only processes carrying BOTH this WI's and
   * this daemon's markers, so a station whose WI moved to another daemon on the same host never reaps that
   * daemon's live step process.
   */
  daemonID?: string;
  stepToken?: string;
}

/** What the sweep did (cleanup.go:70 CleanupReport, converged). */
export interface CleanupReport {
  layers: string[];
  survivors: number[];
}

/** The detail of the error cleanup answers when processes carrying the WI's markers survive the sweep. */
export const ErrCleanupIncomplete = 'runtime: process cleanup left survivors';

/** Go's (rep, err) pair: err is set exactly when survivors remain. */
export interface CleanupResult {
  report: CleanupReport;
  err: PfError | null;
}

/**
 * Sweeps every process carrying the target's env markers. A marked process's TERM handler can leave a marked
 * child behind (polyforge#200: a child born only after the first scan); one bounded re-sweep collects it
 * before the survivors are judged — only what still refuses to die after it is reported.
 */
export async function cleanup(target: CleanupTarget, boundMs: number): Promise<CleanupResult> {
  const rep: CleanupReport = { layers: [], survivors: [] };
  rep.layers.push('l4-env-marker');
  // A later dispatch can already own the same ticket when the previous host closes.
  const scan = () => scanEnvMarker(target.wiID ?? '', target.daemonID ?? '', target.stepToken);
  await sweepMarked(await scan(), boundMs);
  for (let round = 0; round < 2; round++) {
    const rest = await scan();
    if (rest.length === 0) break;
    if (round === 0) {
      rep.layers.push('l4-late-resweep');
      await sweepMarked(rest, boundMs);
      continue;
    }
    for (const pid of rest) rep.survivors.push(pid);
  }
  if (rep.survivors.length > 0) {
    return { report: rep, err: new PfError('', `${ErrCleanupIncomplete}: [${rep.survivors.join(' ')}]`) };
  }
  return { report: rep, err: null };
}

// ---------------------------------------------------------------------------
// proc helpers

/** Whether pid has a live (non-zombie) process entry. */
async function procExists(pid: number): Promise<boolean> {
  const st = await procStat(pid);
  return st !== null && st.state !== 'Z';
}

let bootOnce: Promise<number> | null = null;

/** The boot time, read once: it never changes while the machine is up (Go's bootOnce). */
function bootTime(): Promise<number> {
  bootOnce ??= readBootTime();
  return bootOnce;
}

/** time.Now().UTC().Format(time.RFC3339Nano) (state.go nowStamp), at the millisecond the JS clock has. */
function nowStamp(): string {
  return formatTime(new Date());
}

/**
 * The identity stamp of a freshly started process: its birth as the kernel records it (starttime, ticks since
 * boot), converted to wall-clock time. Fallback when the starttime or the boot time is unreadable: the current
 * wall clock. #572 S4: the spawn journal's writer (reap.ts journalStep) is the stamp's one reader left.
 */
export async function processStartStamp(pid: number): Promise<string> {
  const st = await procStat(pid);
  const bt = await bootTime();
  if (st === null || bt === 0) return nowStamp();
  return formatTime(new Date(Number(bt) * 1000 + Number(st.start) * 10));
}

/** Maps fn over items with at most `limit` calls in flight, answers in item order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** One stat read per listed pid, in list order. */
function statAll(pids: readonly number[]): Promise<(ProcStat | null)[]> {
  return mapLimit(pids, walkConcurrency, procStat);
}

/** kill(2); true when the signal was delivered. */
function tryKill(pid: number, sig: NodeJS.Signals): boolean {
  try {
    process.kill(pid, sig);
    return true;
  } catch {
    return false;
  }
}

/**
 * The escalating stop over the marked pids: TERM, a bounded wait, KILL, a bounded wait. The post-KILL wait
 * keeps the survivor judgment from reporting a process that is dying but not yet gone.
 */
async function sweepMarked(marked: readonly number[], boundMs: number): Promise<void> {
  for (const pid of marked) tryKill(pid, 'SIGTERM');
  await waitPids(marked, boundMs);
  for (const pid of marked) tryKill(pid, 'SIGKILL');
  await waitPids(marked, boundMs);
}

/** Waits up to boundMs until none of the pids is alive (a zombie counts as gone). */
async function waitPids(pids: readonly number[], boundMs: number): Promise<void> {
  const deadline = performance.now() + boundMs;
  for (;;) {
    let live = 0;
    for (const pid of pids) if (await procExists(pid)) live++;
    if (live === 0 || performance.now() > deadline) return;
    await sleep(cleanupPollMs);
  }
}

/**
 * Signals the process group TERM → bounded wait → KILL → wait and proves the group empty (the agent-handle
 * teardown). Rejects when the group refuses to die. A pgid of 1 or below is never signaled (kill(-1) would
 * reach every process of this uid).
 */
export async function killGroup(pgid: number, boundMs: number): Promise<void> {
  if (pgid <= 1) return;
  tryKill(-pgid, 'SIGTERM');
  if (!await waitGroupEmpty(pgid, boundMs)) {
    tryKill(-pgid, 'SIGKILL');
    if (!await waitGroupEmpty(pgid, 5_000)) throw new PfError('', `process group ${pgid} refused to die`);
  }
}

/**
 * Whether NO live member remains in the group. Fails closed: an unreadable process list, or a still-listed pid
 * with an unreadable stat, makes emptiness unprovable.
 */
async function groupEmpty(pgid: number): Promise<boolean> {
  let pids: number[];
  try {
    pids = await procListAll();
  } catch {
    return false;
  }
  const stats = await statAll(pids);
  for (let i = 0; i < pids.length; i++) {
    const st = stats[i];
    if (!st) {
      if (await procStillListed(pids[i]!)) return false;
      continue;
    }
    if (st.state !== 'Z' && st.pgrp === pgid) return false;
  }
  return true;
}

/** Polls groupEmpty up to boundMs. */
async function waitGroupEmpty(pgid: number, boundMs: number): Promise<boolean> {
  const deadline = performance.now() + boundMs;
  for (;;) {
    if (await groupEmpty(pgid)) return true;
    if (performance.now() > deadline) return false;
    await sleep(cleanupPollMs);
  }
}

// ---------------------------------------------------------------------------
// env marker scan

/**
 * The live marked processes (their environments carry BOTH PF_WI_ID=<wi> and PF_DAEMON_ID=<daemonID>).
 * Excludes this process (and pid 1, outside procListAll). Unreadable environments (another uid, an exit
 * race) are skipped: not provably ours.
 */
export async function scanEnvMarker(wi: string, daemonID: string, stepToken?: string): Promise<number[]> {
  const self = process.pid;
  let pids: number[];
  try {
    pids = await procListAll();
  } catch {
    return [];
  }
  const found = await mapLimit(pids, walkConcurrency, async (pid): Promise<number | null> => {
    if (pid === self) return null;
    const st = await procStat(pid);
    if (st === null || st.state === 'Z') return null;
    let envs: string[];
    try {
      envs = await procEnviron(pid);
    } catch {
      return null; // unreadable (permission/exit race): not provably ours
    }
    if (stepToken !== undefined && !envs.includes(`PF_STEP_TOKEN=${stepToken}`)) return null;
    return envHasMarkers(envs, wi, daemonID) ? pid : null;
  });
  return found.filter((pid): pid is number => pid !== null);
}

/** Whether an environment (one KEY=VALUE token per string) carries both PF_WI_ID=<wi> and PF_DAEMON_ID=<daemonID>. */
function envHasMarkers(envs: readonly string[], wi: string, daemonID: string): boolean {
  return envs.includes(`PF_WI_ID=${wi}`) && envs.includes(`PF_DAEMON_ID=${daemonID}`);
}
