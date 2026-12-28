// Sweeps a work item's agent tree by its env markers: a surviving orphan would keep writing the capsule next to the
// re-derived agent. The scan reads a live process's environ, so the signals need no pid-reuse proof; the tiny window
// between the read and the signal is accepted.

import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { PfError } from '@polyforge/kernel';
import { procEnviron, procListAll, procStat, procStillListed, type ProcStat } from './procinfo_linux.ts';
import { darwinProcesses, darwinStepProcesses, forgetStepProcesses } from './procinfo_darwin.ts';

/**
 * The inter-poll pause of the bounded waits: each poll re-reads process state (a group-empty proof walks the
 * whole process list), so the cadence stays coarse — a teardown's bounds are seconds.
 */
export const cleanupPollMs = 100;

export const cleanupBoundMs = 10_000;

/** How many /proc reads one walk keeps in flight. */
const walkConcurrency = 16;

/** The markers the step environment stamps (stepenv.ts). */
export interface CleanupTarget {
  wiID?: string;
  /**
   * The sweep kills only processes carrying both this WI's and this daemon's marker, so a station whose WI moved to
   * another daemon on the same host never reaps that daemon's live step process.
   */
  daemonID?: string;
  stepToken?: string;
}

export interface CleanupReport {
  layers: string[];
  survivors: number[];
}

export const ErrCleanupIncomplete = 'runtime: process cleanup left survivors';

/** `err` is set exactly when survivors remain. */
export interface CleanupResult {
  report: CleanupReport;
  err: PfError | null;
}

/**
 * A marked process's TERM handler can leave a marked child born only after the first scan; one bounded re-sweep collects
 * it before the survivors are judged.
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
  forgetStepProcesses(target.stepToken);
  if (rep.survivors.length > 0) {
    return { report: rep, err: new PfError('', `${ErrCleanupIncomplete}: [${rep.survivors.join(' ')}]`) };
  }
  return { report: rep, err: null };
}

/** A zombie does not count. */
async function procExists(pid: number): Promise<boolean> {
  const st = await procStat(pid);
  return st !== null && st.state !== 'Z';
}

/** How many of the pids are alive; on a Mac one list answers for all of them, and a failed one counts them all. */
async function countLive(pids: readonly number[]): Promise<number> {
  if (process.platform === 'darwin') {
    if (pids.length === 0) return 0;
    const live = await darwinProcesses().catch(() => null);
    return live === null ? pids.length : live.filter(p => pids.includes(p.pid)).length;
  }
  let live = 0;
  for (const pid of pids) if (await procExists(pid)) live++;
  return live;
}

/** Answers in item order. */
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

function statAll(pids: readonly number[]): Promise<(ProcStat | null)[]> {
  return mapLimit(pids, walkConcurrency, procStat);
}

function tryKill(pid: number, sig: NodeJS.Signals): boolean {
  try {
    process.kill(pid, sig);
    return true;
  } catch {
    return false;
  }
}

/** The wait after KILL keeps a process that is dying but not yet gone from being reported as a survivor. */
async function sweepMarked(marked: readonly number[], boundMs: number): Promise<void> {
  for (const pid of marked) tryKill(pid, 'SIGTERM');
  await waitPids(marked, boundMs);
  for (const pid of marked) tryKill(pid, 'SIGKILL');
  await waitPids(marked, boundMs);
}

/** A zombie counts as gone. */
async function waitPids(pids: readonly number[], boundMs: number): Promise<void> {
  const deadline = performance.now() + boundMs;
  for (;;) {
    const live = await countLive(pids);
    if (live === 0 || performance.now() > deadline) return;
    await sleep(cleanupPollMs);
  }
}

/**
 * Proves the group empty; rejects when it refuses to die. A pgid of 1 or below is never signaled: kill(-1) would reach
 * every process of this uid.
 */
export async function killGroup(pgid: number, boundMs: number): Promise<void> {
  if (pgid <= 1) return;
  tryKill(-pgid, 'SIGTERM');
  if (!await waitGroupEmpty(pgid, boundMs)) {
    tryKill(-pgid, 'SIGKILL');
    if (!await waitGroupEmpty(pgid, 5_000)) throw new PfError('', `process group ${pgid} refused to die`);
  }
}

/** Fails closed: an unreadable process list, or a still-listed pid with an unreadable stat, makes emptiness unprovable. */
async function groupEmpty(pgid: number): Promise<boolean> {
  if (process.platform === 'darwin') {
    return darwinProcesses().then(live => live.every(p => p.pgrp !== pgid), () => false);
  }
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

async function waitGroupEmpty(pgid: number, boundMs: number): Promise<boolean> {
  const deadline = performance.now() + boundMs;
  for (;;) {
    if (await groupEmpty(pgid)) return true;
    if (performance.now() > deadline) return false;
    await sleep(cleanupPollMs);
  }
}

/**
 * Unreadable environments (another uid, an exit race) are skipped: not provably ours. On a Mac also what
 * noteStepProcesses wrote down for the step, and the descendants of all these.
 */
export async function scanEnvMarker(wi: string, daemonID: string, stepToken?: string): Promise<number[]> {
  if (process.platform === 'darwin') {
    const markers = [`PF_WI_ID=${wi}`, `PF_DAEMON_ID=${daemonID}`, ...stepToken === undefined ? [] : [`PF_STEP_TOKEN=${stepToken}`]];
    return darwinStepProcesses(markers, stepToken).catch(() => []);
  }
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

function envHasMarkers(envs: readonly string[], wi: string, daemonID: string): boolean {
  return envs.includes(`PF_WI_ID=${wi}`) && envs.includes(`PF_DAEMON_ID=${daemonID}`);
}
