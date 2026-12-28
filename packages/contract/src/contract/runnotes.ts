// The AIHub's side of these words is api/notes.go; conformance/tables/run-notes.json holds them, and the Go and TS
// tests compare both sides with it.

import { noteKinds, type NoteKind } from '../wire/client/contract.ts';

export const KINDS = noteKinds;
export type Kind = NoteKind;

export const MARKS = ['handled', 'follow_up', 'dropped'] as const;
export type Mark = (typeof MARKS)[number];

/** `pf step note --kind` takes these too. */
export const KIND_ALIASES: Readonly<Record<string, Kind>> = Object.freeze({
  自行决定: 'decision',
  待确认: 'question',
  注意点: 'notice',
  范围外: 'out_of_scope',
  风险: 'risk',
});

/** `pf step note mark --as` takes these too. */
export const MARK_ALIASES: Readonly<Record<string, Mark>> = Object.freeze({
  已处理: 'handled',
  尾巴: 'follow_up',
  不处理: 'dropped',
});

/**
 * The wrap's mark of a note still open: a choice the run made is handled by the run; anything else is left for
 * later as a follow-up (nobody concludes a note afterwards).
 */
export const DEFAULT_MARK: Readonly<Record<Kind, Mark>> = Object.freeze({
  decision: 'handled',
  question: 'follow_up',
  notice: 'follow_up',
  out_of_scope: 'follow_up',
  risk: 'follow_up',
});

/** Its English word, '-' for '_', or its Chinese name; null = none. */
export function kindOf(word: string): Kind | null {
  const w = word.trim();
  if (Object.hasOwn(KIND_ALIASES, w)) return KIND_ALIASES[w]!;
  const en = w.replaceAll('-', '_');
  return (KINDS as readonly string[]).includes(en) ? (en as Kind) : null;
}

/** Its English word, '-' for '_', or its Chinese name; null = none. */
export function markOf(word: string): Mark | null {
  const w = word.trim();
  if (Object.hasOwn(MARK_ALIASES, w)) return MARK_ALIASES[w]!;
  const en = w.replaceAll('-', '_');
  return (MARKS as readonly string[]).includes(en) ? (en as Mark) : null;
}
