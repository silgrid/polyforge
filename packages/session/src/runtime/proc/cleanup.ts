// cleanup.ts — the layered process cleanup (polyforge#286 dev.29 D1b). Go: internal/polyforge/runtime/cleanup.go
// (reference.md §6.2, minus its layer-0 cgroup kill). One WI's agent tree — the agent itself, its step agents and
// command children — is wiped with escalating precision, because a surviving orphan keeps writing the capsule next
// to the re-derived agent (single-writer domain).
//
//   L1 PPID snapshot: walk /proc and snapshot the FULL descendant set BEFORE any signal (100% precise while the
//      tree is intact).
//   L2 process group: kill(-pgid, TERM→KILL) — one signal collects the group the agent was made leader of at
//      spawn (setsid: `detached: true`).
//   L3 identity supplementary kill: the snapshot's (pid, starttime) pairs re-kill survivors, refusing to signal a
//      pid whose starttime no longer matches (PID-reuse mis-kill protection).
//   L4 env marker scan: processes whose /proc/<pid>/environ carries PF_WI_ID=<wi> and PF_DAEMON_ID=<daemon> —
//      catches double-forked escapees that left the process group.
//   L5 cwd scan: processes whose cwd sits inside the capsule are reported as WARNINGS only, never killed (an
//      operator's shell cd'd into the capsule must survive).

import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { formatTime } from '@polyforge/contract/host';
import { instantNanos as parseRFC3339Nano } from '../../record-time.ts';
import { PfError } from '@polyforge/kernel';
import {
  procCwd, procEnviron, procListAll, procStat, procStillListed, readBootTime, type ProcStat,
} from './procinfo_linux.ts';

/**
 * The process-list walk every layer uses and the group-empty proof the bounded waits poll, behind seams only so a test
 * can count the walks and tell the polls among them (their number follows how fast a killed group goes, not the
 * pids asked about) (Go's procListAllFn variable).
 */
export const seams = { procListAll, groupEmpty };

/**
 * The inter-poll pause of the bounded waits: each poll re-reads process state (a group-empty proof walks the
 * whole process list), so the cadence stays coarse — a teardown's bounds are seconds.
 */
export const cleanupPollMs = 100;

/** How many /proc reads one walk keeps in flight. */
const walkConcurrency = 16;

/** One (pid, starttime) identity pair — L3's mis-kill guard; start is /proc/<pid>/stat field 22. */
export interface ProcIdent {
  pid: number;
  start: number;
}

/** One WI's agent tree (cleanup.go:56 CleanupTarget); an absent field is Go's zero value. */
export interface CleanupTarget {
  pid?: number;
  /** 0 ⇒ use pid (the agent spawns as its own group leader). */
  pgid?: number;
  /** The agent's recorded birth (RFC 3339, processStartStamp). */
  startedAt?: string;
  wiID?: string;
  /**
   * The second env-marker half (PF_DAEMON_ID): the L4 sweep kills only processes carrying BOTH this WI's and
   * this daemon's markers, so a station whose WI moved to another daemon on the same host never reaps that
   * daemon's live step process.
   */
  daemonID?: string;
  stepToken?: string;
  capsuleDir?: string;
}

/** What each layer did (cleanup.go:70 CleanupReport). */
export interface CleanupReport {
  layers: string[];
  warnings: string[];
  killed: number[];
  survivors: number[];
}

/** The detail of the error cleanup answers when processes provably belonging to the WI survive every layer. */
export const ErrCleanupIncomplete = 'runtime: process cleanup left survivors';

/** Go's (rep, err) pair: err is set exactly when survivors remain. */
export interface CleanupResult {
  report: CleanupReport;
  err: PfError | null;
}

interface Target {
  pid: number;
  pgid: number;
  startedAt: string;
  wiID: string;
  daemonID: string;
  capsuleDir: string;
}

function normalize(t: CleanupTarget): Target {
  return {
    pid: t.pid ?? 0, pgid: t.pgid ?? 0, startedAt: t.startedAt ?? '', wiID: t.wiID ?? '', daemonID: t.daemonID ?? '',
    capsuleDir: t.capsuleDir ?? '',
  };
}

/** Runs the kill layers over one target; boundMs bounds every bounded wait inside. */
export async function cleanup(target: CleanupTarget, boundMs: number): Promise<CleanupResult> {
  const rep: CleanupReport = { layers: [], warnings: [], killed: [], survivors: [] };
  const t = normalize(target);
  if (t.pgid === 0) t.pgid = t.pid;
  const rootOurs = t.pid <= 0 || await rootIdentityHolds(t);
  if (!rootOurs) {
    rep.warnings.push(`recorded pid ${t.pid} no longer matches its creation time (pid reuse); root/group signals skipped, relying on identity-marked layers`);
  }

  // L1 — PPID snapshot of the full descendant set, BEFORE any signal.
  let snap: ProcIdent[] = [];
  if (rootOurs) {
    rep.layers.push('l1-ppid-snapshot');
    snap = await snapshotDescendants(t.pid);
    if (t.pgid <= 0 && snap.length > 0) {
      // no group to signal: the snapshot itself is the kill set
      for (const id of snap) await signalIdent(id, 'SIGTERM', rep);
      await waitIdents(snap, boundMs);
      for (const id of snap) await signalIdent(id, 'SIGKILL', rep);
    }
  }

  // L2 — process group signal. Skipped when the root identity failed: an innocent group may now carry the number.
  if (rootOurs && t.pgid > 0) {
    if (!await groupProvableOurs(t)) {
      rep.warnings.push(`group ${t.pgid} cannot be proven ours (leader gone, member predates the agent); group signal skipped`);
    } else {
      rep.layers.push('l2-pgid');
      try {
        await killGroup(t.pgid, boundMs);
      } catch (e) {
        rep.warnings.push(`layer 2 group kill: ${(e as Error).message}`);
      }
    }
  }

  // L3 — identity supplementary kill from the snapshot: survivors whose (pid, starttime) still match are killed;
  // a mismatched starttime is proof of PID reuse and is skipped with a warning.
  if (snap.length > 0) {
    rep.layers.push('l3-identity');
    for (const id of snap) {
      const cur = await procIdentOf(id.pid);
      if (cur === null) continue; // gone
      if (cur.start !== id.start) {
        rep.warnings.push(`pid ${id.pid} reused (starttime ${cur.start} ≠ snapshot ${id.start}); not signaled`);
        continue;
      }
      await signalIdent(cur, 'SIGKILL', rep);
    }
    await waitIdents(snap, boundMs);
  }

  // L4 — env marker scan.
  if (t.wiID !== '') {
    rep.layers.push('l4-env-marker');
    // A later dispatch can already own the same ticket when the previous host closes.
    const scan = () => scanEnvMarker(t.wiID, t.daemonID, target.stepToken);
    await sweepMarked(await scan(), rep, boundMs);
    // A marked process's TERM handler can leave a marked child behind (polyforge#200: a child born only after the
    // first scan). One bounded re-sweep collects it — identity-checked, like every layer-4 signal — before the
    // survivors are judged; only what still refuses to die after it is reported.
    for (let round = 0; round < 2; round++) {
      const rest = await scan();
      if (rest.length === 0) break;
      if (round === 0) {
        rep.layers.push('l4-late-resweep');
        await sweepMarked(rest, rep, boundMs);
        continue;
      }
      for (const id of rest) rep.survivors.push(id.pid);
    }
  }

  // L5 — cwd scan: warnings only, never a kill.
  rep.layers.push('l5-cwd-scan');
  await cwdScan(t, rep);

  // Verify: snapshot identities and env-marked pids still alive.
  if (rootOurs) {
    for (const id of snap) {
      const cur = await procIdentOf(id.pid);
      if (cur !== null && cur.start === id.start) rep.survivors.push(id.pid);
    }
  }
  if (rep.survivors.length > 0) {
    return { report: rep, err: new PfError('', `${ErrCleanupIncomplete}: [${rep.survivors.join(' ')}]`) };
  }
  return { report: rep, err: null };
}

// ---------------------------------------------------------------------------
// proc helpers

/** pid's identity, null when pid is not a live (non-zombie) process. */
export async function procIdentOf(pid: number): Promise<ProcIdent | null> {
  if (pid <= 0) return null;
  const st = await procStat(pid);
  if (st === null || st.state === 'Z') return null;
  return { pid, start: st.start };
}

/** Whether pid has a live (non-zombie) process entry. */
export async function procExists(pid: number): Promise<boolean> {
  const st = await procStat(pid);
  return st !== null && st.state !== 'Z';
}

let bootOnce: Promise<number> | null = null;

/** The boot time, read once: it never changes while the machine is up (Go's bootOnce). */
export function bootTime(): Promise<number> {
  bootOnce ??= readBootTime();
  return bootOnce;
}

/** Go's time.Time.Unix() of a parsed instant: whole seconds, floored. */
function unixSeconds(ns: bigint): number {
  let s = ns / 1_000_000_000n;
  if (ns % 1_000_000_000n < 0n) s -= 1n;
  return Number(s);
}

/**
 * Whether the recorded pid is still OUR process: alive, or its recorded creation time still matches an
 * un-reaped corpse. A mismatched live occupant is pid reuse — the tree it roots cannot be proven ours.
 */
export async function rootIdentityHolds(target: CleanupTarget): Promise<boolean> {
  const t = normalize(target);
  if (t.pid <= 0) return true; // nothing recorded: vacuously ours
  const st = await procStat(t.pid);
  if (st === null) return true; // gone (and reaped): the group id may still hold orphans
  if (t.startedAt === '') return true; // no recorded identity: nothing to compare against
  const rec = parseRFC3339Nano(t.startedAt);
  if (rec === null) return true;
  const bt = await bootTime();
  if (bt === 0) return true; // boot time unreadable: fall back to pid existence
  const startWall = bt + Math.floor(st.start / 100);
  const recUnix = unixSeconds(rec);
  // a live occupant and a corpse alike carry their own creation time
  return startWall > recUnix - 2 && startWall < recUnix + 2;
}

/** time.Now().UTC().Format(time.RFC3339Nano) (state.go nowStamp), at the millisecond the JS clock has. */
function nowStamp(): string {
  return formatTime(new Date());
}

/**
 * The identity stamp of a freshly started process: its birth as the kernel records it (starttime, ticks since
 * boot), converted exactly as rootIdentityHolds and groupProvableOurs convert a live process's starttime — so a
 * later proof compares like with like, however long the caller took between fork and stamp. Fallback when the
 * starttime or the boot time is unreadable: the current wall clock.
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

/**
 * Walks the process list once and returns the full descendant set of root (root included) with each member's
 * starttime — L1's pre-signal snapshot.
 */
export async function snapshotDescendants(root: number): Promise<ProcIdent[]> {
  if (root <= 0 || !await procExists(root)) return []; // a gone or zombie root roots no live tree: no walk
  let pids: number[];
  try {
    pids = await seams.procListAll();
  } catch {
    return [];
  }
  const stats = await statAll(pids);
  const children = new Map<number, number[]>();
  const idents = new Map<number, ProcIdent>();
  pids.forEach((pid, i) => {
    const st = stats[i];
    if (!st || st.state === 'Z') return;
    const kids = children.get(st.ppid);
    if (kids) kids.push(pid);
    else children.set(st.ppid, [pid]);
    idents.set(pid, { pid, start: st.start });
  });
  const out: ProcIdent[] = [];
  const queue = [root];
  const seen = new Set<number>();
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const id = idents.get(pid);
    if (id) {
      out.push(id);
      queue.push(...(children.get(pid) ?? []));
    }
  }
  return out;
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

/** Signals one identity — L3's rule: a pid whose current occupant does not match the snapshot is NEVER signaled. */
export async function signalIdent(id: ProcIdent, sig: NodeJS.Signals, rep: CleanupReport): Promise<void> {
  const cur = await procIdentOf(id.pid);
  if (cur === null || cur.start !== id.start) return; // gone, or pid reuse: refuse the signal
  if (tryKill(id.pid, sig) && sig === 'SIGKILL') rep.killed.push(id.pid);
}

/**
 * The escalating stop over marked identities: TERM, a bounded wait, KILL, a bounded wait. Every signal is
 * identity-checked, so a pid whose occupant changed between the scan and the signal is never touched; the
 * post-KILL wait keeps the survivor check from reading a process that is dying but not yet gone.
 */
export async function sweepMarked(marked: readonly ProcIdent[], rep: CleanupReport, boundMs: number): Promise<void> {
  for (const id of marked) await signalIdent(id, 'SIGTERM', rep);
  await waitIdents(marked, boundMs);
  for (const id of marked) await signalIdent(id, 'SIGKILL', rep);
  await waitIdents(marked, boundMs);
}

/** Waits up to boundMs until none of ids is alive under its recorded identity. */
export async function waitIdents(ids: readonly ProcIdent[], boundMs: number): Promise<void> {
  const deadline = performance.now() + boundMs;
  for (;;) {
    let live = 0;
    for (const id of ids) {
      const cur = await procIdentOf(id.pid);
      if (cur !== null && cur.start === id.start) live++;
    }
    if (live === 0 || performance.now() > deadline) return;
    await sleep(cleanupPollMs);
  }
}

/**
 * Signals the process group TERM → bounded wait → KILL → wait and proves the group empty (layer 2; also the
 * agent-handle teardown). Rejects when the group refuses to die. A pgid of 1 or below is never signaled
 * (kill(-1) would reach every process of this uid).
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
 * Guards the L2 group signal against pgid reuse. With a LIVE leader the group is ours by construction. With the
 * leader gone, every live member must have been created no earlier than the recorded agent start (a member
 * predating the agent cannot be its child). An unparseable/absent record falls back to the group signal; an
 * unreadable process list fails closed (layer 4's env marker remains).
 */
export async function groupProvableOurs(target: CleanupTarget): Promise<boolean> {
  const t = normalize(target);
  if (t.pid > 0 && await procStat(t.pid) !== null) return true; // live leader: the group id is still ours
  if (t.startedAt === '') return true; // no record to compare against: fall back to the signal
  const rec = parseRFC3339Nano(t.startedAt);
  if (rec === null) return true;
  const bt = await bootTime();
  if (bt === 0) return false; // member birth times unverifiable: fail closed
  const floor = unixSeconds(rec) - 2;
  let pids: number[];
  try {
    pids = await seams.procListAll();
  } catch {
    return false;
  }
  const stats = await statAll(pids);
  for (const st of stats) {
    if (!st || st.state === 'Z' || st.pgrp !== t.pgid) continue;
    if (bt + Math.floor(st.start / 100) < floor) return false; // a live member predates the agent: innocent group
  }
  return true;
}

/**
 * Whether NO live member remains in the group. Fails closed: an unreadable process list, or a still-listed pid
 * with an unreadable stat, makes emptiness unprovable.
 */
export async function groupEmpty(pgid: number): Promise<boolean> {
  let pids: number[];
  try {
    pids = await seams.procListAll();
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
export async function waitGroupEmpty(pgid: number, boundMs: number): Promise<boolean> {
  const deadline = performance.now() + boundMs;
  for (;;) {
    if (await seams.groupEmpty(pgid)) return true;
    if (performance.now() > deadline) return false;
    await sleep(cleanupPollMs);
  }
}

/**
 * From one walk of the process list: every pid and every process-group id with a live (non-zombie) member — the
 * ids a cleanup target can still have anything to signal under. null (an unreadable list, or a listed pid with
 * an unreadable stat) fails closed: the caller then cleans every target.
 */
export async function liveProcIDs(): Promise<Set<number> | null> {
  let pids: number[];
  try {
    pids = await seams.procListAll();
  } catch {
    return null;
  }
  const stats = await statAll(pids);
  const live = new Set<number>();
  for (let i = 0; i < pids.length; i++) {
    const st = stats[i];
    if (!st) {
      if (await procStillListed(pids[i]!)) return null;
      continue;
    }
    if (st.state !== 'Z') {
      live.add(pids[i]!);
      live.add(st.pgrp);
    }
  }
  return live;
}

// ---------------------------------------------------------------------------
// env marker scan (L4) and cwd scan (L5)

/**
 * The live marked processes (their environments carry BOTH PF_WI_ID=<wi> and PF_DAEMON_ID=<daemonID>) WITH
 * their identities captured at the scan — layer 4's signal-time identity check works from these. Excludes this
 * process (and pid 1, outside procListAll). Unreadable environments (another uid, an exit race) are skipped:
 * not provably ours.
 */
export async function scanEnvMarker(wi: string, daemonID: string, stepToken?: string): Promise<ProcIdent[]> {
  const self = process.pid;
  let pids: number[];
  try {
    pids = await seams.procListAll();
  } catch {
    return [];
  }
  const found = await mapLimit(pids, walkConcurrency, async (pid): Promise<ProcIdent | null> => {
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
    return envHasMarkers(envs, wi, daemonID) ? { pid, start: st.start } : null;
  });
  return found.filter((id): id is ProcIdent => id !== null);
}

/** Reports (never kills) live processes whose cwd sits inside the capsule — an operator shell must survive. */
export async function cwdScan(target: CleanupTarget, rep: CleanupReport): Promise<void> {
  const capsuleDir = target.capsuleDir ?? '';
  if (capsuleDir === '') return;
  const self = process.pid;
  let pids: number[];
  try {
    pids = await seams.procListAll();
  } catch {
    return;
  }
  const cwds = await mapLimit(pids, walkConcurrency, async (pid): Promise<string | null> => {
    if (pid === self) return null;
    const st = await procStat(pid);
    if (st === null || st.state === 'Z') return null;
    return procCwd(pid).catch(() => null);
  });
  pids.forEach((pid, i) => {
    const cwd = cwds[i];
    if (cwd == null) return;
    if (cwd.startsWith(capsuleDir + '/') || cwd === capsuleDir) {
      rep.warnings.push(`layer 5: pid ${pid} has cwd inside the capsule (${cwd}); reported, not killed`);
    }
  });
}

/** Whether an environment (one KEY=VALUE token per string) carries both PF_WI_ID=<wi> and PF_DAEMON_ID=<daemonID>. */
export function envHasMarkers(envs: readonly string[], wi: string, daemonID: string): boolean {
  return envs.includes(`PF_WI_ID=${wi}`) && envs.includes(`PF_DAEMON_ID=${daemonID}`);
}
