// lifecycle.ts — the runtime core's seam to the recovery lane (polyforge#286 dev.29 D1d, F18). Not a Go file:
// in Go, runtime.go/actor.go and recover.go/restart.go are one package and call each other as `*Runtime`
// methods. The TS port splits them over two modules — runtime/core (D1d) and runtime/recover (D1e), which
// imports core — so what runtime.go/actor.go call of recover.go/restart.go (and pitranscript.go's transcript
// sync) comes in as a Lifecycle that the station's assembly (E6) binds at newRuntime: core never imports the
// recovery module.
//
// Also here: the small pure helpers and names of recover.go/restart.go that runtime.go needs itself (Go:
// recover.go:276 errEngineStopped, :784 parkKindRelease, :780 EventCloseParked, :794 closeParked, :801
// parkedError, :813 closeParkedError; restart.go:330 isStaleSession, :621 closePending, :985 EventCloseRefused,
// :989 EventRetryExhausted). D1e imports them from here instead of porting them again (the D1a precedent:
// isTerminalStopReason lives in runtime/state's info.ts).

import { ERROR_CODES } from '../../../../contract/index.ts';
import { PfError, asPfError } from '@polyforge/kernel';
import type { runtime as seams } from '../../seams/index.ts';
import type { TokenIssuer } from '@polyforge/identity';
import { StatePaused, isTerminalStopReason, type JobCore, type JobState, type jobRecord } from '../state/index.ts';
import type { Runtime } from './runtime.ts';

type AgentHandle = seams.AgentHandle;

/**
 * What the runtime core calls of the recovery lane (recover.go, restart.go) and of the transcript sync
 * (pitranscript.go). Every method is bound to one Runtime (LifecycleFactory). Go's error returns are
 * rejections; the "always an error" ones (parkClose) are Promise<never>.
 */
export interface Lifecycle {
  // recover.go
  /**
   * Runtime.recoverCore (recover.go:45): the recovery engine for j (applyOB's OBNeedsRecovery on a RUNNING job
   * at the current spawn). Settles once the recovery ran to its end; never rejects (its failures are its own).
   */
  recoverCore(signal: AbortSignal, j: JobCore, cause: string, detail: string): Promise<void>;
  /**
   * Runtime.startEngine (recover.go:286): starts the execution engine for j as a fresh derivation and binds its
   * handle (agent, agentPID, agentStartedAt, spawnN advanced past the spawn journal). Rejects with
   * errEngineStopped when the shutdown landed while it started (torn down again), or the starter's error.
   */
  startEngine(signal: AbortSignal, j: JobCore, interruptedCause: string): Promise<AgentHandle>;
  /**
   * Runtime.killAgentTree (recover.go:928): tears j's agent tree down through the six layers and clears the
   * handle once the teardown is proven. Rejects only when a driver Run outlived its bounded teardown (the
   * caller parks; the handle stays in place).
   */
  killAgentTree(j: JobCore): Promise<void>;
  /**
   * Runtime.parkClose (recover.go:832): parks a close of j on the live Run its teardown left (kind close,
   * pause, blocked or release — parkKindRelease); finish runs on j's actor once that Run exits, for the park
   * still standing. Always rejects with the operator's 409 (closeParkedError).
   */
  parkClose(j: JobCore, kind: string, reason: string, finish: () => Promise<void>): Promise<never>;
  /**
   * Runtime.saveTaskWIP (recover.go:644): the task-repo WIP lane at a close point (keep = snapshot dirty
   * repos; false = the wrapped close, only drop stale WIP refs; chainOK = the close's chain push landed).
   * Best-effort: never rejects.
   */
  saveTaskWIP(j: JobCore, keep: boolean, chainOK: boolean): Promise<void>;
  /** Runtime.SaveTaskWIP (recover.go:663): the station's door (RuntimeFacade.saveTaskWIP); never rejects. */
  saveTaskWIPOf(signal: AbortSignal, wi: string): Promise<void>;

  // restart.go
  /** Runtime.Restart (restart.go:129): the startup reconciliation of the persisted records (RuntimeFacade.restart). */
  restart(signal: AbortSignal, resumeRecovery?: Promise<void>): Promise<void>;
  /** Runtime.reconcile (restart.go:185): one record's reconciliation, run as a turn of wi's actor (the retry timer posts it). */
  reconcile(wi: string): Promise<void>;
  /** Runtime.revalidatePaused (restart.go:904): posts every idle PAUSED, END_PENDING and SEALING record's revalidation (Run's tick). */
  revalidatePaused(): void;
  /**
   * reverifyHeld (dev.31 ROTDRAIN, not Go): after a key rotation the AIHub forced, verifies every held record once on
   * its own actor and releases the ones the AIHub answers CORE-404 for; settles with their number once every turn ran
   * (RuntimeFacade.reverifyHeld). Rejects only when the runtime stopped first.
   */
  reverifyHeld(signal: AbortSignal): Promise<number>;
  /**
   * Runtime.fence (restart.go:501): verifies j's session before a door pushes or ends under it, once per process
   * for a restored record. Rejects DAEMON-409 (not ours: settled locally) or DAEMON-503 (verify unanswered).
   */
  fence(j: JobCore): Promise<void>;
  /** Runtime.parkRefused (restart.go:428): the durable event and stderr line of a step the hub refused (typed 4xx). */
  parkRefused(j: JobCore, kind: string, state: JobState, cause: Error): void;
  /** Runtime.ResumePaused (restart.go:861): the live-holder half of `pf answer` (RuntimeFacade.resumePaused). */
  resumePaused(signal: AbortSignal, wi: string): Promise<string>;
  /**
   * Runtime.repeatPause (dev.30 S3): a repeat operator pause of j's PAUSED record (Stop's turn) — settles a pause
   * whose SessionEnd(paused) never landed (verify, then the reconcile's replay); a no-op for a pause that holds.
   */
  repeatPause(j: JobCore): Promise<void>;

  // pitranscript.go (D1c's; D1e binds it — its commitDirty calls it too)
  /** Runtime.syncLiveTranscript (pitranscript.go:251): the live transcript tail into the capsule; best-effort, never rejects. */
  syncLiveTranscript(capsuleDir: string): Promise<void>;
}

/** Builds the Lifecycle of one Runtime (D1e's recovery module; tests bind fakes). Called once, by newRuntime. */
export type LifecycleFactory = (r: Runtime) => Lifecycle;

/**
 * The token registry's revoke face (K0 F4) the runtime core uses: a work item's tokens die when its agent tree
 * is torn down for a close, a pause or a release, and when its job leaves the table.
 */
export type TokenRevoker = Pick<TokenIssuer, 'revokeDispatch' | 'revokeWI'>;

// ---------------------------------------------------------------------------
// recover.go / restart.go names and pure helpers runtime.go uses.

/** errEngineStopped (recover.go:276): startEngine's answer when the shutdown came while the engine started. */
export const errEngineStopped: Error = new Error('runtime: the shutdown came while the engine started');

/** EventCloseParked (recover.go:780): the durable record of a close parked on a live Run. */
export const EventCloseParked = 'close_parked';

/** parkKindRelease (recover.go:784): the park kind of a release (supersede, notOurs). */
export const parkKindRelease = 'release';

/** EventCloseRefused (restart.go:985): a close the hub refused (typed 4xx), parked for a human. */
export const EventCloseRefused = 'close_refused';

/** EventRetryExhausted (restart.go:989): a retry chain that hit its time bound. */
export const EventRetryExhausted = 'retry_exhausted';

/** job.closeParked (recover.go:794): a close of j is parked on a live Run. */
export function closeParked(j: JobCore): boolean {
  return j.closePark !== null;
}

/** job.parkedError (recover.go:801): the operator-facing answer of j's parked close. */
export function parkedError(j: JobCore, wi: string): PfError {
  return closeParkedError(wi, j.closePark?.kind ?? '');
}

/** closeParkedError (recover.go:813): the DAEMON-409 answer of a parked close of the given kind. */
export function closeParkedError(wi: string, kind: string): PfError {
  if (kind === parkKindRelease) {
    return new PfError(
      ERROR_CODES.ErrDaemonConflict,
      `${wi}: the release of this work item is parked — its session is no longer this daemon's, but the previous driver Run outlived its bounded teardown and may still write the capsule, so the capsule is not quarantined and the record not dropped next to it; the release finishes by itself once that Run exits (event ${EventCloseParked}; a daemon restart finishes it too)`,
    );
  }
  return new PfError(
    ERROR_CODES.ErrDaemonConflict,
    `${wi}: the close is parked — the previous driver Run outlived its bounded teardown and may still write the capsule, so nothing is pushed, saved or sealed next to it; the close finishes by itself once that Run exits (event ${EventCloseParked}; a daemon restart finishes it too)`,
  );
}

/** isStaleSession (restart.go:330): the hub's typed "this session no longer holds the work item" refusal (CORE-403 STALE_SESSION). */
export function isStaleSession(err: unknown): boolean {
  const ae = asPfError(err);
  if (!ae || ae.code !== ERROR_CODES.ErrCoreForbidden) return false;
  // Go: json.Unmarshal(ae.Extra, &struct{Reason string}) — an object whose "reason" is STALE_SESSION
  const extra = ae.extra?.text;
  if (extra !== undefined && extra.length > 0) {
    try {
      const v: unknown = JSON.parse(extra);
      if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
        // Go's decoder matches the field name exactly first, then case-insensitively
        const o = v as Record<string, unknown>;
        const key = Object.hasOwn(o, 'reason') ? 'reason' : Object.keys(o).find((k) => k.toLowerCase() === 'reason');
        if (key !== undefined && o[key] === 'STALE_SESSION') return true;
      }
    } catch {
      // Go: an Extra that does not unmarshal falls through to the detail
    }
  }
  return ae.detail.includes('STALE_SESSION');
}

/** closePending (restart.go:621): a retained Paused record whose terminal close has not reached aihub. */
export function closePending(rec: jobRecord): boolean {
  return rec.state === StatePaused && isTerminalStopReason(rec.stop_reason ?? '');
}
