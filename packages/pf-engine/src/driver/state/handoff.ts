// handoff.ts — Go: internal/polyforge/driver/handoff.go, the part the execution.json state machine owns
// (polyforge#286 dev.29 D2a; interface.md §2): the step park's blocked reason the incomplete transition writes,
// and the rewind budget the gate FAIL's hand-off is held to. The hand-off routing itself is D2d's.

import { capsule, gostd } from '@polyforge/pf-core';
import { ReworkExhaustedPrefix, StepBlockedPrefix } from '../../stepcall/index.ts';
import { agentRewindCount } from './ownerrewind.ts';
import type { Workflow } from './workflow.ts';

/** opens the blocked reason of a step's own `blocked` hand-off */
export const stepBlockedPrefix = StepBlockedPrefix;
/** separates a step park's reason from its evidence */
export const stepBlockedEvidence = ' — evidence: ';

/**
 * Go: StepBlockedReason — the blocked reason of a step's incomplete hand-off: the prefix, its reason (a default
 * naming the step when blank) and its evidence.
 */
export function stepBlockedReason(step: string, blocker: Record<string, unknown> | null): string {
  const r = blocker?.['reason'];
  const e = blocker?.['evidence'];
  let reason = typeof r === 'string' ? r : '';
  const evidence = typeof e === 'string' ? e : '';
  if (gostd.trimSpace(reason) === '') reason = 'step ' + step + ' handed off blocked';
  return stepBlockedPrefix + reason + stepBlockedEvidence + evidence;
}

/**
 * Go: RewindBudgetSpent — why the lane's rewind budget is spent ("" when it is not): the automatic rewinds ex
 * records reached wf's max_rewinds.
 */
export function rewindBudgetSpent(wf: Workflow | null, ex: capsule.Execution | null): string {
  if (wf === null) return '';
  const n = ex !== null ? agentRewindCount(ex.rewind_stats?.rewinds) : 0;
  if (n >= wf.maxRewinds) {
    return `the lane's rewind budget is spent: ${n} of max_rewinds ${wf.maxRewinds} automatic rewinds already landed`;
  }
  return '';
}

/** opens the blocked reason of a park on a spent rework budget (the hub's park kind is read from it) */
export const reworkExhaustedPrefix = ReworkExhaustedPrefix;

/** The blocked reason of a gate FAIL that found the rework budget spent: what was spent, where the work went back. */
export function reworkExhaustedReason(gate: string, target: string, spent: string, failReason: string): string {
  const why = gostd.trimSpace(failReason) === '' ? '' : ` (FAIL: ${failReason})`;
  return `${reworkExhaustedPrefix}${spent}; ${gate}'s FAIL${why} sent the work back to ${target} — a person decides: one more round, a new plan, or cancel`;
}

/** Whether a blocked reason is a park on a spent rework budget. */
export function reworkExhausted(reason: string): boolean {
  return reason.startsWith(reworkExhaustedPrefix);
}

/** The charged rework a round must check its premises after: the second, and every one after it. */
export const PremisesFromRework = 2;

/**
 * Whether step's round must check its premises before it hands off done: the latest charged rewind sent the work
 * back to this step, and it is at least the second charged rewind to this step. A rewind to another step (a re-sync
 * after the base moved) is no rework of this step's.
 */
export function premisesDue(ex: capsule.Execution | null, step: string): boolean {
  const charged = (ex?.rewind_stats?.rewinds ?? []).filter((r) => r.class === capsule.RewindCharged);
  if (charged.length === 0 || charged[charged.length - 1]!.to_step !== step) return false;
  return charged.filter((r) => r.to_step === step).length >= PremisesFromRework;
}
