// intent.ts — Go: internal/polyforge/driver/intent.go (polyforge#286 dev.29 D2a). The owner's move a hand-off
// citing the owner carries (`pf step handoff --status cancel|waive|rewind --per-owner <at>`): the daemon checks
// only that the cited message is an owner message of the step's round and applies the move verbatim:
//
//   - cancel: the durable cancel intent and the blocked park in one write, the capsule kept;
//   - retry (a rewind naming the step itself): this attempt archived (intent_retry), the same step dispatched
//     again in a new conversation, same round, no rewind, no charge;
//   - rewind (to an agent step before this one): the owner's send-back path (ownerrewind.ts);
//   - waive (a `waivable: true` gate's FAIL): no rewind, no charge, the next step (waive.ts).

import * as capsule from '../../../../execution/src/capsule/index.ts';
import * as gostd from '@polyforge/pf-core/gostd';
import type { DriverCore } from './core.ts';
import { stamp } from './driver.ts';
import { applyOwnerRewindLocked } from './ownerrewind.ts';
import type { StepResult } from './result.ts';
import { clipRunes, nextAttemptSeq, StatusBlocked, type AppliedInfo } from './transition.ts';
import { applyWaiveLocked } from './waive.ts';

// The intent kinds (intent.go:33).
export const IntentCancel = 'cancel';
export const IntentWaive = 'waive';
export const IntentRetry = 'retry';
export const IntentRewind = 'rewind';

/** the attempt cause of a dispatch that handed off a rewind to itself on the owner's word */
export const CauseIntentRetry = 'intent_retry';

/**
 * Go: applyIntentLocked — lands a cancel or rewind hand-off citing the owner (cancel, retry, rewind) on the
 * current step in the result write; msg is the owner message the intent rests on (checked before the write).
 */
export function applyIntentLocked(
  d: DriverCore,
  stepID: string,
  st: capsule.Step,
  res: StepResult,
  msg: capsule.AskLine | null,
  info: AppliedInfo,
): void {
  const inn = res.intent;
  if (inn === null || msg === null) {
    throw new Error('driver: an intent write carries the intent and the owner message it rests on');
  }
  const at = stamp(d);
  const by = (msg.by ?? '') === '' ? 'owner' : msg.by!;
  info.extra.push({
    kind: 'intent',
    body: { spawn_n: d.spawnN, step: stepID, kind: inn.kind, reply_at: inn.replyAt, to: inn.to, reason: clipRunes(inn.reason, 2000), by },
  });
  switch (inn.kind) {
    case IntentCancel:
      st.dispatch = 0;
      d.exec.cancel_requested = {
        question_id: inn.replyAt,
        answer: (msg.text ?? '') + "\n\n(the agent's reading: " + inn.reason + ')',
        answered_by: by,
        at,
      };
      d.exec.workflow_status = StatusBlocked;
      d.exec.blocked_reason =
        'cancel requested: step ' + stepID + ' handed off cancel on the owner\'s message ' + inn.replyAt + "; the work item ends in the hub's canceled status";
      info.extra.push({ kind: 'blocked', body: { spawn_n: d.spawnN, step: stepID, reason: d.exec.blocked_reason, report: false } });
      return;
    case IntentRetry:
      st.dispatch = 0;
      st.attempts = [
        ...(st.attempts ?? []),
        {
          cause: CauseIntentRetry,
          attempt_seq: nextAttemptSeq(st),
          started_at: st.step_started_at ?? '',
          archived_at: at,
          detail: "re-run on the owner's message " + inn.replyAt + ': ' + clipRunes(inn.reason, 600),
        },
      ];
      st.supervision ??= {};
      st.supervision.next_dispatch = capsule.NextDispatchFresh;
      return;
    case IntentRewind: {
      const reason =
        "The owner's message (" + inn.replyAt + ', ' + by + '):\n\n' + (msg.text ?? '') + '\n\nStep ' + stepID +
        "'s reading, on which it sent the work item back:\n\n" + inn.reason;
      st.dispatch = 0;
      applyOwnerRewindLocked(d, { kind: 'step_result', ownerRewind: { to: inn.to, reason, by } }, info);
      return;
    }
  }
  throw new Error(`driver: intent kind ${gostd.goQuote(inn.kind)} is not one a cancel or rewind hand-off carries`);
}

/**
 * Go: applyGateFailIntentLocked — lands the waive a gate's hand-off carries instead of the gate's plain FAIL
 * policy. Answers false when the hand-off carries no intent (the plain policy applies); throws when the waive is
 * malformed.
 */
export function applyGateFailIntentLocked(
  d: DriverCore,
  gate: string,
  st: capsule.Step,
  out: Record<string, unknown>,
  res: StepResult,
  msg: capsule.AskLine | null,
  info: AppliedInfo,
): boolean {
  const inn = res.intent;
  if (inn === null) return false;
  if (msg === null) throw new Error('driver: a waive write carries the owner message it rests on');
  if (inn.kind !== IntentWaive) {
    throw new Error(`driver: intent kind ${gostd.goQuote(inn.kind)} is not one a gate's fail carries`);
  }
  const by = (msg.by ?? '') === '' ? 'owner' : msg.by!;
  info.extra.push({
    kind: 'intent',
    body: { spawn_n: d.spawnN, step: gate, kind: inn.kind, reply_at: inn.replyAt, reason: clipRunes(inn.reason, 2000), by },
  });
  applyWaiveLocked(d, gate, st, out, inn.replyAt, by, info);
  return true;
}
