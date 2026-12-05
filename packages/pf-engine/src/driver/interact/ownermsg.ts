// Go: internal/polyforge/driver/ownermsg.go — the owner's messages to a step as the daemon's own record holds them
// (workflow contract v2 §2.2, PR 8; polyforge#286 dev.29 D2d): the reply and message lines of the capsule's
// runtime-state/asks.jsonl that belong to the step (their own `step`), counted per round. A round opens at the
// archive stamp of the step's newest attempt that closed one (any cause but infra_failure and intent_retry); every
// owner message stamped after it belongs to the current round. The daemon's automatic reply is never an owner's
// message (polyforge#239).

import { capsule } from '@polyforge/pf-core';
import { CauseInfraFailure, CauseIntentRetry, stampAfter, stepOf, type DriverCore } from '../state/index.ts';

/** Go: stepAskLines — every line of the record belonging to step (asks, replies, messages); [] when unreadable. */
export async function stepAskLines(d: DriverCore, step: string): Promise<capsule.AskLine[]> {
  if (d.wi.capsuleDir === '') return [];
  let lines: capsule.AskLine[];
  try {
    lines = await capsule.readAsks(d.wi.capsuleDir);
  } catch {
    return [];
  }
  return askLinesOf(lines, step);
}

/** Go: askLinesOf — lines filtered to those of step (delivered and awaiting lines never count). */
export function askLinesOf(lines: readonly capsule.AskLine[], step: string): capsule.AskLine[] {
  const out: capsule.AskLine[] = [];
  for (const l of lines) {
    switch (l.kind) {
      case capsule.AskKindAsk:
      case capsule.AskKindReply:
      case capsule.AskKindMessage:
        break;
      default:
        continue; // a delivered line: a receipt, not a message
    }
    if (l.step && l.step === step) out.push(l);
  }
  return out;
}

/** Go: ownerMessagesOf — the owner's messages among lines (reply and message lines, not the daemon's own) stamped after since ("" = all). */
export function ownerMessagesOf(lines: readonly capsule.AskLine[], since: string): capsule.AskLine[] {
  const out: capsule.AskLine[] = [];
  for (const l of lines) {
    if (l.kind !== capsule.AskKindReply && l.kind !== capsule.AskKindMessage) continue;
    // The daemon's own automatic reply is a delivery, never the owner's authorization (polyforge#239): no
    // --per-owner consumer, intent or attrs write may rest on it.
    if (l.by === capsule.AutoAnswerBy) continue;
    if (since !== '' && !stampAfter(l.at ?? '', since)) continue;
    out.push(l);
  }
  return out;
}

/** Go: roundStart — the stamp the step's current round opened at ("" for a step in its first round). */
export function roundStart(st: capsule.Step | null | undefined): string {
  if (!st) return '';
  const attempts = st.attempts ?? [];
  for (let i = attempts.length - 1; i >= 0; i--) {
    const a = attempts[i]!;
    if (!closesRound(a.cause)) continue;
    return a.archived_at ? a.archived_at : (a.interrupted_at ?? '');
  }
  return '';
}

/** Go: closesRound — whether an attempt archived with cause ended the step's round. */
export function closesRound(cause: string | undefined): boolean {
  const c = cause ?? '';
  return c !== CauseInfraFailure && c !== CauseIntentRetry;
}

/** Go: ownerMessagesOfRoundLocked — the owner's messages to step in its current round (reads the record). */
export async function ownerMessagesOfRoundLocked(d: DriverCore, step: string): Promise<capsule.AskLine[]> {
  const since = roundStart(stepOf(d.exec, step));
  return ownerMessagesOf(await stepAskLines(d, step), since);
}

/** Go: ownerMessageAt — the owner message of step's current round stamped at (a copy), or null. */
export async function ownerMessageAt(d: DriverCore, step: string, at: string): Promise<capsule.AskLine | null> {
  const since = await d.mu.run(() => roundStart(stepOf(d.exec, step)));
  for (const l of ownerMessagesOf(await stepAskLines(d, step), since)) {
    if (l.at === at) return { ...l };
  }
  return null;
}

/**
 * Go: OwnerMessagesOfRound — from the record's lines, the owner's messages to step in the round st records (null
 * st: its first round): the station's `pf step handoff` stamp and its --per-owner check.
 */
export function ownerMessagesOfRound(
  lines: readonly capsule.AskLine[],
  step: string,
  st: capsule.Step | null | undefined,
): capsule.AskLine[] {
  return ownerMessagesOf(askLinesOf(lines, step), roundStart(st));
}

/** Go: RoundAttempts — the attempts st archived in its current round (null st: none). */
export function roundAttempts(st: capsule.Step | null | undefined): capsule.Attempt[] {
  if (!st) return [];
  const attempts = st.attempts ?? [];
  let from = 0;
  for (let i = attempts.length - 1; i >= 0; i--) {
    if (closesRound(attempts[i]!.cause)) {
      from = i + 1;
      break;
    }
  }
  return attempts.slice(from);
}
