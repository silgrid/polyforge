// Go: internal/polyforge/driver/wake.go — the owner's message to a parked work item (workflow contract 4, design
// #483 §7 "叫醒谁"; polyforge#286 dev.29 D2d). A message wakes the step the park belongs to; wakeOf names, from
// the capsule's own records (execution.json's blocked reason, the lane snapshot's contract, the call ledger and
// the spawn journal), which step that is and how it continues. The daemon reads none of the message's words.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { capsule } from '@polyforge/pf-core';
import { decode } from '@polyforge/pf-core/contract';
import { StatusBlocked as HandoffBlocked, StatusDone as HandoffDone, endedWith, lastHandoff, read as readLedger, writesUnfinished } from '../../stepcall/index.ts';
import type { Line } from '../../stepcall/index.ts';
import { contractBlocked, snapshotContractMismatch } from '../prompt/index.ts';
import { NoUsableModelBlockPrefix, StatusBlocked, stepOf } from '../state/index.ts';
import { cleanupFailedBlocked } from './handoff.ts';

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
  if (ex === null || ex.workflow_status !== StatusBlocked) return { kind: WakeNone, step: '', spawn: 0, why: '' };
  const w: Wake = { kind: WakeStep, step: ex.current_step ?? '', spawn: 0, why: '' };
  w.spawn = await parkedDispatch(capsuleDir, ex);
  const reason = ex.blocked_reason ?? '';
  if (contractBlocked(reason)) {
    w.kind = WakeCannotStart;
    w.why = reason;
    return w;
  }
  if (reason.startsWith(NoUsableModelBlockPrefix) || reason.includes(compositionFailedMarker)) {
    w.kind = WakeCannotStart;
    w.why = reason;
    return w;
  }
  if (cleanupFailedBlocked(reason)) {
    // polyforge#200: the resume re-runs the step-end sweep and continues the way the park's reason says — the
    // message never re-dispatches the step by itself.
    w.kind = WakeCleanupFailed;
    return w;
  }
  // a park over a snapshot this pf cannot run (another contract — a park made before the upgrade —, or a newer pf's
  // keys after a rollback; whatever its reason): the claim the wake ends in would only park it `contract`, the
  // message never reaching a step
  const why = await capsuleContractMismatch(capsuleDir);
  if (why !== '') {
    w.kind = WakeCannotStart;
    w.why = why;
    return w;
  }
  let lines: Line[];
  try {
    lines = await readLedger(capsuleDir);
  } catch {
    return w;
  }
  if (w.step === '') return w;
  const last = lastHandoff(lines, w.step);
  if (last !== null && last.handoff?.status === HandoffDone && writesUnfinished(lines, w.step, last.round ?? 0)) {
    w.kind = WakeWriteFailed;
    w.spawn = Number(last.spawn ?? 0);
    return w;
  }
  if (w.spawn > 0 && endedWith(lines, w.step, w.spawn) === HandoffBlocked) w.kind = WakeStepBlocked;
  return w;
}

/** Go: CannotStartRefusal — the owner-facing refusal of a message to a park whose agent cannot start. */
export function cannotStartRefusal(wi: string, w: Wake): string {
  if (contractBlocked(w.why)) {
    return `${wi} is parked and its agent cannot start, so a message cannot wake it: ${w.why} — \`pf cancel ${wi}\` and file it again on an installed lane: a resume parks it again (nothing was recorded)`;
  }
  return `${wi} is parked and its agent cannot start, so a message cannot wake it: ${w.why} — fix the cause, then \`pf resume ${wi}\` to continue, or \`pf cancel ${wi}\` to abandon it (nothing was recorded)`;
}

/**
 * Go: capsuleContractMismatch — the contract park's reason when the capsule's lane snapshot cannot run on this pf
 * (snapshotContractMismatch: another workflow contract, or keys this pf does not know; "" when it can, or the
 * snapshot cannot be found).
 */
export async function capsuleContractMismatch(capsuleDir: string): Promise<string> {
  if (capsuleDir === '') return '';
  let raw: string;
  try {
    raw = await readFile(join(capsuleDir, capsule.CapsuleJSON), 'utf8');
  } catch {
    return '';
  }
  let idn: capsule.Identity | null | undefined;
  try {
    idn = decode(capsule.Identity, raw);
  } catch {
    return '';
  }
  if (!idn || !idn.bundle_name) return '';
  return snapshotContractMismatch(join(capsuleDir, capsule.DirWorkflows, idn.bundle_name));
}

/**
 * Go: ParkedDispatch — the dispatch a message to the parked step addresses: the step's awaited dispatch when
 * execution.json names one, else the step's newest dispatch on the spawn journal (0 when none or unreadable).
 */
export async function parkedDispatch(capsuleDir: string, ex: capsule.Execution | null): Promise<number> {
  if (ex === null || !ex.current_step) return 0;
  const st = stepOf(ex, ex.current_step);
  if (st !== null && Number(st.dispatch ?? 0) > 0) return Number(st.dispatch);
  return lastDispatchOf(capsuleDir, ex.current_step);
}

/** Go: lastDispatchOf — the newest dispatch of step on the capsule's spawn journal (0 when none or unreadable). */
export async function lastDispatchOf(capsuleDir: string, step: string): Promise<number> {
  if (capsuleDir === '') return 0;
  let entries: capsule.SpawnJournalEntry[];
  try {
    entries = await capsule.readSpawnJournal(capsuleDir);
  } catch {
    return 0;
  }
  let n = 0;
  for (const e of entries) {
    const sn = Number(e.spawn_n ?? 0);
    if (e.step_id === step && sn > n) n = sn;
  }
  return n;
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
  const n = await lastDispatchOf(capsuleDir, step);
  if (n === 0 || !undelivered || undelivered.length === 0) return false;
  try {
    const lines = await readLedger(capsuleDir);
    if (endedWith(lines, step, n) === HandoffBlocked) return true;
  } catch {
    // an unreadable ledger: the record of asks still answers
  }
  let asks: capsule.AskLine[];
  try {
    asks = await capsule.readAsks(capsuleDir);
  } catch {
    return false;
  }
  for (const a of asks) {
    if (a.kind !== capsule.AskKindAsk || a.step !== step || Number(a.spawn ?? 0) !== n) continue;
    for (const m of undelivered) {
      if (m.kind === capsule.AskKindReply && m.ask_at === a.at) return true;
    }
  }
  return false;
}
