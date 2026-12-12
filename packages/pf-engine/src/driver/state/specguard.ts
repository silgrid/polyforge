// specguard.ts — a running work item whose goal or acceptance changed goes back to draft at the next step boundary.
// The driver compares the hub's goal and acceptance with the claim's copy (runtime-state/work-item.json); a change
// releases the landing lock, rewinds the workflow to its first step and blocks it with a replan reason, so the
// runtime closes the session to draft and the next claim starts the lane over on the kept branch. The same rewind
// serves a parked work item a person sent back to draft (the claim's replanned flag).

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as capsule from '../../../../execution/src/capsule/index.ts';
import { decode } from '../../../../contract/index.ts';
import { errorText } from '@polyforge/kernel';
import { ReplanReasonPrefix, specFingerprint } from '../../../../execution/src/index.ts';
import type { DriverCore } from './core.ts';
import { applyOwnerRewindLocked, ownerRewindTargets } from './ownerrewind.ts';
import type { AppliedInfo, TransitionRequest } from './transition.ts';

export { ReplanReasonPrefix, isReplanBlock } from '../../../../execution/src/index.ts';

/**
 * Why the dispatch of stepID must not run because the work item's goal or acceptance moved since the claim ("" = it
 * may run). A read that fails lets the step run: the next boundary looks again.
 */
export async function specChangedReason(d: DriverCore, stepID: string): Promise<string> {
  const read = d.cfg.ticketSpec;
  // the wrap step runs after the work landed, the work item already wrapping up, which never goes back to draft
  if (!read || d.workflow.isWrap(stepID)) return '';
  let claimed: capsule.WorkItemDoc;
  try {
    claimed = decode(capsule.WorkItemDoc, await readFile(join(d.wi.capsuleDir, capsule.WorkItemJSON), 'utf8'));
  } catch {
    return '';
  }
  let live: { goal: string; content: string };
  try {
    live = await read();
  } catch (err) {
    process.stderr.write(`driver: ${d.wi.id}: the goal and acceptance re-check could not read the work item (the step runs): ${errorText(err)}\n`);
    return '';
  }
  if (specFingerprint(claimed.goal ?? '', claimed.content ?? '') === specFingerprint(live.goal, live.content)) return '';
  return `${ReplanReasonPrefix}the work item's goal or acceptance changed since the claim; it goes back to draft before step ${stepID}`;
}

/**
 * The replan write: the workflow rewinds to its first step (an owner-class rewind, charged to no budget; nothing to
 * rewind when the first step is current) and blocks there with the replan reason.
 */
export function applyReplanLocked(d: DriverCore, req: TransitionRequest, info: AppliedInfo): void {
  const first = d.workflow.steps[0]?.id ?? '';
  if (first === '') throw new Error('driver: a replan needs a workflow with steps');
  // the boundary's next step is where the rewind starts from: every step before it is done
  if ((req.stepID ?? '') !== '') d.exec.current_step = req.stepID;
  if ((ownerRewindTargets(d.workflow, d.exec) ?? []).includes(first)) {
    applyOwnerRewindLocked(d, { kind: req.kind, ownerRewind: { to: first, by: 'the work item (a new plan)', reason: req.reason ?? '' } }, info);
  }
  d.exec.workflow_status = capsule.WorkflowStatusBlocked;
  d.exec.blocked_reason = req.reason ?? '';
  d.exec.current_step = first;
}
