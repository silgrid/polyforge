import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { PfError } from '@polyforge/kernel';
import { procEnviron, procListAll, procStat, procStillListed, type ProcStat } from './procinfo_linux.ts';
import { darwinProcesses, darwinStepProcesses, forgetStepProcesses } from './procinfo_darwin.ts';

export const cleanupPollMs = 100;

export const cleanupBoundMs = 10_000;

const walkConcurrency = 16;

export interface CleanupTarget {
  wiID?: string;
  daemonID?: string;
  stepToken?: string;
}

export interface CleanupReport {
  layers: string[];
  survivors: number[];
}

export const ErrCleanupIncomplete = 'runtime: process cleanup left survivors';

export interface CleanupResult {
  report: CleanupReport;
  err: PfError | null;
}

export async function cleanupByMarkers(markers: readonly string[], boundMs = cleanupBoundMs, stepToken?: string): Promise<CleanupResult> {
  const rep: CleanupReport = { layers: [], survivors: [] };
  rep.layers.push('l4-env-marker');
  const scan = () => scanEnvMarkers(markers, stepToken);
  await sweepMarked(await scan(), boundMs);
  // A TERM handler can leave a marked child born after the first scan.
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
  forgetStepProcesses(stepToken);
  if (rep.survivors.length > 0) {
    return { report: rep, err: new PfError('', `${ErrCleanupIncomplete}: [${rep.survivors.join(' ')}]`) };
  }
  return { report: rep, err: null };
}

export async function cleanup(target: CleanupTarget, boundMs: number): Promise<CleanupResult> {
  const markers = [
    `PF_WI_ID=${target.wiID ?? ''}`,
    `PF_DAEMON_ID=${target.daemonID ?? ''}`,
    ...(target.stepToken === undefined ? [] : [`PF_STEP_TOKEN=${target.stepToken}`]),
  ];
  return cleanupByMarkers(markers, boundMs, target.stepToken);
}

async function procExists(pid: number): Promise<boolean> {
  const st = await procStat(pid);
  return st !== null && st.state !== 'Z';
}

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

async function sweepMarked(marked: readonly number[], boundMs: number): Promise<void> {
  for (const pid of marked) tryKill(pid, 'SIGTERM');
  await waitPids(marked, boundMs);
  for (const pid of marked) tryKill(pid, 'SIGKILL');
  await waitPids(marked, boundMs);
}

async function waitPids(pids: readonly number[], boundMs: number): Promise<void> {
  const deadline = performance.now() + boundMs;
  for (;;) {
    const live = await countLive(pids);
    if (live === 0 || performance.now() > deadline) return;
    await sleep(cleanupPollMs);
  }
}

/** Never signal a pgid of 1 or below: kill(-1) reaches every process of this uid. */
export async function killGroup(pgid: number, boundMs: number): Promise<void> {
  if (pgid <= 1) return;
  tryKill(-pgid, 'SIGTERM');
  if (!await waitGroupEmpty(pgid, boundMs)) {
    tryKill(-pgid, 'SIGKILL');
    if (!await waitGroupEmpty(pgid, 5_000)) throw new PfError('', `process group ${pgid} refused to die`);
  }
}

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

/** Another uid's or an exiting process's environment is unreadable: not provably ours, so skipped. */
export async function scanEnvMarkers(markers: readonly string[], stepToken?: string): Promise<number[]> {
  if (markers.length === 0) return [];
  if (process.platform === 'darwin') {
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
      return null;
    }
    return markers.every(marker => envs.includes(marker)) ? pid : null;
  });
  return found.filter((pid): pid is number => pid !== null);
}

export async function scanEnvMarker(wi: string, daemonID: string, stepToken?: string): Promise<number[]> {
  const markers = [
    `PF_WI_ID=${wi}`,
    `PF_DAEMON_ID=${daemonID}`,
    ...(stepToken === undefined ? [] : [`PF_STEP_TOKEN=${stepToken}`]),
  ];
  return scanEnvMarkers(markers, stepToken);
}
