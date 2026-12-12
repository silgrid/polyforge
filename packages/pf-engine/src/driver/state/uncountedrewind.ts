// uncountedrewind.ts — Go: internal/polyforge/driver/uncountedrewind.go (polyforge#286 dev.29 D2a). The
// lane-declared uncounted rewind class (`uncounted_rewinds`, polyforge#67): a gate FAIL whose one-line hand-off
// reason carries the declared substring lands as the ledger's `uncounted` record — it spends no max_rewinds and
// counts on its own toward the class's own cap, which `pf step handoff` holds exactly like max_rewinds. The
// mechanism is the lane's declaration alone.

import * as capsule from '../../../../execution/src/capsule/index.ts';
import { rewindBudgetSpent } from './handoff.ts';
import type { Workflow } from './workflow.ts';

/** Go: uncountedFail — the workflow declares a class and the FAIL's reason carries its substring. */
export function uncountedFail(wf: Workflow | null, reason: string): boolean {
  return wf !== null && wf.uncountedRewinds !== null && reason.includes(wf.uncountedRewinds.reasonContains);
}

/** Go: UncountedRewindCount — the ledger's rewinds of the lane-declared uncounted class. */
export function uncountedRewindCount(rewinds: readonly capsule.RewindRecord[] | null | undefined): number {
  return (rewinds ?? []).filter((r) => r.class === capsule.RewindUncounted).length;
}

/** Go: MaxUncountedRewinds — the class's own cap (0 when the lane declares none). */
export function maxUncountedRewinds(wf: Workflow | null): number {
  if (wf === null || wf.uncountedRewinds === null) return 0;
  return Number(wf.uncountedRewinds.max);
}

/**
 * Go: FailRewindBudgetSpent — why this gate FAIL may not rewind now ("" when it may): the uncounted class's own
 * cap when the reason falls in the class, else the lane's max_rewinds.
 */
export function failRewindBudgetSpent(wf: Workflow | null, ex: capsule.Execution | null, reason: string): string {
  if (uncountedFail(wf, reason)) return uncountedRewindBudgetSpent(wf, ex);
  return rewindBudgetSpent(wf, ex);
}

/** Go: uncountedRewindBudgetSpent — why the uncounted class's own budget is spent ("" when it is not). */
export function uncountedRewindBudgetSpent(wf: Workflow | null, ex: capsule.Execution | null): string {
  if (wf === null || wf.uncountedRewinds === null) return '';
  const n = ex !== null ? uncountedRewindCount(ex.rewind_stats?.rewinds) : 0;
  const max = Number(wf.uncountedRewinds.max);
  if (n >= max) {
    return `the lane's uncounted rewind budget is spent: ${n} of uncounted_rewinds.max ${max} rewinds of the declared class already landed`;
  }
  return '';
}
