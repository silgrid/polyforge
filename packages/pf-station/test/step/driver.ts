// driver.ts — the step face tests' D2d readings (polyforge#286 dev.29 E1). The station takes ownerMessagesOfRound and
// roundAttempts from D2d (driver/interact), still frozen stubs when E1 was handed off; until they land implemented
// the tests read the same record with these transcriptions of the Go functions (internal/polyforge/driver/
// ownermsg.go, waive.go stampAfter). The lane graph and the rewind budget are D2a's real ones (the defaults).

import { capsule, gostd } from '@polyforge/pf-core';
import type { DriverReadings } from '../../src/step/index.ts';

/** Go stampAfter: a after b as RFC3339Nano instants (string order when either does not parse). */
function stampAfter(a: string, b: string): boolean {
  const ta = gostd.parseRFC3339Nano(a);
  const tb = gostd.parseRFC3339Nano(b);
  if (ta === null || tb === null) return a > b;
  return ta > tb;
}

/** Go closesRound: every archive cause but an infra failure and an intent retry closes a round. */
function closesRound(cause: string): boolean {
  return cause !== 'infra_failure' && cause !== 'intent_retry';
}

/** Go roundStart. */
function roundStart(st: capsule.Step | null): string {
  if (st === null) return '';
  const at = st.attempts ?? [];
  for (let i = at.length - 1; i >= 0; i--) {
    const a = at[i]!;
    if (!closesRound(a.cause ?? '')) continue;
    return a.archived_at || a.interrupted_at || '';
  }
  return '';
}

/** Go driver.OwnerMessagesOfRound (askLinesOf + ownerMessagesOf + roundStart). */
export function ownerMessagesOfRound(lines: readonly capsule.AskLine[], step: string, st: capsule.Step | null): capsule.AskLine[] {
  const since = roundStart(st);
  return lines.filter(
    (l) =>
      (l.kind === capsule.AskKindReply || l.kind === capsule.AskKindMessage) &&
      (l.step ?? '') !== '' &&
      l.step === step &&
      l.by !== capsule.AutoAnswerBy &&
      (since === '' || stampAfter(l.at ?? '', since)),
  );
}

/** Go driver.RoundAttempts. */
export function roundAttempts(st: capsule.Step | null): capsule.Attempt[] {
  if (st === null) return [];
  const at = st.attempts ?? [];
  let from = 0;
  for (let i = at.length - 1; i >= 0; i--) {
    if (closesRound(at[i]!.cause ?? '')) {
      from = i + 1;
      break;
    }
  }
  return at.slice(from);
}

/** The readings the step face tests run on: D2d's two transcribed, the rest the production defaults. */
export function testDriver(over: Partial<DriverReadings> = {}): Partial<DriverReadings> {
  return { ownerMessagesOfRound, roundAttempts, ...over };
}
