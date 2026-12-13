// reap.ts — orphan reaping after a station crash (polyforge#286 dev.29 D1b). Go: internal/polyforge/runtime/reap.go
// (v2-converge §6 bug 3).
//
// A kill -9'd station leaves the step processes it spawned (each its own session and group leader) and their
// children running; the old dispatch tokens die with the station (plan-arch §3), but a quiet orphan keeps writing
// the capsule next to the re-dispatched step (#99 double-writer). reapOrphans closes that gap from two independent
// directions (A1 S5):
//
//  1. the capsule spawn journal (runtime-state/spawn-journal.jsonl) names every step pid ever spawned for the WI;
//     each pid whose identity still verifies is torn down through cleanup (its process group, TERM → bounded wait
//     → KILL);
//  2. one pid-less cleanup sweep: layer 4's PF_WI_ID + PF_DAEMON_ID env-marker scan catches whatever the journal
//     could not name (torn journal, escapees that left the group), and layer 5's cwd scan runs once for the WI.
//
// The daemon id is the machine id persisted per Cell (cells/<p>/daemon-id, daemon/identity.go:29), so it survives
// the restart the markers are read after.

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { processStartStamp } from './cleanup.ts';

const journal = (dir: string) => join(dir, 'runtime-state', 'spawn-journal.jsonl');

export async function journalStep(dir: string, pid: number) {
  const started_at = await processStartStamp(pid);
  await mkdir(join(dir, 'runtime-state'), { recursive: true });
  await appendFile(journal(dir), JSON.stringify({ pid, started_at }) + '\n');
}
import { procEnviron, procStat } from './procinfo_linux.ts';
import { cleanup, envHasMarkers, liveProcIDs, rootIdentityHolds } from './cleanup.ts';

/** Go's runtime cleanupBound (recover.go:37): the bound of every reap's bounded waits. */
export const cleanupBoundMs = 10_000;

/** One distinct (pid, started_at) of the spawn journal. */
export interface JournalPID {
  pid: number;
  startedAt: string;
}

/** Every distinct (pid, started_at) the capsule spawn journal records; loose: an unreadable journal names none. */
export async function journalPIDs(capsuleDir: string): Promise<JournalPID[]> {
  if (capsuleDir === '') return [];
  const entries = (await readFile(journal(capsuleDir), 'utf8').catch(() => '')).split('\n');
  const out: JournalPID[] = [];
  const seen = new Set<string>();
  for (const line of entries) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!Number.isSafeInteger(e?.pid)) continue;
    const pid = Number(e.pid ?? 0);
    if (pid <= 1) continue;
    const startedAt = e.started_at ?? '';
    const key = `${pid}\0${startedAt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ pid, startedAt });
  }
  return out;
}

/** Whether pid's environment carries both PF_WI_ID=wi and PF_DAEMON_ID=daemonID. */
export async function pidHasWIMarker(pid: number, wi: string, daemonID: string): Promise<boolean> {
  try {
    return envHasMarkers(await procEnviron(pid), wi, daemonID);
  } catch {
    return false;
  }
}

/**
 * The pid-reuse guard. A journal pid is signaled only when it is gone (its group may still hold orphans;
 * cleanup's group check then requires every member to postdate the recorded start) or when the live occupant
 * provably is the recorded process: its starttime matches the journaled started_at, or — for a line with no
 * usable stamp — it carries this WI's and this daemon's markers. Never this process itself.
 */
export async function journalPIDIsOurs(jp: JournalPID, wi: string, daemonID: string): Promise<boolean> {
  if (jp.pid === process.pid) return false;
  if (await procStat(jp.pid) === null) return true;
  if (jp.startedAt !== '') return rootIdentityHolds({ pid: jp.pid, startedAt: jp.startedAt });
  return pidHasWIMarker(jp.pid, wi, daemonID);
}

/** What reapOrphans works on (Go: the Runtime's MachineID, DataDir and gitDirFor bound by the caller). */
export interface ReapOptions {
  wi: string;
  capsuleDir: string;
  /** This station's daemon id (PF_DAEMON_ID; Go's cfg.MachineID). */
  daemonID: string;
  /**
   * gitops.clearIndexLocks(wi, gitDirFor(wi), capsuleDir) bound by the caller, run after a complete reap; null
   * when the runtime has no data dir (Go: `r.cfg.DataDir == ""` skips it).
   */
  clearIndexLocks: (() => Promise<string[]>) | null;
  /** Default cleanupBoundMs. */
  boundMs?: number;
  /** One diagnostic line (no trailing newline); default: stderr. */
  log?: (line: string) => void;
}

/**
 * Kills every leftover step process tree of one WI: the journaled step pids (identity-verified), then an
 * env-marker sweep that needs no recorded pid; then removes the index locks the killed processes may have left.
 * Safe when nothing is left (a no-op) and when the WI has no capsule yet. Failures are logged, never thrown: the
 * caller's re-dispatch proceeds either way.
 */
export async function reapOrphans(o: ReapOptions): Promise<void> {
  const bound = o.boundMs ?? cleanupBoundMs;
  const log = o.log ?? ((line: string) => { process.stderr.write(line + '\n'); });
  let reaped = true;
  // One process-list walk decides which journaled trees still have a live member; a WI's journal names every
  // step pid it ever ran, and the dead ones have nothing left to signal.
  const live = await liveProcIDs();
  for (const jp of await journalPIDs(o.capsuleDir)) {
    if (!await journalPIDIsOurs(jp, o.wi, o.daemonID)) {
      log(`runtime: ${o.wi}: journal pid ${jp.pid} no longer matches its recorded identity (pid reuse); not signaled`);
      continue;
    }
    if (live !== null && !live.has(jp.pid)) continue; // neither the pid nor its group has a live member
    // wiID and capsuleDir unset here: the env-marker and cwd sweeps run once for the WI, below.
    const { report, err } = await cleanup({ pid: jp.pid, pgid: jp.pid, startedAt: jp.startedAt }, bound);
    if (err !== null) {
      reaped = false;
      log(`runtime: ${o.wi}: orphan step tree ${jp.pid} cleanup incomplete: ${err.message} (warnings: [${report.warnings.join(' ')}])`);
    }
  }
  const { report, err } = await cleanup({ wiID: o.wi, daemonID: o.daemonID, capsuleDir: o.capsuleDir }, bound);
  if (err !== null) {
    reaped = false;
    log(`runtime: ${o.wi}: orphan env-marker sweep incomplete: ${err.message} (warnings: [${report.warnings.join(' ')}])`);
  }
  // A step or git process killed mid-command leaves its index.lock behind; with the WI's processes gone it guards
  // nothing, and left in place it would fail every commit and push until the age bound. An incomplete reap leaves
  // the locks to that bound.
  if (!reaped || o.clearIndexLocks === null) return;
  let removed: string[];
  try {
    removed = await o.clearIndexLocks();
  } catch (e) {
    log(`runtime: ${o.wi}: clearing index locks: ${(e as Error).message}`);
    return;
  }
  for (const p of removed) log(`runtime: ${o.wi}: removed index lock ${p} left by a dead process`);
}

