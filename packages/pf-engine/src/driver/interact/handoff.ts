// Go: internal/polyforge/driver/handoff.go — the driver's reaction to a step's hand-off (workflow contract 4,
// design #483 §7) and the daemon's opening and event sections of artifacts/handoff.md (polyforge#286 dev.29 D2d).
//
// A dispatch ends with one `pf step handoff`; the call ledger's record of the dispatch's accepted hand-off is the
// one result the driver reacts to: done makes the round's pending hub writes (a failure parks write_failed), every
// other status drops them; then the transition that moves the lane (handoffShape shapes the hand-off into the
// result the transitions route). The daemon never reads the hand-off's body or the owner's words.
//
// Not here: ledgerHandoff and renderStepOrderLines (D2b, driver/prompt); stepBlockedPrefix, stepBlockedEvidence,
// stepBlockedReason and rewindBudgetSpent (D2a, driver/state).

import type { capsule } from '@polyforge/pf-core';
import type { driver } from '../../seams/index.ts';
import type { Labels } from '../../stepcall/index.ts';
import type { CleanupParkFlavor, DriverCore, Workflow } from '../state/index.ts';

/**
 * BlockerKindWriteFailed is the blocked kind of a pending hub write the daemon could not make when its step round
 * handed off done: the writes not made stay pending on the ledger and the resume replays them before the next step.
 */
export const BlockerKindWriteFailed = 'write_failed';

/** writeFailedPrefix opens the blocked reason of a write_failed park. */
export const writeFailedPrefix = 'write failed: ';

/** Go: WriteFailedBlocked — whether a blocked reason is a write_failed park. */
export function writeFailedBlocked(reason: string): boolean {
  void reason;
  throw new Error('unimplemented: writeFailedBlocked');
}

/** WriteFailedRequiredAction is what releases a write_failed park. */
export const WriteFailedRequiredAction =
  "fix the cause (aihub's refusal, or its reachability), then resume the work item (`pf resume <wi>`): the daemon makes the writes not made yet before the next step, or cancel it";

/**
 * BlockerKindCleanupFailed is the blocked kind of a step-end process cleanup that could not prove the step's
 * processes gone (polyforge#200 Q5 B): the kept hand-off stays on the call ledger and the resume re-runs the sweep
 * before settling it.
 */
export const BlockerKindCleanupFailed = 'cleanup_failed';

/** cleanupFailedPrefix opens the blocked reason of a cleanup_failed park. */
export const cleanupFailedPrefix = 'cleanup failed: ';

/** CleanupFailedRequiredAction is what releases a cleanup_failed park — shared by its flavors. */
export const CleanupFailedRequiredAction =
  "clear the leftover processes the reason lists (they carry this work item's PF_WI_ID), then resume the work item (`pf resume <wi>`): the daemon re-runs the step-end sweep first and continues the way the reason says — or cancel it";

/** Go: CleanupFailedBlocked — whether a blocked reason is a cleanup_failed park. */
export function cleanupFailedBlocked(reason: string): boolean {
  void reason;
  throw new Error('unimplemented: cleanupFailedBlocked');
}

/**
 * Go: cleanupParkFlavorOf — the flavor read back out of a cleanup_failed park's blocked reason (its own
 * continuation sentence); cleanupParkNone when none matches.
 */
export function cleanupParkFlavorOf(reason: string): CleanupParkFlavor {
  void reason;
  throw new Error('unimplemented: cleanupParkFlavorOf');
}

/** Go: cleanupFailedReason — the blocked reason of a step-end cleanup that failed, flavored by its path. */
export function cleanupFailedReason(step: string, err: unknown, flavor: CleanupParkFlavor): string {
  void step, err, flavor;
  throw new Error('unimplemented: cleanupFailedReason');
}

/** BlockerKindStepBlocked is the blocked kind of a step's own `blocked` hand-off. */
export const BlockerKindStepBlocked = 'incomplete';

/** StepBlockedRequiredAction is what releases a step's own park. */
export const StepBlockedRequiredAction =
  "read the step's section of artifacts/handoff.md and act on what it needs: a message to the work item wakes the step";

/** Go: StepBlocked — whether a blocked reason is a step's own park. */
export function stepBlocked(reason: string): boolean {
  void reason;
  throw new Error('unimplemented: stepBlocked');
}

/** Go: StepBlockedParts — a step park's blocked reason split into the hand-off's reason and its evidence. */
export function stepBlockedParts(reason: string): [why: string, evidence: string] {
  void reason;
  throw new Error('unimplemented: stepBlockedParts');
}

/**
 * Go: handoffShape — shapes res.handoff into the result the transitions route (in place): done → completed; fail →
 * gate_failed; blocked → incomplete (its reason as the blocker, unless res carries one); cancel → the cancel intent;
 * waive → gate_failed with the waive intent; rewind → the rewind intent, or the retry intent naming the step itself.
 */
export function handoffShape(res: driver.StepResult): void {
  void res;
  throw new Error('unimplemented: handoffShape');
}

/**
 * Go: settleHandoff — reacts to one accepted hand-off of dispatch n: the round's pending writes made (done) or
 * dropped (any other status), crash point `driver.writes:<step>`, the step_result transition, crash point
 * `driver.settled:<step>`, then the event sections. Resolves Go's stop (true = Run returns); a rejection is Go's
 * (true, err): the signal's abort, a failed drop, a failed transition.
 */
export async function settleHandoff(
  d: DriverCore,
  signal: AbortSignal,
  stepID: string,
  n: number,
  res: driver.StepResult,
): Promise<boolean> {
  void d, signal, stepID, n, res;
  throw new Error('unimplemented: settleHandoff');
}

/**
 * Go: stepEndedSweep — runs cfg.stepEnded after a dispatch's process is gone, before its result or failure is
 * written; nothing when none is bound or the signal ended. A rejection is the caller's to park (parkCleanupFailed).
 */
export async function stepEndedSweep(d: DriverCore, signal: AbortSignal): Promise<void> {
  void d, signal;
  throw new Error('unimplemented: stepEndedSweep');
}

/**
 * Go: parkCleanupFailed — parks the work item blocked, kind cleanup_failed, with the reason of the caller's path.
 * Resolves true (stop); rejects when the park could not be written.
 */
export async function parkCleanupFailed(d: DriverCore, stepID: string, serr: unknown, flavor: CleanupParkFlavor): Promise<boolean> {
  void d, stepID, serr, flavor;
  throw new Error('unimplemented: parkCleanupFailed');
}

/**
 * Go: blockHandoff — parks the work item blocked on the driver's own authority with the hand-off's dispatch kept
 * (the resume settles the same hand-off again), then marks the landing re-entry. Resolves true; rejects when the
 * park could not be written.
 */
export async function blockHandoff(d: DriverCore, stepID: string, n: number, reason: string): Promise<boolean> {
  void d, stepID, n, reason;
  throw new Error('unimplemented: blockHandoff');
}

/** Go: (*Driver).labels — the stamp labels of the live agent language now (cfg.language; null = the default). */
export function labels(d: DriverCore): Labels {
  void d;
  throw new Error('unimplemented: labels');
}

/**
 * Go: writeHandoffOpening — the hand-off document's opening, once (an existing document is left as it is). A
 * failure is reported on stderr and never stops the lane: never rejects.
 */
export async function writeHandoffOpening(d: DriverCore): Promise<void> {
  void d;
  throw new Error('unimplemented: writeHandoffOpening');
}

/**
 * Go: stepOrderLines — the workflow's step order as structured lines, in declaration order, with the last-agent-step
 * note computed on the workflow as it stands.
 */
export function stepOrderLines(wf: Workflow): driver.StepOrderLine[] {
  void wf;
  throw new Error('unimplemented: stepOrderLines');
}

/** Go: appendHandoffEvent — one daemon event section appended to the hand-off document; never rejects. */
export async function appendHandoffEvent(d: DriverCore, l: Labels, title: string, lines: readonly string[]): Promise<void> {
  void d, l, title, lines;
  throw new Error('unimplemented: appendHandoffEvent');
}

/**
 * Go: handoffEvents — the event sections a settled hand-off calls for, read off the record before and after its
 * transition (a close when the work item ended or was cancelled, a rewind when the lane moved back); never rejects.
 */
export async function handoffEvents(
  d: DriverCore,
  stepID: string,
  res: driver.StepResult,
  before: capsule.Execution,
  after: capsule.Execution,
): Promise<void> {
  void d, stepID, res, before, after;
  throw new Error('unimplemented: handoffEvents');
}

/** Go: writeCompletionEvent — the close event of a lane whose every step is done; never rejects. */
export async function writeCompletionEvent(d: DriverCore): Promise<void> {
  void d;
  throw new Error('unimplemented: writeCompletionEvent');
}

/** Go: roundOf — step's round on ex (0 when none). */
export function roundOf(ex: capsule.Execution | null, step: string): number {
  void ex, step;
  throw new Error('unimplemented: roundOf');
}

/** Go: (*Driver).repoHeads — the claim's task repos' HEADs (repo → commit; null when none or none reads). */
export async function repoHeads(d: DriverCore): Promise<Map<string, string> | null> {
  void d;
  throw new Error('unimplemented: repoHeads');
}
