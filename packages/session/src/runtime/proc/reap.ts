// A kill -9'd station leaves its step processes and their children running, and a quiet orphan keeps writing the capsule
// next to the re-dispatched step. The env-marker sweep needs no recorded pid; a descendant that scrubbed its environment
// (env -i and the like) is the session-close group kill's to collect. The daemon id is the machine id persisted per
// Cell, so it survives the restart the markers are read after.

import { cleanup, cleanupBoundMs } from './cleanup.ts';

export interface ReapOptions {
  wi: string;
  /** Unused: the marker sweep needs no capsule path. */
  capsuleDir: string;
  /** PF_DAEMON_ID. */
  daemonID: string;
  /** Default cleanupBoundMs. */
  boundMs?: number;
  /** One diagnostic line (no trailing newline); default: stderr. */
  log?: (line: string) => void;
}

/** Failures are logged, never thrown: the caller's re-dispatch proceeds either way. */
export async function reapOrphans(o: ReapOptions): Promise<void> {
  const log = o.log ?? ((line: string) => { process.stderr.write(line + '\n'); });
  const { err } = await cleanup({ wiID: o.wi, daemonID: o.daemonID }, o.boundMs ?? cleanupBoundMs);
  if (err !== null) {
    log(`runtime: ${o.wi}: orphan env-marker sweep incomplete: ${err.message}`);
  }
}
