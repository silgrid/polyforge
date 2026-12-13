// answer.ts — POST /jobs/{wi}/answer (polyforge#286 dev.29 E2). Go: internal/polyforge/daemon/answer.go: the
// owner's words to a work item's live step (the owner-message relay, RuntimeFacade.driverAnswerHandle →
// DriverAnswerFace.ownerMessage) and, for a parked one (blocked, or paused and retained), the park's
// classification (no `wake`) or its wake (`wake: <park>`: the line recorded, then the claim or the in-place resume).
//
// Reach: the user face only — a step token is refused by the guard with #122's wording ("a step agent must never
// answer a question"), a task token with the task wording (DAEMON-403), before this handler.

import { join } from 'node:path';
import type { EngineResponse } from '../../../../apps/pf/src/kernel/index.ts';
import { GoRawJSON } from '../../../kernel/src/index.ts';
import { ERROR_CODES, encodeDocument, formatTime, OrderedObject, parseOrdered, type protocol, trimSpace, type api } from '@polyforge/contract/host';
import { ExecutionJSON, WorkflowStatusBlocked, WorkflowStatusRunning, appendAsk } from '../../../execution/src/capsule/index.ts';
import type * as capsule from '../../../execution/src/capsule/index.ts';
import { diagnosticString, PfError, errorText } from '@polyforge/kernel';
import { EvOwnerMessage, OwnerMessageError, WakeCannotStart, WakePaused, type Wake } from '@polyforge/pf-engine/driver/interact';
import { ErrClaimClosed, StartJoined } from '@polyforge/pf-engine/runtime/core';
import { ResumeAttached } from '@polyforge/pf-engine/runtime/recover';
import { StatePaused, StateSealing } from '@polyforge/pf-engine/runtime/state';
import type { runtime } from '@polyforge/pf-engine/seams';
import { shuttingDownText } from '../../../execution/src/resources/index.ts';
import { answerError, answerErrorOf, answerJSON, type RouteHandler } from '@polyforge/contract/host';
import { StatusParked, StatusPaused, isError, resolveWI, tapRuntimeEvent } from '../../../pf-station/src/jobs/daemon.ts';
import { ctxOf, type JobsCtx, type JobsDeps } from '../../../pf-station/src/jobs/deps.ts';
import { type ReqOrigin, originOf } from '../../../pf-station/src/jobs/identity.ts';
import { loadExecution, readExecutionFile } from '../../../pf-station/src/jobs/watchsnap.ts';

/** The parks a message wakes (protocol.OwnerMessageAck.park, the request's `wake`). */
export const ParkParked = 'parked';
export const ParkPaused = 'paused';

/** The typed refusals of a wake (the error's extra `reason`). */
export const WakeRefusedCannotStart = 'WAKE_CANNOT_START';
export const WakeRefusedContract = 'WAKE_CANNOT_START_CONTRACT';
export const WakeRefusedParkChanged = 'WAKE_PARK_CHANGED';
/**
 * No scene here to wake in place: the caller continues the work item by a claim (the parked door and this Cell's
 * claim, or a paused one's clean_pause cleared) and then sends the message to the running step.
 */
export const WakeRefusedByClaim = 'WAKE_BY_CLAIM';

/** Go dispositionWake: the ack's disposition of a message that woke a park. */
export const dispositionWake = 'wake';

/** Go answerPayload: the answer route's body. */
interface AnswerPayload {
  answer_text?: string;
  answered_by?: string;
  /** the park the caller opened the door of; "" asks for the classification or relays to a live step */
  wake?: string;
  origin?: ReqOrigin | null;
}

function badAnswer(detail: string): never {
  throw new PfError(ERROR_CODES.ErrDaemonBadInput, `decode: ${detail}`);
}

function wrongKind(value: unknown, target: string): never {
  const kind = Array.isArray(value) ? 'array' : typeof value === 'boolean' ? 'bool' : typeof value === 'bigint' ? 'number' : typeof value;
  return badAnswer(`json: cannot unmarshal ${kind} into Go ${target}`);
}

// Diagnose the first defect in wire order, even when a later duplicate is valid.
function readAnswer(body: Uint8Array): AnswerPayload {
  const text = Buffer.from(body).toString('utf8');
  if (!trimSpace(text)) badAnswer('EOF');
  let doc: unknown;
  try { doc = parseOrdered(text); }
  catch (err) { return badAnswer(errorText(err)); }
  const answer: AnswerPayload = {};
  if (doc === null) return answer;
  if (!(doc instanceof OrderedObject)) wrongKind(doc, 'value of type daemon.answerPayload');
  for (const [key, value] of doc.entries) {
    const field = key.toLowerCase();
    if (field === 'origin') {
      if (value === null) { answer.origin = null; continue; }
      if (!(value instanceof OrderedObject)) wrongKind(value, 'struct field answerPayload.origin of type cli.SubmitOrigin');
      const origin = answer.origin ??= {};
      for (const [k, v] of value.entries) {
        if (k.toLowerCase() !== 'owner') badAnswer(`json: unknown field ${diagnosticString(k)}`);
        if (v === null) continue;
        if (typeof v !== 'string') wrongKind(v, 'struct field SubmitOrigin.origin.owner of type string');
        origin.owner = v;
      }
      continue;
    }
    if (field !== 'answer_text' && field !== 'answered_by' && field !== 'wake') badAnswer(`json: unknown field ${diagnosticString(key)}`);
    if (value === null) continue;
    if (typeof value !== 'string') wrongKind(value, `struct field answerPayload.${field} of type string`);
    answer[field] = value;
  }
  return answer;
}

/** Go pausedWithoutSession: the refusal of a message to a work item paused at aihub that this Cell holds no session of. */
export function pausedWithoutSession(wi: string): string {
  return `${wi} is paused, and this daemon holds no paused session of it (a daemon restart dropped it, or another machine paused it), so a message cannot wake it in place: nothing was recorded`;
}

/** Go writeTypedRefusal: an error whose extra carries the typed reason (the CORE-409 NOT_BLOCKED convention). */
export function typedRefusal(code: string, reason: string, detail: string): PfError {
  return new PfError(code, detail, new GoRawJSON(encodeDocument({ reason })));
}

function ack(status: number, a: protocol.OwnerMessageAck): EngineResponse {
  return answerJSON(status, encodeDocument(new OrderedObject([
    ['status', a.status ?? ''], ['at', a.at ?? ''], ['kind', a.kind ?? ''], ['step', a.step ?? ''],
    ['spawn_n', a.spawn_n ?? 0], ['delivered', a.delivered ?? false], ['disposition', a.disposition || undefined],
    ['note', a.note || undefined], ['park', a.park || undefined], ['wake', a.wake || undefined],
  ])));
}

/** POST /jobs/{wi}/answer. */
export function answerRoute(deps: JobsDeps): RouteHandler {
  return async (req) => {
    const ctx = ctxOf(deps, req);
    const { cell, engine } = ctx;
    // canonicalize once (slug → id via the runtime aliases, else aihub): the handle lookup and the liveness check
    // address the same job (polyforge#249)
    let [wi, item] = await resolveWI(cell, req.params['wi']!);
    if (wi === '') wi = req.params['wi']!;
    const p = readAnswer(req.body);
    const text = p.answer_text ?? '';
    const by = p.answered_by ?? '';
    // the message continues a run: a disabled Cell refuses it
    const disabled = cell.execDisabledRefusal();
    if (disabled !== null) return answerErrorOf(disabled);
    let ji = cell.rt.info(wi);
    if (ji !== null && ji.state === StateSealing) {
      // a close is under way (aihub may already show the park): the answer is read once its turn has settled
      try {
        await cell.rt.settled(req.signal, wi);
      } catch {
        // the caller gave up while it waited: the record is read as it stands
      }
      ji = cell.rt.info(wi);
    }
    const wake = p.wake ?? '';
    // a wake of a parked work item that a live run holds: another claim of this station took the door the caller
    // opened, and the words go to that run like any others
    if ((wake === '' || wake === ParkParked) && ji?.state !== StatePaused) {
      const h = cell.rt.driverAnswerHandle(wi);
      if (h !== null) {
        // the owner-message relay (workflow contract v2 §5.2): the words go to the current step's agent
        const relayed = await relay(engine, h, req.signal, text, by, wake === '' ? {} : { park: wake });
        if (relayed !== null) return relayed;
        // the driver parked the workflow and the close is under way: the park's wake below answers it
      }
    }
    return answerParked(ctx, req.signal, wi, item, ji, p, text, by);
  };
}

/** The owner-message relay through a live driver: its answer (an ack with woke added), or null when the driver parked. */
async function relay(
  engine: JobsCtx['engine'],
  h: runtime.DriverAnswerFace,
  signal: AbortSignal,
  text: string,
  by: string,
  woke: Partial<protocol.OwnerMessageAck> = {},
): Promise<EngineResponse | null> {
  try {
    return ack(200, { ...(await h.ownerMessage(signal, text, by)), ...woke });
  } catch (err) {
    if (engine.isInvalidOwnerMessage(err)) return answerError(ERROR_CODES.ErrDaemonBadInput, errorText(err));
    if (engine.isParked(err)) return null;
    const got = err instanceof OwnerMessageError ? err.ack : null;
    // nothing recorded: no step agent to talk to
    if (got === null || (got.at ?? '') === '') return answerError(ERROR_CODES.ErrDaemonConflict, errorText(err));
    // recorded, not delivered to the live process: the next dispatch carries it
    return ack(200, { ...got, disposition: 'resume', note: errorText(err), ...woke });
  }
}

/** Go refuseCannotStart: a message to a park whose agent cannot start. */
function refuseCannotStart(ctx: JobsCtx, wi: string, wk: Wake): EngineResponse {
  const reason = ctx.engine.contractBlocked(wk.why) ? WakeRefusedContract : WakeRefusedCannotStart;
  return answerErrorOf(typedRefusal(ERROR_CODES.ErrDaemonConflict, reason, ctx.engine.cannotStartRefusal(wi, wk)));
}

/** Go answerParked: the answer to a work item without a live driver that takes it — the classification or the wake. */
async function answerParked(
  ctx: JobsCtx,
  signal: AbortSignal,
  wi: string,
  item: api.WorkItem | null,
  ji: runtime.JobInfo | null,
  p: AnswerPayload,
  text: string,
  by: string,
): Promise<EngineResponse> {
  const { cell, engine } = ctx;
  try {
    engine.validateOwnerMessage(text);
  } catch (err) {
    return answerError(ERROR_CODES.ErrDaemonBadInput, errorText(err));
  }
  let park: string;
  let dir: string;
  let wk: Wake;
  if (ji !== null && ji.state === StatePaused) {
    park = ParkPaused;
    dir = ji.capsuleDir;
    const ex = await readExecutionFile(join(dir, ExecutionJSON));
    if (ex === null) {
      return answerErrorOf(typedRefusal(ERROR_CODES.ErrDaemonConflict, WakeRefusedByClaim, `${wi} is paused before its workflow started: there is no step to talk to yet`));
    }
    wk = { kind: WakePaused, step: ex.current_step ?? '', spawn: await engine.parkedDispatch(dir, ex), why: '' };
  } else if (ji !== null) {
    return answerError(
      ERROR_CODES.ErrDaemonConflict,
      'no live driver for work item ' + wi + ': the workflow is between derivations, or its park is still closing — retry in a moment',
    );
  } else {
    if (item === null) {
      try {
        item = await cell.hub.getWorkItem(wi);
      } catch {
        item = null;
      }
    }
    // paused at aihub, and this Cell holds no paused session of it: there is no scene to wake in place
    if (item !== null && item.status === StatusPaused) return answerErrorOf(typedRefusal(ERROR_CODES.ErrDaemonConflict, WakeRefusedByClaim, pausedWithoutSession(wi)));
    const [ex, exDir] = await loadExecution(cell, wi, item, engine.pathName);
    if (ex === null || exDir === '') {
      if (item !== null && item.status === StatusParked) {
        return answerErrorOf(typedRefusal(ERROR_CODES.ErrDaemonConflict, WakeRefusedByClaim,
          `${wi} was parked before its workflow ran here (this daemon holds no execution record of it): nothing was recorded`));
      }
      return answerError(ERROR_CODES.ErrDaemonNotFound, 'work item is not running on this daemon');
    }
    const status = ex.workflow_status ?? '';
    if (status !== WorkflowStatusBlocked) {
      if (status !== WorkflowStatusRunning) {
        return answerError(ERROR_CODES.ErrDaemonConflict, `driver: the workflow is ${status}; no step agent to talk to`);
      }
      if (item !== null && item.status === StatusParked) {
        return answerErrorOf(typedRefusal(ERROR_CODES.ErrDaemonConflict, WakeRefusedByClaim,
          `${wi} was parked at aihub while its workflow had not parked (a claim or recovery that never started its driver): nothing was recorded`));
      }
      return answerError(
        ERROR_CODES.ErrDaemonConflict,
        'no live driver for work item ' + wi + ': the workflow is between derivations — retry after the daemon re-derives it',
      );
    }
    park = ParkParked;
    dir = exDir;
    wk = await engine.wakeOf(dir, ex);
  }
  if (wk.kind === WakeCannotStart) return refuseCannotStart(ctx, wi, wk);
  // the wake ends in a claim: a machine that admits none refuses it before the caller opens the door
  if (cell.shuttingDown()) return answerError(ERROR_CODES.ErrDaemonGone, shuttingDownText);
  const paused = cell.hostPauseRefusal?.();
  if (paused) return answerErrorOf(paused);
  const wake = p.wake ?? '';
  if (wake === '') {
    return ack(200, { status: 'parked', at: '', kind: '', step: wk.step, spawn_n: wk.spawn, delivered: false, park, wake: wk.kind });
  }
  if (wake !== park) {
    return answerErrorOf(
      typedRefusal(ERROR_CODES.ErrDaemonConflict, WakeRefusedParkChanged, `${wi} is ${park} now, not ${wake}: nothing was recorded — run pf answer again`),
    );
  }
  // the record first, then the wake: a paused work item's line lands in its retained scene before the in-place
  // resume; a blocked one's rides the claim and lands in the claimed scene before the engine starts
  const at = formatTime(ctx.now());
  const line = engine.ownerMessageLine(wk.step, wk.spawn, text, by, at);
  const done = cell.beginAdmit();
  try {
    if ((await wakePark(ctx, wi, park, dir, line, originOf(p.origin))) === StartJoined) return relayJoined(ctx, signal, wi, park, text, by);
  } finally { done(); }
  const body = engine.ownerMessageEvent(line);
  body['park'] = park;
  body['wake'] = wk.kind;
  await tapRuntimeEvent(cell, wi, EvOwnerMessage, body);
  const out: protocol.OwnerMessageAck = {
    status: 'accepted',
    at: line.at ?? '',
    kind: line.kind ?? '',
    step: line.step ?? '',
    spawn_n: Number(line.spawn ?? 0),
    delivered: false,
    disposition: dispositionWake,
    park,
    wake: wk.kind,
  };
  return ack(200, out);
}

/**
 * The wake of a park whose open door another claim of this station took first (a pull): the words go to that run
 * as to any live step, and the answer names the park.
 */
async function relayJoined(ctx: JobsCtx, signal: AbortSignal, wi: string, park: string, text: string, by: string): Promise<EngineResponse> {
  const h = ctx.cell.rt.driverAnswerHandle(wi);
  const relayed = h === null ? null : await relay(ctx.engine, h, signal, text, by, { park });
  if (relayed !== null) return relayed;
  return answerError(
    ERROR_CODES.ErrDaemonConflict,
    `another claim on this daemon continued ${wi} through its open door, and that run stopped before the message reached it: nothing was recorded — \`pf answer ${wi}\` again`,
  );
}

/**
 * Go wake: records the owner's line and continues the parked work item once its door is open — a paused one's line
 * lands in its retained scene, then the session resumes in place; a blocked one is claimed with the line, unless
 * another claim of this station took the open door first (StartJoined: nothing recorded, the caller relays). The
 * Cell's run signal, never the request's. A rejection means the message is not recorded — except a paused session
 * that did not resume, whose line stays in the scene for the next resume (the error says so).
 */
async function wakePark(ctx: JobsCtx, wi: string, park: string, dir: string, line: capsule.AskLine, origin: protocol.Origin): Promise<runtime.StartOutcome | null> {
  const { rt } = ctx.cell;
  if (park === ParkPaused) {
    try {
      await appendAsk(dir, line);
    } catch (err) {
      throw new PfError(ERROR_CODES.ErrDaemonInternal, 'the owner message was not recorded (nothing woken): ' + errorText(err));
    }
    let outcome: string;
    try {
      outcome = await rt.resumePaused(ctx.cell.runSignal(), wi);
    } catch (err) {
      throw new PfError(
        ERROR_CODES.ErrDaemonConflict,
        `the message is recorded, but the paused session did not resume (${errorText(err)}): \`pf answer ${wi}\` again continues it with the message`,
      );
    }
    if (outcome !== ResumeAttached) {
      throw new PfError(
        ERROR_CODES.ErrDaemonConflict,
        `the message is recorded, but the paused session's resume answered ${outcome}: \`pf answer ${wi}\` again continues it with the message`,
      );
    }
    return null;
  }
  try {
    return await rt.start(ctx.cell.runSignal(), wi, { origin, ownerMessage: line });
  } catch (err) {
    let detail = errorText(err);
    if (isError(err, ErrClaimClosed)) detail = 'a pf wrap/pause landed while the claim was materializing: ' + detail;
    throw new PfError(
      ERROR_CODES.ErrDaemonConflict,
      `the claim that wakes ${wi} did not start (${detail}), so the message is not recorded; its door is open — \`pf answer ${wi}\` again`,
    );
  }
}
