// answer.ts — POST /jobs/{wi}/answer (polyforge#286 dev.29 E2). Go: internal/polyforge/daemon/answer.go: the
// owner's words to a work item's live step (the owner-message relay, RuntimeFacade.driverAnswerHandle →
// DriverAnswerFace.ownerMessage) and, for a parked one (blocked, or paused and retained), the park's
// classification (no `wake`) or its wake (`wake: <park>`: the line recorded, then the claim or the in-place resume).
//
// Reach: the user face only — a step token is refused by the guard with #122's wording ("a step agent must never
// answer a question"), a task token with the task wording (DAEMON-403), before this handler.

import { join } from 'node:path';
import type { EngineResponse } from '@polyforge/pf-cli/kernel';
import { ERROR_CODES, GoRawJSON, go, marshal, protocol, type GoType, type api } from '@polyforge/pf-core/contract';
import { AutoAnswerBy, ExecutionJSON, WorkflowStatusBlocked, WorkflowStatusRunning, appendAsk } from '@polyforge/pf-core/capsule';
import { formatRFC3339NanoUTC } from '@polyforge/pf-core/gostd';
import type { capsule } from '@polyforge/pf-core';
import { PfError } from '@polyforge/pf-core/errors';
import { EvOwnerMessage, OwnerMessageError, WakeCannotStart, WakePaused, type Wake } from '@polyforge/pf-engine/driver/interact';
import { ErrClaimClosed } from '@polyforge/pf-engine/runtime/core';
import { ResumeAttached } from '@polyforge/pf-engine/runtime/recover';
import { StatePaused } from '@polyforge/pf-engine/runtime/state';
import type { runtime } from '@polyforge/pf-engine/seams';
import { answerError, answerErrorOf, answerJSON, type RouteHandler } from '../routes/index.ts';
import { decodeStrict } from './body.ts';
import { StatusBlocked, StatusPaused, errText, isError, resolveWI, tapRuntimeEvent } from './daemon.ts';
import { ctxOf, shuttingDownText, type JobsCtx, type JobsDeps } from './deps.ts';
import { ReqOrigin, originOf } from './identity.ts';
import { loadExecution, readExecutionFile } from './watchsnap.ts';

/** The parks a message wakes (protocol.OwnerMessageAck.park, the request's `wake`). */
export const ParkBlocked = 'blocked';
export const ParkPaused = 'paused';

/** The typed refusals of a wake (the error's extra `reason`). */
export const WakeRefusedCannotStart = 'WAKE_CANNOT_START';
export const WakeRefusedContract = 'WAKE_CANNOT_START_CONTRACT';
export const WakeRefusedParkChanged = 'WAKE_PARK_CHANGED';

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
const AnswerPayload: GoType<AnswerPayload> = go.struct('daemon.answerPayload', () => [
  go.field('answer_text', go.string),
  go.field('answered_by', go.string),
  go.field('wake', go.string, 'omitempty'),
  go.field('origin', go.ptr(ReqOrigin), 'omitempty'),
]);

/** Go pausedWithoutSession: the refusal of a message to a work item paused at aihub that this Cell holds no session of. */
export function pausedWithoutSession(wi: string): string {
  return `${wi} is paused, and this daemon holds no paused session of it (a daemon restart dropped it, or another machine paused it), so a message cannot wake it in place: nothing was recorded — \`pf resume ${wi}\` continues it, then send the message`;
}

/** Go writeTypedRefusal: an error whose extra carries the typed reason (the CORE-409 NOT_BLOCKED convention). */
export function typedRefusal(code: string, reason: string, detail: string): PfError {
  return new PfError(code, detail, new GoRawJSON(marshal(go.map(go.string), { reason })));
}

function ack(status: number, a: protocol.OwnerMessageAck): EngineResponse {
  return answerJSON(status, marshal(protocol.OwnerMessageAck, a));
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
    const p = decodeStrict(AnswerPayload, req.body);
    const text = p.answer_text ?? '';
    let by = p.answered_by ?? '';
    if (by === '') by = req.headers['x-pf-user'] ?? '';
    // the automatic reply's reserved author (polyforge#239): a normal `pf answer` may not claim it
    if (by === AutoAnswerBy) {
      return answerError(
        ERROR_CODES.ErrDaemonBadInput,
        'answered_by ' + AutoAnswerBy + " is reserved for the daemon's automatic reply; pf answer may not impersonate it",
      );
    }
    // the message continues a run: a disabled Cell refuses it
    const disabled = cell.execDisabledRefusal();
    if (disabled !== null) return answerErrorOf(disabled);
    const ji = cell.rt.info(wi);
    const live = ji !== null;
    if ((p.wake ?? '') === '' && !(live && ji.state === StatePaused)) {
      const h = cell.rt.driverAnswerHandle(wi);
      if (h !== null) {
        // the owner-message relay (workflow contract v2 §5.2): the words go to the current step's agent
        try {
          return ack(200, await h.ownerMessage(req.signal, text, by));
        } catch (err) {
          if (engine.isInvalidOwnerMessage(err)) return answerError(ERROR_CODES.ErrDaemonBadInput, errText(err));
          if (!engine.isParked(err)) {
            const got = err instanceof OwnerMessageError ? err.ack : null;
            // nothing recorded: no step agent to talk to
            if (got === null || (got.at ?? '') === '') return answerError(ERROR_CODES.ErrDaemonConflict, errText(err));
            // recorded, not delivered to the live process: the next dispatch carries it
            return ack(200, { ...got, disposition: 'resume', note: errText(err) });
          }
          // the driver parked the workflow and the close is under way: the park's wake below answers it
        }
      }
    }
    return answerParked(ctx, wi, item, ji, p, text, by);
  };
}

/** Go refuseCannotStart: a message to a park whose agent cannot start. */
function refuseCannotStart(ctx: JobsCtx, wi: string, wk: Wake): EngineResponse {
  const reason = ctx.engine.contractBlocked(wk.why) ? WakeRefusedContract : WakeRefusedCannotStart;
  return answerErrorOf(typedRefusal(ERROR_CODES.ErrDaemonConflict, reason, ctx.engine.cannotStartRefusal(wi, wk)));
}

/** Go answerParked: the answer to a work item without a live driver that takes it — the classification or the wake. */
async function answerParked(
  ctx: JobsCtx,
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
    return answerError(ERROR_CODES.ErrDaemonBadInput, errText(err));
  }
  let park: string;
  let dir: string;
  let wk: Wake;
  if (ji !== null && ji.state === StatePaused) {
    park = ParkPaused;
    dir = ji.capsuleDir;
    const ex = await readExecutionFile(join(dir, ExecutionJSON));
    if (ex === null) {
      return answerError(ERROR_CODES.ErrDaemonConflict, `${wi} is paused before its workflow started: there is no step to talk to — \`pf resume ${wi}\` continues it`);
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
    if (item !== null && item.status === StatusPaused) return answerError(ERROR_CODES.ErrDaemonConflict, pausedWithoutSession(wi));
    const [ex, exDir] = await loadExecution(cell, wi, item, engine.pathName);
    if (ex === null || exDir === '') {
      if (item !== null && item.status === StatusBlocked) {
        return refuseCannotStart(ctx, wi, {
          kind: WakeCannotStart,
          step: '',
          spawn: 0,
          why: 'it was parked blocked before its workflow ran here (this daemon holds no execution record of it)',
        });
      }
      return answerError(ERROR_CODES.ErrDaemonNotFound, 'work item is not running on this daemon');
    }
    const status = ex.workflow_status ?? '';
    if (status !== WorkflowStatusBlocked) {
      if (status !== WorkflowStatusRunning) {
        return answerError(ERROR_CODES.ErrDaemonConflict, `driver: the workflow is ${status}; no step agent to talk to`);
      }
      if (item !== null && item.status === StatusBlocked) {
        return refuseCannotStart(ctx, wi, {
          kind: WakeCannotStart,
          step: '',
          spawn: 0,
          why: 'it was parked blocked at aihub while its workflow had not parked (a claim or recovery that never started its driver)',
        });
      }
      return answerError(
        ERROR_CODES.ErrDaemonConflict,
        'no live driver for work item ' + wi + ': the workflow is between derivations — retry after the daemon re-derives it',
      );
    }
    park = ParkBlocked;
    dir = exDir;
    wk = await engine.wakeOf(dir, ex);
  }
  if (wk.kind === WakeCannotStart) return refuseCannotStart(ctx, wi, wk);
  // the wake ends in a claim: a machine that admits none refuses it before the caller opens the door
  if (cell.shuttingDown()) return answerError(ERROR_CODES.ErrDaemonGone, shuttingDownText);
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
  const at = formatRFC3339NanoUTC(BigInt(ctx.now().getTime()) * 1_000_000n);
  let line: capsule.AskLine;
  try {
    line = await engine.ownerMessageLine(dir, wk.step, wk.spawn, text, by, at);
  } catch (err) {
    return answerError(ERROR_CODES.ErrDaemonInternal, errText(err));
  }
  try {
    await wakePark(ctx, wi, park, dir, line, originOf(p.origin));
  } catch (err) {
    return answerErrorOf(err);
  }
  const body = engine.ownerMessageEvent(line);
  body['park'] = park;
  body['wake'] = wk.kind;
  await tapRuntimeEvent(cell, wi, EvOwnerMessage, body);
  const out: protocol.OwnerMessageAck = {
    status: 'accepted',
    at: line.at ?? '',
    kind: line.kind ?? '',
    ask_at: line.ask_at ?? '',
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
 * Go wake: records the owner's line and continues the parked work item once its door is open — a paused one's line
 * lands in its retained scene, then the session resumes in place; a blocked one is claimed with the line. The Cell's
 * run signal, never the request's. A rejection means the message is not recorded — except a paused session that
 * did not resume, whose line stays in the scene for the next resume (the error says so).
 */
async function wakePark(ctx: JobsCtx, wi: string, park: string, dir: string, line: capsule.AskLine, origin: protocol.Origin): Promise<void> {
  const { rt } = ctx.cell;
  if (park === ParkPaused) {
    try {
      await appendAsk(dir, line);
    } catch (err) {
      throw new PfError(ERROR_CODES.ErrDaemonInternal, 'the owner message was not recorded (nothing woken): ' + errText(err));
    }
    let outcome: string;
    try {
      outcome = await rt.resumePaused(ctx.cell.runSignal(), wi);
    } catch (err) {
      throw new PfError(
        ERROR_CODES.ErrDaemonConflict,
        `the message is recorded, but the paused session did not resume (${errText(err)}): \`pf resume ${wi}\` continues it with the message`,
      );
    }
    if (outcome !== ResumeAttached) {
      throw new PfError(
        ERROR_CODES.ErrDaemonConflict,
        `the message is recorded, but the paused session's resume answered ${outcome}: \`pf resume ${wi}\` continues it with the message`,
      );
    }
    return;
  }
  try {
    await rt.start(ctx.cell.runSignal(), wi, { origin, ownerMessage: line });
  } catch (err) {
    let detail = errText(err);
    if (isError(err, ErrClaimClosed)) detail = 'a pf wrap/pause landed while the claim was materializing: ' + detail;
    throw new PfError(
      ERROR_CODES.ErrDaemonConflict,
      `the claim that wakes ${wi} did not start (${detail}), so the message is not recorded; its door is open — \`pf answer\` again, or \`pf resume ${wi}\``,
    );
  }
}
