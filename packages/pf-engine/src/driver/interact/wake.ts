// Go: internal/polyforge/driver/wake.go — the owner's message to a parked work item (workflow contract 4, design
// #483 §7 "叫醒谁"; polyforge#286 dev.29 D2d). A message wakes the step the park belongs to; wakeOf names, from
// the capsule's own records (execution.json's blocked reason, the lane snapshot's contract, the call ledger and
// the spawn journal), which step that is and how it continues. The daemon reads none of the message's words.

import type { capsule } from '@polyforge/pf-core';

/** WakeKind names how an owner's message wakes a parked work item. */
export type WakeKind = '' | 'step_blocked' | 'step' | 'write_failed' | 'cleanup_failed' | 'paused' | 'cannot_start';

/** WakeNone: the work item is not parked. */
export const WakeNone: WakeKind = '';
/** WakeStepBlocked: the step handed off `blocked`; its session resumes with the message alone. */
export const WakeStepBlocked: WakeKind = 'step_blocked';
/** WakeStep: any other park of a step: that step is dispatched again with the message. */
export const WakeStep: WakeKind = 'step';
/** WakeWriteFailed: the hub writes of a `done` hand-off failed; the resume replays them, then continues. */
export const WakeWriteFailed: WakeKind = 'write_failed';
/** WakeCleanupFailed: a step-end process cleanup failed; the resume re-runs the sweep and continues as the reason says. */
export const WakeCleanupFailed: WakeKind = 'cleanup_failed';
/** WakePaused: the operator paused the work item; its current step continues in place with the message. */
export const WakePaused: WakeKind = 'paused';
/** WakeCannotStart: the step's agent cannot start; the message cannot wake it. */
export const WakeCannotStart: WakeKind = 'cannot_start';

/** Wake is wakeOf's answer: the kind, the step and the dispatch the message addresses, and (cannot_start) why. */
export interface Wake {
  kind: WakeKind;
  step: string;
  spawn: number;
  why: string;
}

/**
 * compositionFailedMarker is the phrase the dispatch's composition park reason carries (a candidate or attr
 * composition that failed at dispatch time); D2c's composeDispatch writes it.
 */
export const compositionFailedMarker = 'composition failed at dispatch time';

/**
 * Go: WakeOf — classifies the park of a blocked execution read from capsuleDir (kind '' when ex is not blocked). An
 * unreadable ledger or journal degrades to WakeStep (never a wrong refusal).
 */
export async function wakeOf(capsuleDir: string, ex: capsule.Execution | null): Promise<Wake> {
  void capsuleDir, ex;
  throw new Error('unimplemented: wakeOf');
}

/** Go: CannotStartRefusal — the owner-facing refusal of a message to a park whose agent cannot start. */
export function cannotStartRefusal(wi: string, w: Wake): string {
  void wi, w;
  throw new Error('unimplemented: cannotStartRefusal');
}

/**
 * Go: capsuleContractMismatch — the contract park's reason when the capsule's lane snapshot targets another
 * workflow contract ("" when it does not, or the snapshot cannot be found).
 */
export async function capsuleContractMismatch(capsuleDir: string): Promise<string> {
  void capsuleDir;
  throw new Error('unimplemented: capsuleContractMismatch');
}

/**
 * Go: ParkedDispatch — the dispatch a message to the parked step addresses: the step's awaited dispatch when
 * execution.json names one, else the step's newest dispatch on the spawn journal (0 when none or unreadable).
 */
export async function parkedDispatch(capsuleDir: string, ex: capsule.Execution | null): Promise<number> {
  void capsuleDir, ex;
  throw new Error('unimplemented: parkedDispatch');
}

/** Go: lastDispatchOf — the newest dispatch of step on the capsule's spawn journal (0 when none or unreadable). */
export async function lastDispatchOf(capsuleDir: string, step: string): Promise<number> {
  void capsuleDir, step;
  throw new Error('unimplemented: lastDispatchOf');
}

/**
 * Go: endedAwaitingOwner — whether the step's newest conversation ended with its agent waiting for the owner and
 * the owner's answer not yet in it: it handed off `blocked`, or the reply to its ask is among undelivered.
 */
export async function endedAwaitingOwner(
  capsuleDir: string,
  step: string,
  undelivered: readonly capsule.AskLine[] | null,
): Promise<boolean> {
  void capsuleDir, step, undelivered;
  throw new Error('unimplemented: endedAwaitingOwner');
}
