// Go: internal/polyforge/driver/autoanswer.go — the daemon's standing authorization for a low-star question card
// (polyforge#239, owner ruling 2026-11-23; polyforge#286 dev.29 D2d): when every row of a STRICT four-column
// question table is graded ★ or ★★, nobody answered it before T0+timeout, and no protected stop owns the step, the
// daemon appends one reply of its own (capsule.AutoAnswerBy, never the owner's) adopting each row's recommended
// option verbatim. This file owns the card parser, the reply text, the protected-stop decision and the commit.

import type { capsule } from '@polyforge/pf-core';
import type { DriverCore } from '../state/index.ts';

/** The date of the owner ruling the automatic reply rests on (written into the reply). */
export const autoAnswerAuthorizationDate = '2026-11-23';

/** The one header the template teaches; the card must carry it cell for cell. */
export const autoAnswerCardHeader: readonly string[] = ['问题', '推荐选项', '理由', '重点关注程度'];

/**
 * Go: parseAutoAnswerCard — the recommended option of every row of text's one strict four-column question table,
 * or null when the card is not exactly that shape (all or nothing).
 */
export function parseAutoAnswerCard(text: string): string[] | null {
  void text;
  throw new Error('unimplemented: parseAutoAnswerCard');
}

/**
 * Go: splitAutoAnswerRow — one `|`-delimited table line split into its cells, honouring `\|` and inline-code spans;
 * null when the line is no table row.
 */
export function splitAutoAnswerRow(line: string): string[] | null {
  void line;
  throw new Error('unimplemented: splitAutoAnswerRow');
}

/** Go: isAutoAnswerSeparator — c is a Markdown table's delimiter cell (at least three dashes, optional colons). */
export function isAutoAnswerSeparator(c: string): boolean {
  void c;
  throw new Error('unimplemented: isAutoAnswerSeparator');
}

/**
 * Go: autoAnswerReplyText — the reply for a card whose recommendations were adopted after elapsedMs (the REAL wait,
 * truncated to the second, as Go's Duration text) and one numbered line per recommendation.
 */
export function autoAnswerReplyText(recommendations: readonly string[], elapsedMs: number): string {
  void recommendations, elapsedMs;
  throw new Error('unimplemented: autoAnswerReplyText');
}

/**
 * Go: autoAnswerProtectedStop — whether the card keeps waiting for the owner: a lane this build cannot verify, a
 * protected stop (a gate or `protected_stop`), or a plan-confirmation ticket.
 */
export function autoAnswerProtectedStop(isProtected: boolean, verifiable: boolean, content: string): boolean {
  void isProtected, verifiable, content;
  throw new Error('unimplemented: autoAnswerProtectedStop');
}

/** Go: autoAnswerConfirmPlan — the ticket carries the `confirm_plan: true` marker anywhere (fail-safe match). */
export function autoAnswerConfirmPlan(content: string): boolean {
  void content;
  throw new Error('unimplemented: autoAnswerConfirmPlan');
}

/**
 * EvAutoAnswered is the driver event of an automatic reply: `{step, spawn_n, ask_at, question_id, at, by, elapsed,
 * timeout, recommendations}` — machine fields only.
 */
export const EvAutoAnswered = 'auto_answered';

/** Go: autoAnswerSettings — the Cell's switch and timeout (ms) as the current supervision defaults hold them. */
export function autoAnswerSettings(d: DriverCore): [enabled: boolean, timeoutMs: number] {
  void d;
  throw new Error('unimplemented: autoAnswerSettings');
}

/**
 * Go: recordAwaitingStart — appends the daemon-only awaiting line (T0) of (stepID, n)'s ask when the live dispatch
 * first observes it, under d.askWriteMu; a restart never moves T0. Failures are reported on stderr; never rejects.
 */
export async function recordAwaitingStart(d: DriverCore, stepID: string, n: number, ask: capsule.AskLine | null): Promise<void> {
  void d, stepID, n, ask;
  throw new Error('unimplemented: recordAwaitingStart');
}

/**
 * Go: autoAnswer — commits the automatic reply for ask when the card is safe, the wait is due and no one answered
 * first (one serialized read-check-append under d.askWriteMu with the owner's relay). Then crash point
 * `driver.autoanswer.reply:<step>` and the auto_answered event. Resolves true when the reply was appended.
 */
export async function autoAnswer(d: DriverCore, ask: capsule.AskLine | null): Promise<boolean> {
  void d, ask;
  throw new Error('unimplemented: autoAnswer');
}

/** Go: autoAnswerEventBody — the auto_answered event body of one automatic reply. */
export function autoAnswerEventBody(
  reply: capsule.AskLine,
  spawn: number,
  elapsedMs: number,
  timeoutMs: number,
  recommendations: readonly string[] | null,
): Record<string, unknown> {
  void reply, spawn, elapsedMs, timeoutMs, recommendations;
  throw new Error('unimplemented: autoAnswerEventBody');
}

/**
 * Go: replayAutoAnswerAudit — re-emits the auto_answered event of every automatic reply in the record (a restart
 * rebuilds what a crash after the append lost); the reply itself is never appended again. Never rejects.
 */
export async function replayAutoAnswerAudit(d: DriverCore): Promise<void> {
  void d;
  throw new Error('unimplemented: replayAutoAnswerAudit');
}

/**
 * Go: autoAnswerReplyFacts — the machine facts of an automatic reply recovered from the record: the real wait (ms)
 * from its T0, Go's unused second value (0), and the numbered recommendations from its own lines.
 */
export function autoAnswerReplyFacts(
  lines: readonly capsule.AskLine[],
  reply: capsule.AskLine,
): [elapsedMs: number, unused: number, recommendations: string[] | null] {
  void lines, reply;
  throw new Error('unimplemented: autoAnswerReplyFacts');
}

/**
 * Go: autoAnswerProtected — autoAnswerProtectedStop for the current lane and work item; a work item whose content
 * cannot be read is protected.
 */
export async function autoAnswerProtected(d: DriverCore, stepID: string): Promise<boolean> {
  void d, stepID;
  throw new Error('unimplemented: autoAnswerProtected');
}
