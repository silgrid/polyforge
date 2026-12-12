// ownerrewind.ts — Go: internal/polyforge/driver/ownerrewind.go (polyforge#286 dev.29 D2a). The rewind the
// owner's word orders: a step hands off `rewind --to <step> --per-owner <at>` citing the owner's message, and the
// work item goes back to that earlier step through the hand-off's result write: the steps from the target through
// the current one are archived and reset and the rewind ledger records it with who, when, from, to and why. Its
// class is the owner class: it never counts toward max_rewinds.

import * as capsule from '../../../../execution/src/capsule/index.ts';
import * as gostd from '@polyforge/pf-core/gostd';
import type { DriverCore } from './core.ts';
import { stamp } from './driver.ts';
import {
  applyRewindRangeLocked,
  CauseGateFailRewind,
  clipRunes,
  countTowardTotal,
  isTerminalStatus,
  StatusRunning,
  type AppliedInfo,
  type TransitionRequest,
} from './transition.ts';
import type { Workflow } from './workflow.ts';

/** the owner's rewind's event: who, when, from, to, the reason and the archived steps */
export const EvOwnerRewind = 'owner_rewind';

/**
 * Go: OwnerRewindTargets — the steps a rewind the owner orders may name now: every agent step before the current
 * one, in workflow order. None (null) for a terminal workflow, one that has not started a step, or a current step
 * the workflow does not declare.
 */
export function ownerRewindTargets(wf: Workflow | null, ex: capsule.Execution | null): string[] | null {
  if (wf === null || ex === null || isTerminalStatus(ex.workflow_status) || (ex.current_step ?? '') === '') return null;
  const cur = wf.indexOf(ex.current_step!);
  if (cur === null) return null;
  const out = wf.steps.slice(0, cur).map((s) => s.id);
  return out.length === 0 ? null : out;
}

/** Go: OwnerRewindCount — the ledger's rewinds that were the owner's (charged to no budget). */
export function ownerRewindCount(rewinds: readonly capsule.RewindRecord[] | null | undefined): number {
  return (rewinds ?? []).filter((r) => r.class === capsule.RewindOwner).length;
}

/** Go: MaxRewinds — the lane's max_rewinds (0 for a null workflow). */
export function maxRewinds(wf: Workflow | null): number {
  return wf === null ? 0 : wf.maxRewinds;
}

/** Go: AgentRewindCount — the rewinds that count toward max_rewinds (the automatic ones). */
export function agentRewindCount(rewinds: readonly capsule.RewindRecord[] | null | undefined): number {
  return countTowardTotal(rewinds);
}

/**
 * Go: checkOwnerRewindLocked — throws why req may not rewind the work item now (the workflow ended, or the target
 * is not an agent step before the current one).
 */
export function checkOwnerRewindLocked(d: DriverCore, req: capsule.OwnerRewindRequest): void {
  if (isTerminalStatus(d.exec.workflow_status)) {
    throw new Error(`driver: the workflow ended (${d.exec.workflow_status ?? ''}); a finished work item is not sent back`);
  }
  const targets = ownerRewindTargets(d.workflow, d.exec) ?? [];
  if (targets.includes(req.to)) return;
  const q = gostd.goQuote;
  let why = `step ${q(req.to)} is not an agent step before the current step ${q(d.exec.current_step ?? '')}`;
  if ((d.exec.current_step ?? '') === '') why = 'no step has started yet, so there is nothing to send back';
  else if (d.workflow.step(req.to) === null) why = `step ${q(req.to)} is not in this work item's workflow`;
  if (targets.length > 0) why += '; the steps it can be sent back to now: ' + targets.join(', ');
  throw new Error('driver: ' + why);
}

/**
 * Go: applyOwnerRewindLocked — the owner's rewind: [target, current] archived and reset (the owner class in the
 * ledger, with by/at/reason), the workflow running again, an unlanded cancel superseded.
 */
export function applyOwnerRewindLocked(d: DriverCore, req: TransitionRequest, info: AppliedInfo): void {
  const rw = req.ownerRewind ?? null;
  if (rw === null) throw new Error('driver: an owner rewind write carries no request');
  checkOwnerRewindLocked(d, rw);
  const from = d.exec.current_step ?? '';
  const tIdx = d.workflow.indexOf(rw.to) ?? -1;
  const cIdx = d.workflow.indexOf(from) ?? -1;
  const was = d.exec.workflow_status ?? '';
  const at = stamp(d);
  applyRewindRangeLocked(d, tIdx, cIdx + 1, rw.to, from, CauseGateFailRewind, capsule.RewindOwner, info);
  const rewinds = d.exec.rewind_stats!.rewinds!;
  const rec = rewinds[rewinds.length - 1]!;
  rec.by = rw.by;
  rec.at = at;
  rec.reason = rw.reason;
  d.exec.workflow_status = StatusRunning;
  d.exec.blocked_reason = '';
  d.exec.cancel_requested = null;
  info.extra.push({
    kind: EvOwnerRewind,
    body: {
      spawn_n: d.spawnN,
      by: rw.by,
      at,
      from,
      to: rw.to,
      reason: clipRunes(rw.reason, 2000),
      archived: info.archived,
      was,
      owner_rewinds: ownerRewindCount(rewinds),
      agent_rewinds: agentRewindCount(rewinds),
    },
  });
}
