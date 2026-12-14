// reap.ts — orphan reaping after a station crash (polyforge#286 dev.29 D1b; converged in polyforge#572 S4). Go:
// internal/polyforge/runtime/reap.go (v2-converge §6 bug 3).
//
// A kill -9'd station leaves the step processes it spawned (each its own session and group leader) and their
// children running; the old dispatch tokens die with the station (plan-arch §3), but a quiet orphan keeps
// writing the capsule next to the re-dispatched step (#99 double-writer). The env-marker sweep — the one
// direction that needs no recorded pid — collects every process whose environ still carries this WI's and
// this daemon's markers; a descendant that scrubbed its environment (env -i and the like) is the
// session-close group kill's to collect (#572 S4, owner-accepted).
//
// The daemon id is the machine id persisted per Cell (cells/<p>/daemon-id, daemon/identity.go:29), so it survives
// the restart the markers are read after.

import { cleanup, cleanupBoundMs } from './cleanup.ts';

/** What reapOrphans works on (Go: the Runtime's MachineID bound by the caller). */
export interface ReapOptions {
  wi: string;
  /** Kept for the station's call shape: the marker sweep needs no capsule path (#572 S4). */
  capsuleDir: string;
  /** This station's daemon id (PF_DAEMON_ID; Go's cfg.MachineID). */
  daemonID: string;
  /** Kept for the station's call shape: every caller passes null (#572 S4). */
  clearIndexLocks: (() => Promise<string[]>) | null;
  /** Default cleanupBoundMs. */
  boundMs?: number;
  /** One diagnostic line (no trailing newline); default: stderr. */
  log?: (line: string) => void;
}

/**
 * Kills every leftover marked process of one WI: the env-marker sweep, nothing else. Safe when nothing is
 * left (a no-op) and when the WI has no capsule yet. Failures are logged, never thrown: the caller's
 * re-dispatch proceeds either way.
 */
export async function reapOrphans(o: ReapOptions): Promise<void> {
  const log = o.log ?? ((line: string) => { process.stderr.write(line + '\n'); });
  const { err } = await cleanup({ wiID: o.wi, daemonID: o.daemonID }, o.boundMs ?? cleanupBoundMs);
  if (err !== null) {
    log(`runtime: ${o.wi}: orphan env-marker sweep incomplete: ${err.message}`);
  }
}
