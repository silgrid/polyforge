// session.ts — Go: internal/polyforge/observe/session.go (polyforge#286 dev.29 D3d): the v1.5 M4 session
// revalidation — the periodic holder check that bounds zombie discovery latency. Every monitor tick piggybacks a
// session-verify for each RUNNING job whose attachment carried a session id (RTMsg.session_id travels
// runtime→observe IN-PROCESS; the secret never leaves the station):
//
//   - matches === false → superseded: the monitor emits OBSuperseded once (the runtime kills, quarantines and
//     releases) and stops; no hub transition (superseded is not terminal);
//   - verify error (transport) → LOG ONLY, never act; retried after a bounded backoff.
//
// A boundary push the git face refuses for its credential re-runs the check at once (monitor.ts onPushResult).
// The verifier seam is observe.SessionVerifier (K0 F3); null disables the whole mechanism. The monitor-side
// functions (checkRevalidate, onVerifyResult, sessionFingerprint) are Monitor methods in monitor.ts.

import { createHash } from 'node:crypto';

/** Go: DefaultRevalidateEvery — the M4 cadence (per RUNNING job), ms. */
export const DefaultRevalidateEvery = 30_000;

/**
 * Go: verifyErrorBackoff — the retry cadence after a TRANSPORT-class verify failure (never the raw poll tick:
 * a dead hub is probed at 30s, not 500ms), ms.
 */
export const verifyErrorBackoff = 30_000;

/** Go: verifyCallBound — one verify call's wait bound from the monitor's side (a hung transport), ms. */
export const verifyCallBound = 70_000;

/** Go: verifyResult — the settle of one revalidation attempt. */
export interface VerifyResult {
  matches: boolean;
  /** the new holder's public fingerprint (m4 audit) */
  currentFingerprint: string;
  err: Error | null;
}

/** Go: api.SessionFingerprint — the PUBLIC handle of a session secret: hex(sha256(secret))[:16]. */
export function sessionFingerprint(sessionID: string): string {
  return createHash('sha256').update(sessionID, 'utf8').digest('hex').slice(0, 16);
}
