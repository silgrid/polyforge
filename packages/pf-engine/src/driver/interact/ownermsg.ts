// Go: internal/polyforge/driver/ownermsg.go — the owner's messages to a step as the daemon's own record holds them
// (workflow contract v2 §2.2, PR 8; polyforge#286 dev.29 D2d): the reply and message lines of the capsule's
// runtime-state/asks.jsonl that belong to the step (their own `step`), counted per round. A round opens at the
// archive stamp of the step's newest attempt that closed one (any cause but infra_failure and intent_retry); every
// owner message stamped after it belongs to the current round. The daemon's automatic reply is never an owner's
// message (polyforge#239).

import type { capsule } from '@polyforge/pf-core';
import type { DriverCore } from '../state/index.ts';

/** Go: stepAskLines — every line of the record belonging to step (asks, replies, messages); [] when unreadable. */
export async function stepAskLines(d: DriverCore, step: string): Promise<capsule.AskLine[]> {
  void d, step;
  throw new Error('unimplemented: stepAskLines');
}

/** Go: askLinesOf — lines filtered to those of step (delivered and awaiting lines never count). */
export function askLinesOf(lines: readonly capsule.AskLine[], step: string): capsule.AskLine[] {
  void lines, step;
  throw new Error('unimplemented: askLinesOf');
}

/** Go: ownerMessagesOf — the owner's messages among lines (reply and message lines, not the daemon's own) stamped after since ("" = all). */
export function ownerMessagesOf(lines: readonly capsule.AskLine[], since: string): capsule.AskLine[] {
  void lines, since;
  throw new Error('unimplemented: ownerMessagesOf');
}

/** Go: roundStart — the stamp the step's current round opened at ("" for a step in its first round). */
export function roundStart(st: capsule.Step | null | undefined): string {
  void st;
  throw new Error('unimplemented: roundStart');
}

/** Go: closesRound — whether an attempt archived with cause ended the step's round. */
export function closesRound(cause: string | undefined): boolean {
  void cause;
  throw new Error('unimplemented: closesRound');
}

/** Go: ownerMessagesOfRoundLocked — the owner's messages to step in its current round (reads the record). */
export async function ownerMessagesOfRoundLocked(d: DriverCore, step: string): Promise<capsule.AskLine[]> {
  void d, step;
  throw new Error('unimplemented: ownerMessagesOfRoundLocked');
}

/** Go: ownerMessageAt — the owner message of step's current round stamped at (a copy), or null. */
export async function ownerMessageAt(d: DriverCore, step: string, at: string): Promise<capsule.AskLine | null> {
  void d, step, at;
  throw new Error('unimplemented: ownerMessageAt');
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
  void lines, step, st;
  throw new Error('unimplemented: ownerMessagesOfRound');
}

/** Go: RoundAttempts — the attempts st archived in its current round (null st: none). */
export function roundAttempts(st: capsule.Step | null | undefined): capsule.Attempt[] {
  void st;
  throw new Error('unimplemented: roundAttempts');
}
