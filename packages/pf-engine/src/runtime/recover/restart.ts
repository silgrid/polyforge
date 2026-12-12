// restart.ts — Go: internal/polyforge/runtime/restart.go (polyforge#286 dev.29 D1e): the station-start
// reconciliation and the one reconcile path (reference.md §6.2 on the v1.5 session model). restart asks aihub
// nothing: it seeds every runtime-state.json record and every claiming-journal entry into the job table and posts
// one reconcile turn per work item, so the socket serves at once and a hung hub holds only the work items waiting
// on it. Each actor first reaps the crashed station's step processes, then fences its record on the hub's session
// verify before it relaunches an agent, pushes under the session or sends a SessionEnd:
//
//   a claiming-journal entry (a start under way) → its journaled session still holds the WI → the same claim
//     replays and the start finishes; it does not → the entry goes.
//   any other record → reconcileRecord: verify, then by the hub's answer recover a crash mid-run, finish a
//     recorded close, retry a blocked close, replay a pending pause or terminal close, keep an operator pause, or
//     attach and resume once the operator cleared clean_pause (M3); not ours → notOurs (no hub transition).
//
// An unreachable hub is not a verdict: the record is kept and its actor retries with backoff (one bounded chain).
// A typed 4xx refusal is a verdict: a closing record parks, any other takes the ordinary blocked path once — except
// CORE-404 (the AIHub has no such work item for this Cell, polyforge#305 B2): the record is released (releaseGone).
//
// W72 (GATE-3C): the shutdown closes every entry here on its own — restart, reconcile, the resume door and the
// paused revalidation each check it (post and call refuse after it, and every turn re-checks), so no path of this
// module dispatches or re-enqueues once it began; the work already accepted runs to its end inside its actor turn,
// which drain waits for.

import * as gostd from '@polyforge/pf-core/gostd';
import { ERROR_CODES, wistatus, type api } from '../../../../contract/index.ts';
import { at, PfError, asPfError, errorText } from '@polyforge/kernel';
import {
  EventCloseRefused, FinishBlocked, FinishPaused, RTFinished, call, claim, claimRefused, closeParked, closePending,
  closeRetryNote, dropJob, errAbandoned, errStopped, hubUnavailable, isStaleSession, newJob, parkKindRelease,
  parkedError, pauseNetwork, post, pushFailedBody, refusedPushNote, release, retry, retryOutstanding, send,
  sessionFingerprint, stopOp, supersede, tap, tapDurable, type Runtime,
} from '../core/index.ts';
import { dirExists, sealReadOnly } from '../../../../execution/src/runtime/scene/index.ts';
import { StateClaiming, StateDone, StateEndPending, StatePaused, StateRecovering, StateRunning, StateSealing, canonicalID, clearClaiming, clearClaimingSession, isTerminalStopReason, jobOf, loadClaiming, loadState, persist, persistLog, plan, record, restoredJob, type JobCore, type JobState, type claimingRec, type jobRecord } from '../state/index.ts';
import { clearManualModels } from '../../../../workspace/index.ts';
import { isCredentialRefused, isPermanentPushRejection } from '../../../../execution/src/gitops/index.ts';
import { ParkEngine, parkKindOf, parkNote } from '../../stepcall/index.ts';
import {
  boundedFail, cancelIfRequested, killAgentTree, logf, parkClose, reapOrphansOf, recoverCore, recoverSeams,
  tryTransition,
} from './recover.ts';

// The hub's work-item statuses this file compares.
const { StatusRunning, StatusPaused, StatusParked, StatusWrapping, StatusDone, StatusFailed, StatusCanceled } = wistatus;

// ---------------------------------------------------------------------------
// the typed mid-flight failures (restart.go:57-104)

/**
 * MissingCapsuleError (restart.go:65): a recorded non-terminal work item whose capsule directory is absent under
 * the active workspace. Never rebuilt from the remote (a re-clone would discard unpublished local state); at
 * restart it blocks only that work item.
 */
export class MissingCapsuleError extends Error {
  readonly wi: string;
  readonly dir: string;
  constructor(wi: string, dir: string) {
    super(
      dir === ''
        ? `work item ${wi}: its state record names no capsule directory (written before records carried capsule_dir) — the daemon derives none; \`pf answer ${wi}\` re-claims it from the capsule chain, or give up with \`pf cancel ${wi}\``
        : `work item ${wi}: mid-flight capsule missing at ${dir} — it is NOT recoverable from the remote (unpublished local state would be lost); restore the capsule to that path manually, then \`pf answer ${wi}\` (or restart the daemon); or give up with \`pf cancel ${wi}\``,
    );
    this.name = 'MissingCapsuleError';
    this.wi = wi;
    this.dir = dir;
  }
}

/** UnmappedMidflightError (restart.go:83): a recorded work item whose project fell out of the [workspace] mapping. */
export class UnmappedMidflightError extends Error {
  readonly wi: string;
  readonly project: string;
  constructor(wi: string, project: string) {
    super(
      `work item ${wi}: mid-flight project ${gostd.goQuote(project)} is not in the [workspace] mapping — the capsule is NOT relocated and the work item is not recoverable until its workspace is re-added to the mapping in the config, then \`pf answer ${wi}\` (or restart the daemon) (\`pf doctor\` checks the mapping)`,
    );
    this.name = 'UnmappedMidflightError';
    this.wi = wi;
    this.project = project;
  }
}

/** SessionVerifyOutageError (restart.go:97): a session verify the hub REFUSED (a typed 4xx). */
export class SessionVerifyOutageError extends Error {
  readonly wi: string;
  readonly err: Error;
  constructor(wi: string, err: Error) {
    super(
      `work item ${wi}: aihub refused the restart's session verify (${err.message}); the work item is parked blocked and \`pf answer ${wi}\` re-claims it from its capsule chain`,
    );
    this.name = 'SessionVerifyOutageError';
    this.wi = wi;
    this.err = err;
  }
}

/**
 * Runtime.requireMidflightCapsule (restart.go:114): the no-silent-rebuild contract — the record's project must be
 * mapped and its recorded capsule directory must exist. null when it holds, else the typed error.
 */
export async function requireMidflightCapsule(r: Runtime, wi: string, project: string, dir: string): Promise<Error | null> {
  try {
    plan(r).workspaceFor(project);
  } catch {
    return new UnmappedMidflightError(wi, project);
  }
  if (dir !== '' && (await dirExists(dir))) return null;
  return new MissingCapsuleError(wi, dir);
}

// ---------------------------------------------------------------------------
// restart (restart.go:129) and reconcile (restart.go:185)

/**
 * Runtime.Restart (restart.go:129): loads runtime-state.json and the claiming journal and hands every work item to
 * its actor; it never waits on aihub. A journal entry whose session a record already carries was settled before
 * the crash and is dropped. signal is the station's run signal: its end cancels the actors. After the shutdown
 * began it rejects errStopped and writes nothing (W72).
 */
export async function restart(r: Runtime, signal: AbortSignal, resumeRecovery?: Promise<void>): Promise<void> {
  if (signal.aborted || r.signal.aborted) throw errStopped;
  const st = await loadState(r.statePath);
  if (signal.aborted) {
    r.cancel();
  } else {
    signal.addEventListener('abort', () => r.cancel(), { once: true });
  }
  const journal = await loadClaiming(r);
  if (r.signal.aborted) throw errStopped; // the shutdown came while the files were read: nothing seeded, nothing written
  const ids: string[] = [];
  const settled: string[] = [];
  let torn = false;
  for (const rec of st.jobs ?? []) {
    if (rec === null) continue;
    if (rec.session_id === '') {
      // a torn write: no session, nothing to reconcile
      logf(`runtime: ${rec.work_item_id}: record without a session dropped`);
      torn = true;
      continue;
    }
    if (!r.jobs.has(rec.work_item_id)) r.jobs.set(rec.work_item_id, restoredJob(r, rec));
    ids.push(rec.work_item_id);
  }
  for (const [id, e] of journal) {
    if (e === null) continue;
    const ex = r.jobs.get(id);
    if (ex !== undefined && ex.sessionID === e.session_id) {
      settled.push(id);
    } else if (ex === undefined) {
      r.jobs.set(id, newJob({ wi: id, sessionID: e.session_id, sessionFingerprint: sessionFingerprint(e.session_id), state: StateClaiming }));
      ids.push(id);
    }
  }
  for (const id of settled) await clearClaiming(r, id);
  if (torn) await persistLog(r, '');
  const reconcileRestored = () => {
    if (r.signal.aborted) return;
    for (const id of ids) {
      post(r, id, async () => {
        if (r.signal.aborted) return;
        // Reap even for a claiming entry: a crash can leave a writer before the first record lands.
        const j = jobOf(r, id);
        if (j !== null) await reapOrphansOf(r, id, j.capsuleDir);
        await reconcile(r, id);
      });
    }
  };
  // A host being validated must expose its records without replaying claims or dispatching steps.
  if (resumeRecovery) void resumeRecovery.then(reconcileRestored);
  else reconcileRestored();
}

/**
 * Runtime.reconcile (restart.go:185): the one reconcile path of a work item (its actor): a pending claiming-journal
 * entry first, then the job by its state. The retry chain posts it again after a backoff.
 */
export async function reconcile(r: Runtime, wi: string): Promise<void> {
  if (r.signal.aborted) return;
  const j = jobOf(r, wi);
  const e = (await loadClaiming(r)).get(wi) ?? null;
  if (e !== null && (j === null || j.sessionID !== e.session_id || j.state === StateClaiming)) {
    // a start under way when the station stopped: its journaled session still holds the WI → finish the start;
    // it does not → the intention is dead, the entry goes
    let err: unknown = null;
    try {
      await replayable(r, e);
      if (r.signal.aborted) throw errStopped; // W72: the shutdown came while the verify was on the wire
      await claim(r, r.signal, wi, wi, { models: e.models ?? null });
    } catch (x) {
      err = x;
    }
    if (err !== null && hubUnavailable(err) && j !== null && jobOf(r, wi) === j) {
      retry(r, j);
      return;
    }
    if (err !== null) logf(`runtime: ${wi}: claiming journal replay: ${errorText(err)}`);
    if (j !== null && j.state === StateClaiming) dropJob(r, j); // the restart's placeholder: the claim settled otherwise
    if (jobOf(r, wi) !== j) return; // the claim's own job (or nothing) now: settled
  }
  if (j === null) return;
  if (closeParked(j)) return; // a parked close finishes from its own waiter once the old Run exits
  switch (j.state) {
    case StateClaiming:
    case StateDone:
      return;
    case StateRunning:
    case StateRecovering:
      if (j.agent !== null) return; // live under this station
  }
  try {
    await reconcileRecord(r, j, CauseOperatorAttach);
  } catch (err) {
    if (hubUnavailable(err)) {
      retry(r, j);
      return;
    }
  }
  // The retry chain owns the backoff: reset only when nothing is outstanding, so a LATER episode backs off afresh.
  if (!retryOutstanding(j)) {
    j.retryInMs = 0;
    j.retryN = 0;
  }
}

/**
 * Runtime.replayable (restart.go:250): verifies a claiming-journal entry's session — settles when it still holds
 * the work item; an unanswered verify rejects DAEMON-503 (the entry kept); a stale entry is dropped and rejects.
 */
export async function replayable(r: Runtime, e: claimingRec): Promise<void> {
  let v: api.SessionVerifyResponse | null = null;
  let err: unknown = null;
  try {
    v = await r.hub.sessionVerify(e.work_item_id, e.session_id);
  } catch (x) {
    err = x;
  }
  if (err !== null && !claimRefused(err)) {
    throw new PfError(ERROR_CODES.ErrDaemonHubUnavailable, `${e.work_item_id}: claiming entry kept (aihub verify failed): ${errorText(err)}`);
  }
  if (err === null && v !== null && v.matches) return;
  await clearClaimingSession(r, e.work_item_id, e.session_id);
  throw new Error('stale claiming entry dropped (the journaled session no longer holds the work item)');
}

/**
 * Runtime.resumeRecord (restart.go:275): recovers a recorded job through the engine (recoverCore kills and reaps
 * the old tree first) and answers the live resume door's outcome. A job whose close or release is parked is
 * refused before anything changes (the parked 409).
 */
export async function resumeRecord(r: Runtime, j: JobCore, recoveryCause: string, detail: string): Promise<string> {
  if (closeParked(j)) throw parkedError(j, j.wi);
  j.state = StateRunning; // the hub is the authority: Paused/Recovering resume as RUNNING
  await recoverCore(r, r.signal, j, recoveryCause, detail);
  if (jobOf(r, j.wi) !== j) return ResumeClosed;
  const st = j.state;
  if (st === StateRunning) return ResumeAttached;
  if (st === StateRecovering && r.signal.aborted) {
    // the relaunch met the shutdown: the record is kept for the next start
    throw new PfError(
      ERROR_CODES.ErrDaemonGone,
      `${j.wi}: the daemon is shutting down; nothing was resumed here (the next daemon start resumes it)`,
    );
  }
  if (st === StateRecovering || closeParked(j)) return ResumeParked; // waits on the previous Run; re-enters by itself
  return ResumeClosed;
}

// ---------------------------------------------------------------------------
// finishing a recorded close

/**
 * Runtime.finishSeal (restart.go:309): finishes a recorded close (SEALING) with its recorded verdict; a reason the
 * crashed stop never wrote is nobody's verdict, so the close finishes BLOCKED for a human. A STALE_SESSION answer
 * finishes it locally; any other failure is retried by stopOp.
 */
export async function finishSeal(r: Runtime, j: JobCore): Promise<void> {
  let reason = j.stopReason;
  let note = j.endNote;
  if (!isTerminalStopReason(reason)) {
    reason = FinishBlocked;
    note = 'seal interrupted by a daemon crash before any verdict was recorded (cause unknown) — finished blocked for a human to decide';
    logf(`runtime: ${j.wi}: interrupted seal with no recorded verdict finished blocked (the human decides)`);
    tap(r, j.wi, 'interrupted_seal', { note });
    j.stopReason = reason;
    j.endNote = note;
    await persistLog(r, j.wi);
  }
  try {
    await stopOp(r, r.signal, j, reason, true, note);
  } catch (err) {
    if (isStaleSession(err)) await finishSealLocally(r, j, reason, '', asError(err));
  }
}

/**
 * Runtime.finishSealLocally (restart.go:352): ends a SEALING job whose session the hub no longer holds — the scene
 * sealed read-only, the job DONE and dropped, observe released, and an event that the local close never reached
 * the hub under this session. hubStatus is the hub's status when known (a verify), "" when not (a STALE_SESSION
 * refusal: the release names the requested end, unconfirmed).
 */
export async function finishSealLocally(r: Runtime, j: JobCore, reason: string, hubStatus: string, cause: Error): Promise<void> {
  try {
    await sealReadOnly(j.capsuleDir);
  } catch (err) {
    logf(`runtime: ${j.wi}: read-only seal incomplete: ${errorText(err)}`);
  }
  const terr = tryTransition(j, StateDone);
  if (terr !== null) logf(`runtime: ${j.wi}: sealing job could not reach DONE: ${terr.message}`);
  logf(`runtime: ${j.wi}: seal finished locally — the hub no longer holds this session: ${cause.message}`);
  // the event lands before the record goes (a crash between them repeats it at the next start, never loses it)
  await tapDurable(r, j.wi, 'seal_finished_locally', {
    reason,
    note:
      'the hub no longer holds this session (an earlier close landed with its answer lost, or an admin ended it): the work item\'s hub state is whatever was set there, not necessarily ' +
      reason,
    error: cause.message,
  });
  dropJob(r, j);
  if (reason !== FinishBlocked) await clearManualModels(r, j.wi); // as the ordinary terminal close does
  await persistLog(r, j.wi);
  if (hubStatus !== '') {
    send(r, { kind: RTFinished, spawn_n: 0, work_item: j.wi, reason: wistatus.verdictOf(hubStatus) });
    return;
  }
  send(r, { kind: RTFinished, spawn_n: 0, work_item: j.wi, reason, unconfirmed: true });
}

/** closeOutcome (restart.go:404): one pending-close attempt's answer. */
export type closeOutcome = number;
/** the hub took the close, or the session no longer holds the work item — nothing is left pending */
export const closeSettled: closeOutcome = 0;
/** a transient failure (transport, timeout, 5xx) — retried with the actor's backoff */
export const closeRetry: closeOutcome = 1;
/** the hub REFUSED the close (typed 4xx) — a deterministic answer: parked, never retried */
export const closeRefused: closeOutcome = 2;

/**
 * Runtime.endBlockedAtHub (restart.go:384): SessionEnd(parked) fenced on the secret — settled (accepted, or a
 * verify shows the session no longer holds the WI), refused (typed 4xx: parked end_pending) or retry.
 */
export async function endBlockedAtHub(r: Runtime, j: JobCore, secret: string, note: string, headSHA: string): Promise<closeOutcome> {
  let err: unknown;
  try {
    await r.hub.sessionEnd(j.wi, { session_id: secret, status: StatusParked, note: parkNote((await parkKindOf(j.capsuleDir)) || ParkEngine, note), head_sha: headSHA });
    return closeSettled;
  } catch (x) {
    err = x;
  }
  try {
    const v = await r.hub.sessionVerify(j.wi, secret);
    if (!v.matches) {
      logf(`runtime: ${j.wi}: blocked close failed (${errorText(err)}) but the session no longer holds the work item (status ${v.status}) — settled`);
      return closeSettled;
    }
  } catch {
    // an unanswered verify proves nothing: judged by the close's own error below
  }
  if (claimRefused(err)) {
    // the blocked close lands END_PENDING (finishBlocked) — where the record rests for a human
    parkRefused(r, j, EventCloseRefused, StateEndPending, asError(err));
    return closeRefused;
  }
  logf(`runtime: ${j.wi}: session-end(blocked) failed (will retry): ${errorText(err)}`);
  return closeRetry;
}

/**
 * Runtime.parkRefused (restart.go:428): parks a record whose step the hub REFUSED (a typed 4xx) — the durable event
 * and stderr line naming the refusal; nothing retries it and the record stays in state.
 */
export function parkRefused(r: Runtime, j: JobCore, kind: string, state: JobState, cause: Error): void {
  const reason = `the hub refused this step (${cause.message}) — a deterministic answer, so it is not retried automatically; the record stays ${state} for a human: fix the credential/hub state and restart the daemon (it reconciles the record afresh); \`pf cancel ${j.wi}\` frees the hub side, but this local record stays until a daemon start`;
  tap(r, j.wi, kind, { work_item: j.wi, state, error: cause.message, reason });
  logf(`runtime: ${j.wi}: ${reason}`);
}

/**
 * Runtime.closeBlocked (restart.go:448): one job's SessionEnd(blocked), pushing the local chain FIRST when push is
 * set, under the session credential that dies with the close. A permanent push rejection stops pushing (persisted)
 * and closes without it; a transient one is retried unless the session no longer holds the WI. Crash point
 * `bounded.closing` sits between the push and the SessionEnd.
 */
export async function closeBlocked(r: Runtime, j: JobCore, pushChain: boolean): Promise<closeOutcome> {
  const secret = j.sessionID;
  let note = j.endNote;
  const headSHA = j.endHead;
  const chain = j.git;
  const gaveUp = j.endPushGaveUp;
  if (pushChain && !gaveUp && (await dirExists(j.capsuleDir)) && (await dirExists(chain.gitDir))) {
    let perr: unknown = null;
    try {
      await recoverSeams.push(chain);
    } catch (x) {
      perr = x;
    }
    if (perr !== null) {
      if (!isPermanentPushRejection(perr)) {
        try {
          const v = await r.hub.sessionVerify(j.wi, secret);
          if (!v.matches) {
            logf(`runtime: ${j.wi}: blocked-close chain push failed (${errorText(perr)}) and the session no longer holds the work item (status ${v.status}) — settled without it`);
            return closeSettled;
          }
        } catch {
          // unanswered: the push is retried before the close
        }
        logf(`runtime: ${j.wi}: blocked-close chain push failed (will retry before the close): ${errorText(perr)}`);
        return closeRetry;
      }
      // a size refusal's paths and range join the close's note, kept with the record so a retried close carries them
      note = refusedPushNote(perr, note);
      j.endPushGaveUp = true;
      j.endNote = note;
      await persistLog(r, j.wi); // durable: a restart's retry must not push again either
      let local = '';
      try {
        local = await recoverSeams.head(chain);
      } catch {
        // Go: the local head is "" when it does not read
      }
      logf(`runtime: ${j.wi}: blocked-close chain push permanently rejected — closing without it (local head ${local} stays in the capsule): ${errorText(perr)}`);
      tap(r, j.wi, 'push_failed', pushFailedBody({
        phase: 'blocked-close',
        permanent: true,
        local_head: local,
        error: errorText(perr),
        note: 'the hub permanently refused the chain push; the blocked close goes out without it and the unpushed commits stay in the local capsule',
      }, perr));
    }
  }
  at('bounded.closing');
  return endBlockedAtHub(r, j, secret, note, headSHA);
}

/** Runtime.settleEndPending (restart.go:487): drops an end_pending job whose close is settled (and its journal entry). */
export async function settleEndPending(r: Runtime, j: JobCore): Promise<void> {
  const terr = tryTransition(j, StateDone);
  if (terr !== null) logf(`runtime: ${j.wi}: end_pending job could not reach DONE: ${terr.message}`);
  dropJob(r, j);
  await persistLog(r, j.wi);
  await clearClaimingSession(r, j.wi, j.sessionID);
}

/**
 * Runtime.fence (restart.go:501): verifies j's session before a door pushes or ends under it, once per process for
 * a record restored at restart. A mismatch settles the job locally and rejects DAEMON-409; an unanswered verify
 * rejects DAEMON-503 — nothing was done either way.
 */
export async function fence(r: Runtime, j: JobCore): Promise<void> {
  if (j.verified) return;
  let v: api.SessionVerifyResponse;
  try {
    v = await r.hub.sessionVerify(j.wi, j.sessionID);
  } catch (err) {
    throw new PfError(
      ERROR_CODES.ErrDaemonHubUnavailable,
      `${j.wi}: the restart has not verified this work item's session yet (aihub: ${errorText(err)}); nothing was done`,
    );
  }
  if (!v.matches) {
    await notOurs(r, j, v);
    throw conflict(`the session no longer holds ${j.wi} (current holder ${gostd.goQuote(v.current_fingerprint ?? '')}); the local record was released`);
  }
  j.verified = true;
}

/**
 * Runtime.finishBlocked (restart.go:529): boundedFail's tail once the blocked close was attempted — settled drops
 * the job, a refusal parks it end_pending with no retry, a transient failure parks it end_pending and retries.
 */
export async function finishBlocked(r: Runtime, j: JobCore, detail: string, outcome: closeOutcome): Promise<void> {
  const next = outcome !== closeSettled ? StateEndPending : StateDone;
  const terr = tryTransition(j, next);
  if (terr !== null) {
    // the verdict (or the pending close) is authoritative whatever the edge table says
    logf(`runtime: ${j.wi}: bounded fail: ${terr.message} — forcing ${next}`);
    j.state = next;
  }
  if (outcome === closeSettled) dropJob(r, j);
  await persistLog(r, j.wi);
  send(r, { kind: RTFinished, spawn_n: 0, work_item: j.wi, reason: FinishBlocked, detail });
  if (outcome === closeRefused) {
    logf(`runtime: ${j.wi}: blocked close refused by the hub — record kept end_pending for a human, not retried`);
  } else if (outcome === closeRetry) {
    logf(`runtime: ${j.wi}: blocked close not acknowledged by the hub — record kept end_pending, retrying`);
    retry(r, j);
  }
}

/**
 * Runtime.notOurs (restart.go:567): settles a job whose session the hub no longer holds. A terminal or parked work
 * item, or one back in preparation: the local tree collected and the record dropped. Another holder: released (supersede). No hub
 * transition. A Run that outlives its teardown parks the drop (kind release) and rejects the parked 409.
 */
export async function notOurs(r: Runtime, j: JobCore, v: api.SessionVerifyResponse): Promise<void> {
  switch (v.status) {
    case StatusDone:
    case StatusFailed:
    case StatusCanceled:
    case StatusParked:
    case wistatus.StatusDraft:
    case wistatus.StatusNeedsOwner:
    case wistatus.StatusReady: {
      if (wistatus.isTerminal(v.status)) await clearManualModels(r, j.wi);
      try {
        await killAgentTree(r, j);
      } catch {
        return parkClose(r, j, parkKindRelease, 'session_ended', async () => {
          try {
            await notOurs(r, j, v);
          } catch {
            // parked again: its own waiter finishes it
          }
        });
      }
      logf(`runtime: ${j.wi}: the session no longer holds the work item (hub says ${v.status}) — record dropped`);
      dropJob(r, j);
      await persistLog(r, j.wi);
      // the release names the hub's state (the decision feed records a hub cancel or block learned here)
      send(r, { kind: RTFinished, spawn_n: 0, work_item: j.wi, reason: wistatus.verdictOf(v.status) });
      return;
    }
    default:
      logf(`runtime: ${j.wi}: held by session ${gostd.goQuote(v.current_fingerprint ?? '')} — local tree killed, capsule quarantined, record dropped (no hub transition)`);
      return supersede(r, j, 'session_released', '', v.current_fingerprint ?? '');
  }
}

/**
 * Runtime.refusedNotOurs (restart.go:594): true when a failed capsule push was refused because the session no
 * longer holds the work item (the git face refused the credential and a verify confirms it): the job is settled by
 * notOurs and its observe monitor released.
 */
export async function refusedNotOurs(r: Runtime, j: JobCore, perr: Error | null): Promise<boolean> {
  if (perr === null || !isCredentialRefused(perr)) return false;
  let v: api.SessionVerifyResponse;
  try {
    v = await r.hub.sessionVerify(j.wi, j.sessionID);
  } catch {
    return false;
  }
  if (v.matches) return false;
  try {
    await notOurs(r, j, v);
  } catch {
    // a parked release finishes from its waiter
  }
  release(r, j.wi);
  return true;
}

/**
 * pausePending (restart.go:612): the operator pause whose SessionEnd(paused) never reached the hub (a clean Paused
 * record facing a running hub is that pause, never an interrupted resume).
 */
export function pausePending(rec: jobRecord): boolean {
  return rec.state === StatePaused && rec.clean_pause && rec.stop_reason === FinishPaused;
}

/**
 * Runtime.replayPause (polyforge#286 dev.30 S3): replays the network half of an operator pause whose
 * SessionEnd(paused) never landed, once the hub was verified running under this session — the one replay the
 * reconcile (a restart, the resume door) and a repeat pause (repeatPause) share. The orphans of the torn-down agent
 * go first; a typed refusal parks the record (close_refused, rejects DAEMON-409); any other failure rejects
 * DAEMON-503 with the record paused and its pause still pending.
 */
export async function replayPause(r: Runtime, j: JobCore, note: string): Promise<void> {
  const rec = record(j);
  const wi = rec.work_item_id;
  await reapOrphansOf(r, wi, j.capsuleDir);
  tap(r, wi, 'pending_pause_replay', { session_fingerprint: rec.session_fingerprint, note });
  try {
    await pauseNetwork(r, j);
  } catch (err) {
    if (claimRefused(err) && !isStaleSession(err)) {
      parkRefused(r, j, EventCloseRefused, rec.state, asError(err));
      throw conflict(`${wi}: the hub refused the pending operator pause replay (${errorText(err)}); the record stays paused and is not retried automatically`);
    }
    throw new PfError(ERROR_CODES.ErrDaemonHubUnavailable, `${wi}: pending pause replay failed (the record stays paused, its pause still pending): ${errorText(err)}`);
  }
  j.pauseSettled = true;
}

/**
 * Runtime.repeatPause (polyforge#286 dev.30 S3): a repeat operator pause of a PAUSED record, as a turn of its actor
 * (Stop). A pause that holds — settled, or no pending operator pause (pausePending) — is left as it is. One whose
 * SessionEnd(paused) never landed is settled now instead of at the next restart, the session verified first: the hub
 * still running under this session → replayPause; already paused with clean_pause → that SessionEnd landed with its
 * answer lost and nothing is resent; not ours → released (DAEMON-409); an unanswered verify → DAEMON-503, nothing
 * changed. A settled pause releases the observe monitor as a first pause does (RTFinished paused).
 */
export async function repeatPause(r: Runtime, j: JobCore): Promise<void> {
  if (j.pauseSettled || !pausePending(record(j))) return;
  const wi = j.wi;
  let v: api.SessionVerifyResponse;
  try {
    v = await r.hub.sessionVerify(wi, j.sessionID);
  } catch (err) {
    throw new PfError(ERROR_CODES.ErrDaemonHubUnavailable, `${wi}: session verify failed (its pending pause was not replayed; the record stays paused): ${errorText(err)}`);
  }
  if (!v.matches) {
    await notOurs(r, j, v);
    throw conflict(`the session no longer holds ${wi} (current holder ${gostd.goQuote(v.current_fingerprint ?? '')}); the local record was released`);
  }
  j.verified = true;
  if (v.status === StatusRunning) {
    await replayPause(r, j, 'session-end(paused) did not land after the pause record persisted; the pause replayed by a repeat pause');
  } else if (v.status !== StatusPaused || !v.clean_pause) {
    const why = v.status === StatusPaused ? 'paused without clean_pause (an operator resume cleared it)' : v.status;
    throw conflict(`${wi}: aihub says ${why} under this session; its pending pause was not replayed`);
  }
  j.pauseSettled = true;
  send(r, { kind: RTFinished, spawn_n: 0, work_item: wi, reason: FinishPaused });
}

/** conflict (restart.go:634): a DAEMON-409. */
export function conflict(detail: string): PfError {
  return new PfError(ERROR_CODES.ErrDaemonConflict, detail);
}

/** Runtime.executionDisabled (restart.go:639): the Cell's closed-execution reason ("" = open). */
export function executionDisabled(r: Runtime): string {
  return r.cfg.executionDisabled ? r.cfg.executionDisabled() : '';
}

/**
 * Runtime.reconcileRecord (restart.go:672): reconciles one recorded job against the hub's session verify — the
 * fence every restart step passes before it relaunches, pushes or ends; also the live resume door's body
 * (attachCause names its recovery cause). Answers the door's outcome; an unreachable hub rejects DAEMON-503
 * (reconcile retries it). See the Go file for the full table.
 */
export async function reconcileRecord(r: Runtime, j: JobCore, attachCause: string): Promise<string> {
  const rec = record(j);
  const wi = rec.work_item_id;
  let v: api.SessionVerifyResponse;
  try {
    v = await r.hub.sessionVerify(wi, rec.session_id);
  } catch (err) {
    if (claimRefused(err)) {
      logf(`runtime: ${wi}: session verify refused: ${errorText(err)}`);
      if (workItemGone(err)) {
        // polyforge#305 B2: the AIHub has no such work item for this Cell (gone, or no longer readable with its key) —
        // released, never parked: a park would hold a slot and come back at every start
        await releaseGone(r, j, asError(err));
        throw conflict(goneDetail(r, wi, asError(err)));
      }
      if (rec.state === StateEndPending || rec.state === StateSealing) {
        // the record's close already ran its aftermath once: a refusal is a final answer, parked here
        parkRefused(r, j, EventSessionVerifyOutage, rec.state, new SessionVerifyOutageError(wi, asError(err)));
        return ResumeClosed;
      }
      await blockUnrecoverable(r, j, new SessionVerifyOutageError(wi, asError(err)));
      throw err;
    }
    throw new PfError(ERROR_CODES.ErrDaemonHubUnavailable, `${wi}: session verify failed (nothing was resumed; retrying): ${errorText(err)}`);
  }
  if (!v.matches) {
    if (rec.state === StateEndPending) {
      await settleEndPending(r, j); // our close landed with its answer lost, or another session took over
      if (v.status === StatusParked) await cancelIfRequested(r, j.wi, j.capsuleDir); // the lost-answer close settled
      return '';
    }
    if (rec.state === StateSealing) {
      let reason = rec.stop_reason ?? '';
      if (!isTerminalStopReason(reason)) reason = FinishBlocked;
      await finishSealLocally(r, j, reason, v.status, new Error(`session verify: the session no longer holds the work item (hub says ${v.status})`));
      return '';
    }
    await notOurs(r, j, v);
    throw conflict(`the session no longer holds ${wi} (current holder ${gostd.goQuote(v.current_fingerprint ?? '')}); the local record was released`);
  }
  j.verified = true;
  if (r.signal.aborted) {
    // the shutdown came while the verify was on the wire: the record stays as it is for the next start
    throw new PfError(ERROR_CODES.ErrDaemonGone, `${wi}: the daemon is shutting down; nothing was resumed`);
  }
  if (rec.state === StateEndPending) {
    switch (await closeBlocked(r, j, true)) {
      case closeSettled:
        await settleEndPending(r, j);
        await cancelIfRequested(r, j.wi, j.capsuleDir);
        return ResumeClosed;
      case closeRefused:
        return ResumeClosed; // parked: the record keeps end_pending and nothing retries it
    }
    throw new PfError(ERROR_CODES.ErrDaemonHubUnavailable, wi + ': the blocked close has not reached aihub yet (retrying)');
  }
  // a close persisted without its end landing is replayed; wrapping is a done close cut between its two ends
  if ((v.status === StatusRunning || v.status === StatusPaused || v.status === StatusWrapping) && closePending(rec)) {
    tap(r, wi, 'pending_close_replay', {
      reason: rec.stop_reason ?? '',
      session_fingerprint: rec.session_fingerprint,
      note: "a retained record's terminal close persisted without its SessionEnd landing; the close is replayed",
    });
    const merr = await requireMidflightCapsule(r, wi, rec.project, rec.capsule_dir);
    if (merr !== null) {
      await blockUnrecoverable(r, j, merr);
      throw conflict(merr.message);
    }
    try {
      await stopOp(r, r.signal, j, rec.stop_reason ?? '', true, '');
    } catch (err) {
      if (claimRefused(err) && !isStaleSession(err)) {
        // stopOp already parked the record (close_refused): a deterministic refusal, not an outage
        return ResumeClosed;
      }
      tap(r, wi, 'pending_close_replay_failed', { reason: rec.stop_reason ?? '', error: errorText(err) });
      throw new PfError(ERROR_CODES.ErrDaemonHubUnavailable, `${wi}: pending close replay failed (record kept, retrying): ${errorText(err)}`);
    }
    return ResumeClosed;
  }
  if (v.status === StatusWrapping && rec.state === StateSealing) {
    // a done close cut between its two ends: the replayed seal repeats wrapping (the same verdict) and ends done
    await finishSeal(r, j);
    return ResumeClosed;
  }
  if (v.status === StatusRunning && pausePending(rec)) {
    await replayPause(r, j, 'crash between the pause record persist and SessionEnd(paused); the pause replayed at restart');
    throw conflict(`${wi}: its pending operator pause was replayed; the record stays paused`);
  }
  // a work item wrapping up mid-run is its lane's wrap step cut short: resumed like a running one (the wrap step
  // marks it wrapping again before it dispatches)
  if (v.status === StatusRunning || v.status === StatusWrapping) {
    const merr = await requireMidflightCapsule(r, wi, rec.project, rec.capsule_dir);
    if (merr !== null) {
      await blockUnrecoverable(r, j, merr); // the typed mid-flight block (never a rebuild from the remote)
      throw conflict(merr.message);
    }
    if (rec.state === StateSealing) {
      await finishSeal(r, j);
      return ResumeClosed;
    }
    return resumeRecord(r, j, causeDaemonRestart, 'daemon restart (crash mid-run)');
  }
  if (v.status === StatusPaused && v.clean_pause) {
    // the operator pause stands (a torn record reads Paused again — the hub is the authority)
    j.state = StatePaused;
    j.cleanPause = true;
    j.pauseSettled = true;
    throw conflict("clean_pause is still set at the hub — the operator's resume (the clean_pause=false PATCH) has not landed; nothing was resumed");
  }
  if (v.status === StatusPaused) {
    const why = executionDisabled(r);
    if (why !== '' && rec.state === StatePaused) {
      throw conflict(`${wi}: execution is disabled on this Cell: ${why} — the paused session stays paused (nothing was attached or started); run pf answer again once this Cell admits it`);
    }
    const merr = await requireMidflightCapsule(r, wi, rec.project, rec.capsule_dir);
    if (merr !== null) {
      await blockUnrecoverable(r, j, merr);
      throw conflict(merr.message);
    }
    await attach(r, j);
    return resumeRecord(r, j, attachCause, "session attach after the operator's pf answer");
  }
  if (wistatus.isTerminal(v.status)) {
    await notOurs(r, j, v);
    return ResumeClosed;
  }
  logf(`runtime: ${wi}: hub says ${v.status} with our session; record dropped`);
  dropJob(r, j);
  await persistLog(r, j.wi);
  throw conflict(`aihub says ${v.status} while the session still holds the work item; the local record was dropped`);
}

/**
 * Runtime.attach (restart.go:828): the same-session paused attach (M3) — the local clean_pause mirror follows the
 * hub BEFORE SessionAttach flips the hub to running, then SessionAttach under the retained secret.
 */
export async function attach(r: Runtime, j: JobCore): Promise<void> {
  j.cleanPause = false;
  try {
    await persist(r);
  } catch (err) {
    throw new PfError(ERROR_CODES.ErrDaemonInternal, errorText(err));
  }
  try {
    await r.hub.sessionAttach(j.wi, { work_item_id: j.wi, session_id: j.sessionID, machine_id: r.cfg.machineID ?? '' });
  } catch (err) {
    if (asPfError(err) !== null) throw err;
    throw new PfError(ERROR_CODES.ErrDaemonHubUnavailable, 'session attach: ' + errorText(err) + '; nothing was resumed');
  }
  if (r.signal.aborted) {
    // the shutdown came while the attach was on the wire: the hub says running under our session
    throw new PfError(
      ERROR_CODES.ErrDaemonGone,
      `${j.wi}: the session was attached but the daemon is shutting down; nothing was resumed here (the next daemon start resumes it)`,
    );
  }
}

/**
 * Runtime.ResumePaused (restart.go:861): the LIVE-holder half of the operator's `pf answer`, as a turn of the work
 * item's actor: ResumeAttached / ResumeAlreadyLive / ResumeClosed / ResumeParked, or DAEMON-404 (no record here),
 * DAEMON-409 (not a paused record, a pending close, clean_pause still set, not ours), DAEMON-503 (hub unreachable)
 * or DAEMON-410 (the shutdown — refused at the door, W72).
 */
export async function resumePaused(r: Runtime, signal: AbortSignal | null, wi: string): Promise<string> {
  const id = canonicalID(r, wi);
  try {
    return await call(r, signal, id, async () => {
      if (r.signal.aborted) throw errStopped; // W72: the turn itself re-checks the shutdown
      const j = jobOf(r, id);
      if (j === null) throw new PfError(ERROR_CODES.ErrDaemonNotFound, `no paused work item ${id} held by this daemon`);
      const st = j.state;
      if (st === StateRunning) return ResumeAlreadyLive; // an earlier resume or a live dispatch owns the record
      if (st !== StatePaused) throw conflict(`work item is ${st}; only a paused record resumes in place`);
      if (closeParked(j)) throw parkedError(j, id); // replaying it here would push next to that writer
      const rec = record(j);
      if (closePending(rec)) {
        throw conflict(`a ${rec.stop_reason ?? ''} close of the paused record is pending (its SessionEnd has not reached aihub); ${closeRetryNote(j)} — nothing was resumed`);
      }
      return reconcileRecord(r, j, causeOperatorResume);
    });
  } catch (err) {
    if (err === errAbandoned) {
      throw new PfError(ERROR_CODES.ErrDaemonGone, `${id}: the daemon is shutting down; nothing was resumed`);
    }
    throw err;
  }
}

/**
 * Runtime.revalidatePaused (restart.go:904): the M4 revalidation of the retained PAUSED records — one check per
 * paused record posted to its actor; a work item whose actor is busy is checked at a later tick. The shutdown
 * refuses every post (W72). polyforge#305 B2: the idle END_PENDING and SEALING records are checked too (a live close
 * the hub refused parks there until a human or a start), so a work item the AIHub no longer has is released within
 * one tick; a close parked on a live Run (closeParked) is left to its own waiter.
 */
export function revalidatePaused(r: Runtime): void {
  if (r.signal.aborted) return;
  const ids: string[] = [];
  for (const [id, j] of r.jobs) {
    if (revalidated(j.state) && !closeParked(j) && !r.boxes.has(id)) ids.push(id);
  }
  for (const id of ids) post(r, id, () => revalidatePausedRecord(r, id));
}

/**
 * reverifyHeld (dev.31 ROTDRAIN, not Go): the check after a key rotation the AIHub forced (it refused the Cell's old
 * key: an `aihub delete` left an empty store, or the key was reissued). Every held record but a claim still
 * materializing is verified once, as a turn of its own actor; only the typed missing-work-item answer (CORE-404)
 * releases it (releaseGone). A match, an unanswered verify, another refusal or another holder change nothing here —
 * the ordinary paths (the resume door, the revalidations, the next start) keep their say. Settles with the number
 * released once every turn ran; rejects only when the runtime stopped first (the station's mark then stays, and the
 * next start checks again).
 */
export async function reverifyHeld(r: Runtime, signal: AbortSignal): Promise<number> {
  let released = 0;
  const ids = [...r.jobs.keys()];
  const turns = ids.map((id) =>
    call(r, signal, id, async () => {
      const j = jobOf(r, id);
      if (j === null || j.state === StateClaiming || j.state === StateDone || closeParked(j) || r.signal.aborted) return;
      let err: unknown = null;
      try {
        await r.hub.sessionVerify(id, j.sessionID);
      } catch (x) {
        err = x;
      }
      if (err === null || !workItemGone(err)) return;
      await releaseGone(r, j, asError(err));
      released++;
    }),
  );
  const out = await Promise.allSettled(turns);
  const stopped = out.find((o) => o.status === 'rejected');
  if (stopped !== undefined && (r.signal.aborted || signal.aborted)) throw (stopped as PromiseRejectedResult).reason;
  return released;
}

/** workItemGone (dev.31 ROTDRAIN): the AIHub's typed missing-work-item answer (CORE-404) to a call on the work item. */
export function workItemGone(err: unknown): boolean {
  return asPfError(err)?.code === ERROR_CODES.ErrCoreNotFound;
}

/** The states the periodic revalidation checks (polyforge#305 B2: paused, and where a refused close parks). */
function revalidated(st: JobState): boolean {
  return st === StatePaused || st === StateEndPending || st === StateSealing;
}

/** goneDetail: why a record was released (the event's detail, the log line, the resume door's refusal). */
function goneDetail(r: Runtime, wi: string, cause: Error): string {
  const why = r.cfg.rotationReverify?.() === true
    ? `the AIHub this Cell now uses has no work item ${wi} (${cause.message}) after a key rotation the AIHub forced (it refused the old key — its store was replaced, e.g. by an aihub delete)`
    : `the AIHub has no work item ${wi} (${cause.message}) for this Cell — it is not there, or this Cell's key can no longer read it (e.g. the AIHub was restored to an earlier snapshot, or the project membership was removed)`;
  return `${why}: the local job was released and its capsule quarantined (bytes kept, beside it as .quarantined.<time>); nothing was sent to the AIHub and nothing is retried`;
}

/**
 * releaseGone (dev.31 ROTDRAIN): releases j as a supersession does (its tree killed, its tokens revoked, its capsule
 * quarantined, the record dropped and persisted), naming the missing work item in a work_item_gone event; no hub
 * transition (the AIHub has no such work item to end). A Run that outlives its teardown parks the release, finished
 * once that Run exits. A kill -9 anywhere in it converges: the next start under the station's mark verifies again.
 */
export async function releaseGone(r: Runtime, j: JobCore, cause: Error): Promise<void> {
  const detail = goneDetail(r, j.wi, cause);
  logf(`runtime: ${j.wi}: ${detail}`);
  try {
    await supersede(r, j, EventWorkItemGone, detail, '', 'the AIHub has no such work item: nothing to resume or close there');
  } catch {
    // a parked release finishes from its waiter
  }
  release(r, j.wi);
}

/**
 * Runtime.revalidatePausedRecord (restart.go:926): verifies one retained record's session (wi's actor). polyforge#305
 * B2: the AIHub's CORE-404 releases it (releaseGone), whatever its revalidated state; for a paused record a session the
 * hub no longer holds settles as notOurs; a match, an unanswered verify or another refusal changes nothing.
 */
export async function revalidatePausedRecord(r: Runtime, wi: string): Promise<void> {
  const j = jobOf(r, wi);
  if (j === null || !revalidated(j.state) || closeParked(j) || r.signal.aborted) return;
  let v: api.SessionVerifyResponse;
  try {
    v = await r.hub.sessionVerify(wi, record(j).session_id);
  } catch (err) {
    if (workItemGone(err)) await releaseGone(r, j, asError(err));
    return;
  }
  if (v.matches || j.state !== StatePaused) return;
  try {
    await notOurs(r, j, v);
  } catch {
    // a parked release finishes from its waiter
  }
}

/**
 * Runtime.blockUnrecoverable (restart.go:946): blocks ONE mid-flight record whose capsule is missing, whose project
 * is unmapped, or whose session verify the hub refused — the ordinary bounded-fail path, with a durable event
 * naming the cause.
 */
export async function blockUnrecoverable(r: Runtime, j: JobCore, cause: Error): Promise<void> {
  let kind = EventCapsuleMissing;
  const body: Record<string, unknown> = { work_item: j.wi, project: j.project };
  let detail: string;
  if (cause instanceof UnmappedMidflightError) {
    kind = EventProjectUnmapped;
    body['project'] = cause.project;
    detail = `project ${gostd.goQuote(cause.project)} is not in the daemon's [workspace] mapping — re-add it to the config, then \`pf answer ${j.wi}\``;
  } else if (cause instanceof SessionVerifyOutageError) {
    kind = EventSessionVerifyOutage;
    detail = cause.message;
  } else if (cause instanceof MissingCapsuleError) {
    body['path'] = cause.dir;
    detail = `capsule missing at ${cause.dir} — it is never rebuilt from the remote; \`pf answer ${j.wi}\` re-claims the work item from its capsule chain`;
  } else {
    detail = cause.message;
  }
  body['reason'] = detail;
  tap(r, j.wi, kind, body);
  logf(`runtime: ${j.wi}: blocked at restart: ${detail}`);
  // enter the recovery state so boundedFail's closing edge (→ done | end_pending) is a legal one
  j.state = StateRecovering;
  await boundedFail(r, r.signal, j, detail);
}

// ---------------------------------------------------------------------------
// names (restart.go:978-1027)

/** Restart-time block reason kinds — also the durable event kinds (restart.go:980). */
export const EventCapsuleMissing = 'capsule_missing';
export const EventProjectUnmapped = 'project_unmapped';
export const EventSessionVerifyOutage = 'session_verify_outage';
/** A record released because the AIHub has no such work item for the Cell (CORE-404; dev.31 ROTDRAIN, polyforge#305 B2). */
export const EventWorkItemGone = 'work_item_gone';

/** Resume outcomes of the live-holder resume door (restart.go:993; RuntimeFacade.resumePaused). */
export const ResumeAttached = 'attached';
export const ResumeAlreadyLive = 'already_live';
export const ResumeClosed = 'closed';
export const ResumeParked = 'parked';

/**
 * CauseOperatorAttach (restart.go:1015): the recovery cause of a session attach after a graceful operator
 * shutdown; the driver bridge reads it so an interruption under this cause archives no attempt.
 */
export const CauseOperatorAttach = 'operator daemon shutdown';

/** Recovery causes that are lifecycle events, exempt from the consecutive-failures ledger (restart.go:1019). */
export const causeDaemonRestart = 'daemon_restart';
export const causeOperatorResume = 'operator resume';

// ---------------------------------------------------------------------------

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

