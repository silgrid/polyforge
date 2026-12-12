// routes.ts — the job-control routes (polyforge#286 dev.29 E2). Go: internal/polyforge/daemon/routes.go
// submitRoute (:258), adoptRoute (:467), queuedSubmit (:531), resumePausedRoute (:559), parkedWIClose (:603),
// closeJob (:614), noJobClose (:661), terminalOf (:676), pauseRoute (:695) and wrapRoute (:699).
//
// Reach (every row here is a POST): the user face only — a step or task token is refused by the guard (DAEMON-403)
// before any of these handlers.

import type { EngineResponse } from '../../../../apps/pf/src/kernel/index.ts';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as capsule from '../../../execution/src/capsule/index.ts';
import { ERROR_CODES, api, cli, decode, go, marshal, type GoType, wistatus } from '../../../contract/index.ts';
import { normalizeModels } from '../../../settings/src/index.ts';
import { asPfError, errorText, PfError } from '@polyforge/kernel';
import { ErrClaimClosed, FinishFailed, FinishPaused, FinishWrapped } from '@polyforge/pf-engine/runtime/core';
import { ResumeAttached } from '@polyforge/pf-engine/runtime/recover';
import { AdoptNotInPreparation, adoptRefusal } from '../../../execution/src/runtime/scene/index.ts';
import { StatePaused } from '@polyforge/pf-engine/runtime/state';
import { shuttingDownText } from '../../../execution/src/resources/index.ts';
import { answerError, answerErrorOf, answerJSON, type RouteHandler } from '../../../../apps/station/src/routes/index.ts';
import { capsuleLaneGraph } from '../../../execution/src/step/lanegraph.ts';
import { decodeBody } from './body.ts';
import { StatusParked, canonWI, isError, mapCloseErr, resolveWI, terminalStatus } from './daemon.ts';
import { ctxOf, type JobsCtx, type JobsDeps, type SubmitWait } from './deps.ts';
import { ReqOrigin, originOf } from './identity.ts';
import { placementFor, type SubmitPlacement } from './placement.ts';
import type { SessionClaims } from '../../../workitem/index.ts';

/** Go reasonPaused: the pause close reason (protocol.FinishPaused). */
export const reasonPaused = FinishPaused;

/** Go closeResponse: a close's answer; outcome sealed | already_terminal | already_paused. */
export interface CloseResponse {
  work_item_id: string;
  slug?: string;
  outcome: string;
  status?: string;
  reason?: string;
}
const CloseResponse: GoType<CloseResponse> = go.struct('daemon.closeResponse', () => [
  go.field('work_item_id', go.string),
  go.field('slug', go.string, 'omitempty'),
  go.field('outcome', go.string),
  go.field('status', go.string, 'omitempty'),
  go.field('reason', go.string, 'omitempty'),
]);

/** Go resumeBlockedResponse: the POST /jobs/{wi}/claim {"resume": true} answer. */
export interface ResumeBlockedResponse {
  resumed: boolean;
  work_item_id: string;
  deferred?: boolean;
}
const ResumeBlockedResponse: GoType<ResumeBlockedResponse> = go.struct('daemon.resumeBlockedResponse', () => [
  go.field('resumed', go.bool),
  go.field('work_item_id', go.string),
  go.field('deferred', go.bool, 'omitempty'),
]);

/** The submit route's body (Go: an anonymous struct). */
interface SubmitBody {
  priority?: string;
  models?: string[] | null;
  origin?: ReqOrigin | null;
  resume?: boolean;
}
const SubmitBody: GoType<SubmitBody> = go.struct('', () => [
  go.field('priority', go.string),
  go.field('models', go.slice(go.string), 'omitempty'),
  go.field('origin', go.ptr(ReqOrigin), 'omitempty'),
  go.field('resume', go.bool, 'omitempty'),
]);

const AdoptBody: GoType<{ bundle?: string }> = go.struct('', () => [go.field('bundle', go.string)]);
const OriginBody: GoType<{ origin?: ReqOrigin | null }> = go.struct('', () => [go.field('origin', go.ptr(ReqOrigin), 'omitempty')]);
const WrapBody: GoType<{ reason?: string }> = go.struct('', () => [go.field('reason', go.string)]);

/** Go cli.SubmitStateClaimed / SubmitStateQueued: the SubmitResponse states. */
export const SubmitStateClaimed = 'claimed';
export const SubmitStateQueued = 'queued';

/** Go writeJSON over a typed value. */
function answerTyped<T>(status: number, t: GoType<T>, v: T): EngineResponse {
  return answerJSON(status, marshal(t, v));
}

/** Go writeAdmissionErr's one case: the latched shutdown. */
function admissionRefusal(): EngineResponse {
  return answerError(ERROR_CODES.ErrDaemonGone, shuttingDownText);
}

/** Go queuedSubmit: the answer of a submit whose entry waits on the queue — no placement, the missing-clone warning rides it. */
function queuedSubmit(wi: string, placement: SubmitPlacement | null, reason: string): EngineResponse {
  const ans: cli.SubmitResponse = { accepted: true, work_item_id: wi, state: SubmitStateQueued, queued_reason: reason };
  if (placement !== null) ans.missing_repos = placement.missingRepos;
  return answerTyped(200, cli.SubmitResponse, ans);
}

/** The outcome of sw, or the request's end (Go: select on sw.ch and r.Context().Done()). */
function outcomeOrAbort(sw: SubmitWait, signal: AbortSignal): Promise<{ outcome: unknown } | 'aborted'> {
  if (signal.aborted) return Promise.resolve('aborted');
  return new Promise((resolve) => {
    const onAbort = () => resolve('aborted');
    signal.addEventListener('abort', onAbort, { once: true });
    sw.outcome.then((outcome) => {
      signal.removeEventListener('abort', onAbort);
      resolve({ outcome });
    });
  });
}

/** POST /jobs/{wi}/claim: `pf submit` (queued, then dispatched) and the claim half of `pf answer` of a blocked work item. */
export function claimRoute(deps: JobsDeps): RouteHandler {
  return async (req) => {
    const { cell, engine } = ctxOf(deps, req);
    const { rt, queue } = cell;
    const wi = req.params['wi']!;
    const body = decodeBody(SubmitBody, req.body);
    const resume = body.resume === true;
    let models: string[] | null = null;
    if (body.models !== undefined && body.models !== null) {
      try {
        models = normalizeModels(body.models);
      } catch (e) {
        return answerError(ERROR_CODES.ErrDaemonBadInput, 'models: ' + errorText(e));
      }
    }
    if (cell.shuttingDown()) return admissionRefusal();
    const drain = resume ? cell.hostPauseRefusal?.() : cell.drainRefusal();
    if (drain) return answerErrorOf(drain);
    const disabled = cell.execDisabledRefusal();
    if (disabled !== null) return answerErrorOf(disabled);
    // Canonical id (F2): the queue, the dispatcher and the runtime key by the id the claim resolves to; the
    // operator's spelling is noted as an alias. An unresolvable spelling passes through unchanged.
    let [canonical, resolved] = await resolveWI(cell, wi);
    if (canonical === '') canonical = wi;
    rt.noteAlias(wi, canonical);
    const ji = rt.info(canonical);
    // a RETAINED paused job is not an active run: a submit over it flows to the hub's own gate
    if (ji !== null && ji.state !== StatePaused) return answerError(ERROR_CODES.ErrDaemonConflict, 'work item is already active on this daemon');
    if (queue.isPending(canonical)) return answerError(ERROR_CODES.ErrDaemonConflict, 'work item is already queued on this daemon');
    // the pre-claim placement and workspace-yaml checks on the submit face (a failed probe refuses nothing; a
    // resume skips them: its start answers the same refusals directly)
    let probe: api.WorkItem | null = null;
    if (!resume) {
      probe = resolved;
      if (probe === null) {
        try {
          probe = await cell.hub.getWorkItem(canonical);
        } catch {
          probe = null;
        }
      }
    }
    if (probe !== null && probe.project !== '') {
      await rt.loadWorkspace(probe.project);
      // polyforge#175: the installed bundle must load, refused here so `pf submit` sees it directly
      if (probe.bundle_name !== null && probe.bundle_name !== undefined) {
        await rt.checkBundle(canonical, probe.project, probe.bundle_name, probe.lane_pin ?? null);
      }
    }
    const placement = probe !== null ? await placementFor(cell, probe, engine) : null;
    const origin = originOf(body.origin);
    if (resume) {
      const paused = cell.hostPauseRefusal?.();
      if (paused) return answerErrorOf(paused);
      const admitted = cell.beginAdmit();
      // The claim's driver must outlive this request.
      try {
        await rt.start(cell.runSignal(), canonical, { origin });
        return answerTyped(200, ResumeBlockedResponse, { resumed: true, work_item_id: canonical });
      } catch (err) {
        const ae = asPfError(err);
        if (ae === null || ae.code !== ERROR_CODES.ErrDaemonHubUnavailable) {
          // a pf wrap/pause landed while this claim was materializing
          if (isError(err, ErrClaimClosed)) return answerError(ERROR_CODES.ErrDaemonConflict, errorText(err));
          return answerErrorOf(err);
        }
        process.stderr.write(`daemon: resume ${canonical} deferred, queued for the claim: ${errorText(err)}\n`);
      } finally {
        admitted();
      }
      const again = cell.hostPauseRefusal?.();
      if (again) return answerErrorOf(again);
    }
    // `accepted` (or a deferred resume) is answered only once the entry is on disk; the submit's waiter is armed
    // before its entry can be taken, and a new submit re-checks the drain together with its enqueue
    let sw: SubmitWait | null = null;
    if (!resume) {
      sw = queue.armSubmitWait(canonical);
      if (sw === null) return answerError(ERROR_CODES.ErrDaemonConflict, 'work item is already queued on this daemon');
      const again = cell.drainRefusal();
      if (again !== null) {
        queue.dropSubmitWait(canonical, sw);
        return answerErrorOf(again);
      }
    }
    // an unbinding reload may have closed the plane while this submit awaited the hub: the plane is checked again in
    // the same synchronous step as the admission reservation, which the unbind's held-work check counts — so either the
    // unbind sees this submit and is refused, or this submit sees the closed plane and queues nothing
    const closed = cell.execDisabledRefusal();
    if (closed !== null) {
      if (sw !== null) queue.dropSubmitWait(canonical, sw);
      return answerErrorOf(closed);
    }
    const admitted = cell.beginAdmit();
    try {
      await queue.enqueue({ workItemID: canonical, priority: body.priority ?? '', models, origin });
    } catch (err) {
      if (sw !== null) queue.dropSubmitWait(canonical, sw);
      return answerError(ERROR_CODES.ErrDaemonInternal, 'submit queue could not be persisted: ' + errorText(err));
    } finally {
      admitted();
    }
    if (resume || sw === null) return answerTyped(200, ResumeBlockedResponse, { resumed: true, work_item_id: canonical, deferred: true });
    queue.dispatch();
    if (queue.isPending(canonical) && queue.dropSubmitWait(canonical, sw)) return queuedSubmit(canonical, placement, 'waiting for a free execution slot');
    const got = await outcomeOrAbort(sw, req.signal);
    if (got === 'aborted') {
      // a later refusal is the submit_rejected event
      queue.dropSubmitWait(canonical, sw);
      sw.abandon();
      throw req.signal.reason;
    }
    const outcome = got.outcome;
    if (outcome === null || outcome === undefined) {
      const ans: cli.SubmitResponse = { accepted: true, work_item_id: canonical, state: SubmitStateClaimed };
      if (placement !== null) {
        ans.machine_id = placement.machineID;
        ans.capsule_path = placement.capsulePath;
        ans.missing_repos = placement.missingRepos;
      }
      return answerTyped(200, cli.SubmitResponse, ans);
    }
    if (asPfError(outcome)?.code === ERROR_CODES.ErrDaemonHubUnavailable) {
      return queuedSubmit(canonical, placement, 'aihub could not be reached; the claim is retried with backoff');
    }
    if (engine.isClaimDeferred(outcome)) return queuedSubmit(canonical, placement, 'the daemon is shutting down; the claim replays at its next start');
    if (isError(outcome, ErrClaimClosed)) return answerError(ERROR_CODES.ErrDaemonConflict, errorText(outcome));
    return answerErrorOf(outcome);
  };
}

/** The session claim routes' answer: the claim without its secret. */
export interface SessionClaimAnswer {
  work_item_id: string;
  slug: string;
  project: string;
  state: string;
  claimed_at: string;
  machine_id: string;
}
const SessionClaimAnswer: GoType<SessionClaimAnswer> = go.struct('daemon.sessionClaimAnswer', () => [
  go.field('work_item_id', go.string),
  go.field('slug', go.string),
  go.field('project', go.string),
  go.field('state', go.string),
  go.field('claimed_at', go.string),
  go.field('machine_id', go.string),
]);
const SessionClaimBody: GoType<{ origin?: ReqOrigin | null; approve?: boolean }> = go.struct('', () => [
  go.field('origin', go.ptr(ReqOrigin), 'omitempty'),
  go.field('approve', go.bool, 'omitempty'),
]);
const SessionNoteBody: GoType<{ kind?: string; title?: string; body?: string; evidence?: string }> = go.struct('', () => [
  go.field('kind', go.string),
  go.field('title', go.string),
  go.field('body', go.string),
  go.field('evidence', go.string),
]);

function sessionsOf(cell: JobsCtx['cell']): SessionClaims {
  if (cell.sessions === undefined) throw new PfError(ERROR_CODES.ErrDaemonInternal, 'this Cell keeps no session claims');
  return cell.sessions;
}

/**
 * POST /jobs/{wi}/session-claim: `pf submit --session` — the work item taken to running for a session that works it
 * by hand; this host holds the claim and runs no lane for it.
 */
export function sessionClaimRoute(deps: JobsDeps): RouteHandler {
  return async (req) => {
    const { cell } = ctxOf(deps, req);
    const body = decodeBody(SessionClaimBody, req.body);
    if (cell.shuttingDown()) return admissionRefusal();
    const drain = cell.drainRefusal();
    if (drain !== null) return answerErrorOf(drain);
    const disabled = cell.execDisabledRefusal();
    if (disabled !== null) return answerErrorOf(disabled);
    const canonical = await canonWI(cell, req.params['wi']!);
    if (cell.rt.info(canonical) !== null || cell.queue.isPending(canonical)) {
      return answerError(ERROR_CODES.ErrDaemonConflict, `${canonical} is already a lane run on this daemon (running or queued): a session claim takes a work item no lane runs`);
    }
    const again = cell.drainRefusal();
    if (again) return answerErrorOf(again);
    const done = cell.beginAdmit();
    try {
      const c = await sessionsOf(cell).claim(canonical, body.approve === true);
      return answerTyped(200, SessionClaimAnswer, { work_item_id: c.work_item_id, slug: c.slug, project: c.project, state: c.state, claimed_at: c.claimed_at, machine_id: cell.machineID });
    } finally { done(); }
  };
}

/** POST /jobs/{wi}/session-note: `pf step note --wi` — a run note of a work item a session claim of this host holds. */
export function sessionNoteRoute(deps: JobsDeps): RouteHandler {
  return async (req) => {
    const { cell } = ctxOf(deps, req);
    const b = decodeBody(SessionNoteBody, req.body);
    const canonical = await canonWI(cell, req.params['wi']!);
    const n = await sessionsOf(cell).note(canonical, { kind: b.kind ?? '', title: b.title ?? '', body: b.body ?? '', evidence: b.evidence ?? '' });
    return answerJSON(200, marshal(api.RunNote, n));
  };
}

/** GET /jobs/{wi}/session-notes: the run notes of a work item a session claim of this host holds. */
export function sessionNotesRoute(deps: JobsDeps): RouteHandler {
  return async (req) => {
    const { cell } = ctxOf(deps, req);
    const canonical = await canonWI(cell, req.params['wi']!);
    return answerJSON(200, marshal(api.RunNotesList, await sessionsOf(cell).notes(canonical)));
  };
}

/** POST /jobs/{wi}/adopt: stage an exported capsule chain for a queued registration ticket's next claim. */
export function adoptRoute(deps: JobsDeps): RouteHandler {
  return async (req) => {
    const { cell } = ctxOf(deps, req);
    const { rt, queue } = cell;
    const wi = req.params['wi']!;
    const body = decodeBody(AdoptBody, req.body);
    if ((body.bundle ?? '') === '') return answerError(ERROR_CODES.ErrDaemonBadInput, 'adopt: the request names no bundle');
    if (cell.shuttingDown()) return admissionRefusal();
    const drain = cell.drainRefusal();
    if (drain !== null) return answerErrorOf(drain);
    const disabled = cell.execDisabledRefusal();
    if (disabled !== null) return answerErrorOf(disabled);
    let item: api.WorkItem | null;
    try {
      item = await cell.hub.getWorkItem(wi);
    } catch (err) {
      const ae = asPfError(err);
      if (ae !== null && ae.httpStatus < 500) return answerErrorOf(err);
      return answerError(
        ERROR_CODES.ErrDaemonHubUnavailable,
        `adopt: the work item ${wi} could not be read at aihub (nothing staged; retry later): ${errorText(err)}`,
      );
    }
    if (!item || item.id === '' || item.project === '') {
      return answerError(ERROR_CODES.ErrDaemonHubUnavailable, `adopt: aihub answered no id or project for ${wi} (nothing staged)`);
    }
    rt.noteAlias(wi, item.id);
    const live = rt.info(item.id) !== null;
    const pending = queue.isPending(item.id);
    if (!wistatus.PrepStatuses.includes(item.status) || live || pending) {
      const why = live || pending ? 'this daemon holds it or has its claim queued' : 'it is ' + item.status + ' at aihub';
      return answerErrorOf(
        adoptRefusal(
          AdoptNotInPreparation,
          `adopt into ${item.id} refused: ${why} — a capsule chain is adopted only by a registration ticket in preparation (draft, needs_owner or ready) that was never claimed`,
          null,
        ),
      );
    }
    await rt.loadWorkspace(item.project);
    const info = await rt.stageAdopt(req.signal, item, body.bundle!);
    return answerTyped(200, cli.AdoptResponse, info);
  };
}

/** POST /jobs/{wi}/resume-paused: the live-holder half of `pf answer` on a work item this Cell holds paused. */
export function resumePausedRoute(deps: JobsDeps): RouteHandler {
  return async (req) => {
    const { cell } = ctxOf(deps, req);
    const wi = req.params['wi']!;
    decodeBody(OriginBody, req.body);
    if (cell.shuttingDown()) return admissionRefusal();
    // a resume continues a run: refused before any re-attach
    const disabled = cell.execDisabledRefusal();
    if (disabled !== null) return answerErrorOf(disabled);
    const canonical = await canonWI(cell, wi);
    cell.rt.noteAlias(wi, canonical);
    const paused = cell.hostPauseRefusal?.();
    if (paused) return answerErrorOf(paused);
    const done = cell.beginAdmit();
    try {
      if (cell.rt.info(canonical) === null && cell.sessions?.holds(canonical)) {
        await cell.sessions.resume(canonical);
        return answerTyped(200, cli.ResumePausedResponse, { resumed: true, work_item_id: canonical, outcome: OutcomeSessionAttached });
      }
      // The continuation must survive the CLI hanging up.
      const outcome = await cell.rt.resumePaused(cell.runSignal(), canonical);
      return answerTyped(200, cli.ResumePausedResponse, { resumed: outcome === ResumeAttached, work_item_id: canonical, outcome });
    } finally { done(); }
  };
}

/**
 * Go parkedWIClose: a close that finds no local job because the work item is parked has nothing to seal — refused
 * with the owner-move copy. null = not parked (the caller falls through to terminalOf/404).
 */
async function parkedWIClose(ctx: JobsCtx, wi: string): Promise<EngineResponse | null> {
  let item: api.WorkItem | null;
  try {
    item = await ctx.cell.hub.getWorkItem(wi);
  } catch {
    return null;
  }
  if (!item || item.status !== StatusParked) return null;
  return answerError(
    ERROR_CODES.ErrDaemonConflict,
    'the work item is parked (an incomplete result, or a pause that landed while its claim was still materializing — see its claim_paused_ended_blocked event) — the owner\'s moves are `pf answer <id>` for another round, `pf answer <id> --replan` for a new direction or `pf cancel <id>` to abandon; there is no completed run to wrap',
  );
}

/** Go terminalOf: the work item's aihub status when terminal; rejects otherwise. */
async function terminalOf(ctx: JobsCtx, wi: string): Promise<string> {
  const item = await ctx.cell.hub.getWorkItem(wi);
  if (terminalStatus(item.status)) return item.status;
  throw new Error('work item is ' + item.status + ' elsewhere');
}

/** Go noJobClose: a close that finds no local job — parked blocked, already terminal at the hub, or none here (404). */
async function noJobClose(ctx: JobsCtx, wi: string): Promise<EngineResponse> {
  const parked = await parkedWIClose(ctx, wi);
  if (parked !== null) return parked;
  try {
    const st = await terminalOf(ctx, wi);
    return answerTyped(200, CloseResponse, { work_item_id: wi, outcome: 'already_terminal', status: st });
  } catch {
    return answerError(ERROR_CODES.ErrDaemonNotFound, 'no local job for ' + wi + ' on this daemon');
  }
}

/** The outcomes of a close or a resume of a session claim. */
export const OutcomeSessionClosed = 'session_closed';
export const OutcomeSessionPaused = 'session_paused';
export const OutcomeSessionAttached = 'session_attached';

/**
 * sessionClose: a close of a session claim — wrap is wrapping then done, pause keeps the session; a fail is refused,
 * as failed is the engine's verdict on a run and a session runs none.
 */
async function sessionClose(sessions: SessionClaims, wi: string, reason: string): Promise<EngineResponse> {
  if (reason === FinishFailed) {
    return answerError(
      ERROR_CODES.ErrDaemonConflict,
      `${wi} is a session claim: no run failed, so there is no failed verdict to give — pf wrap ${wi} closes it done, or pf pause ${wi} then pf cancel ${wi} abandons it`,
    );
  }
  if (reason === reasonPaused) {
    const c = await sessions.pause(wi);
    return answerTyped(200, CloseResponse, { work_item_id: wi, slug: c.slug, outcome: OutcomeSessionPaused, status: wistatus.StatusPaused, reason });
  }
  const c = await sessions.wrap(wi);
  return answerTyped(200, CloseResponse, { work_item_id: wi, slug: c.slug, outcome: OutcomeSessionClosed, status: wistatus.StatusDone, reason });
}

/** Go closeJob: one CLI-side close through the runtime's stop. */
async function closeJob(ctx: JobsCtx, signal: AbortSignal, spelled: string, reason: string): Promise<EngineResponse> {
  const { rt } = ctx.cell;
  const wi = await canonWI(ctx.cell, spelled); // a slug spelling closes the canonical job (F2)
  const ji = rt.info(wi);
  if (ji === null && !rt.busy(wi) && ctx.cell.sessions?.holds(wi)) return sessionClose(ctx.cell.sessions, wi, reason);
  if (ji === null && !rt.busy(wi)) return noJobClose(ctx, wi);
  // a repeat pause of a RETAINED paused job is the graceful idempotency answer; one whose pause has not settled
  // (its SessionEnd(paused) never landed) goes through the runtime's stop first, which settles it (S3)
  const repeatPause = reason === reasonPaused && ji !== null && ji.state === StatePaused;
  const alreadyPaused = (): EngineResponse =>
    answerTyped(200, CloseResponse, { work_item_id: wi, slug: ji!.slug, outcome: 'already_paused', status: StatePaused });
  if (repeatPause && ji.pauseSettled) return alreadyPaused();
  if (reason === reasonPaused && ji !== null && ji.state !== StatePaused && (await inWrapStep(ji.capsuleDir))) {
    return answerError(
      ERROR_CODES.ErrDaemonConflict,
      `${ji.slug || wi} is wrapping up (its wrap step runs): a wrap step is never paused half-way — let it finish, or close the work item now with \`pf wrap ${ji.slug || wi}\``,
    );
  }
  // the agent's death in this close is expected: the monitor's suppression is armed before the teardown starts
  ctx.cell.obs?.markClosing(wi);
  try {
    await rt.stop(signal, wi, reason);
  } catch (err) {
    const { graceful, ae } = mapCloseErr(err);
    // the operation it queued behind left no job here
    if (graceful && ji === null) return noJobClose(ctx, wi);
    if (graceful) return answerTyped(200, CloseResponse, { work_item_id: wi, slug: ji!.slug, outcome: 'already_terminal' });
    return answerErrorOf(ae);
  }
  if (repeatPause) return alreadyPaused();
  return answerTyped(200, CloseResponse, { work_item_id: wi, slug: ji?.slug ?? '', outcome: 'sealed', reason });
}

/** Whether the capsule's current step is its lane's wrap step (the hub takes no pause while it wraps up). */
async function inWrapStep(capsuleDir: string): Promise<boolean> {
  let current = '';
  try {
    current = (decode(capsule.Execution, await readFile(join(capsuleDir, capsule.ExecutionJSON), 'utf8')) ?? {}).current_step ?? '';
  } catch {
    return false;
  }
  return current !== '' && ((await capsuleLaneGraph(capsuleDir))?.isWrap(current) ?? false);
}

/** POST /jobs/{wi}/pause: the operator pause close. */
export function pauseRoute(deps: JobsDeps): RouteHandler {
  return async (req) => closeJob(ctxOf(deps, req), req.signal, req.params['wi']!, reasonPaused);
}

/** POST /jobs/{wi}/wrap {"reason": "" | "wrap"}: the wrap close (a failed close is the engine's own, never asked for). */
export function wrapRoute(deps: JobsDeps): RouteHandler {
  return async (req) => {
    const ctx = ctxOf(deps, req);
    const body = decodeBody(WrapBody, req.body);
    let reason = FinishWrapped;
    switch (body.reason ?? '') {
      case '':
      case 'wrap':
        break;
      default:
        return answerError(ERROR_CODES.ErrDaemonBadInput, 'unknown wrap reason: ' + body.reason);
    }
    return closeJob(ctx, req.signal, req.params['wi']!, reason);
  };
}

