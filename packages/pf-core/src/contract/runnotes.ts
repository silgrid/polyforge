// runnotes.ts — the run notes' words on the host side (the AIHub's are api/notes.go): the kinds a step may
// record and the Chinese names it may write them as, the wrap's marks, and the default mark of a note the wrap
// left open. conformance/tables/run-notes.json holds these, and the Go and TS tests compare both sides with it.

export const KINDS = ['decision', 'question', 'notice', 'out_of_scope', 'risk'] as const;
export type Kind = (typeof KINDS)[number];

export const MARKS = ['handled', 'pending', 'follow_up', 'dropped'] as const;
export type Mark = (typeof MARKS)[number];

/** The kinds' Chinese names, which `pf step note --kind` takes as well. */
export const KIND_ALIASES: Readonly<Record<string, Kind>> = Object.freeze({
  自行决定: 'decision',
  待确认: 'question',
  注意点: 'notice',
  范围外: 'out_of_scope',
  风险: 'risk',
});

/** The marks' Chinese names, which `pf step note mark --as` takes as well. */
export const MARK_ALIASES: Readonly<Record<string, Mark>> = Object.freeze({
  已处理: 'handled',
  待确认: 'pending',
  尾巴: 'follow_up',
  不处理: 'dropped',
});

/**
 * The wrap's mark of a note still open: what a person should look at (a choice to review, a doubt, a risk) waits
 * as pending, what is only to be followed up becomes a follow-up.
 */
export const DEFAULT_MARK: Readonly<Record<Kind, Mark>> = Object.freeze({
  decision: 'pending',
  question: 'pending',
  notice: 'follow_up',
  out_of_scope: 'follow_up',
  risk: 'pending',
});

/** A kind as written (its English word, '-' for '_', or its Chinese name); null = none. */
export function kindOf(word: string): Kind | null {
  const w = word.trim();
  if (Object.hasOwn(KIND_ALIASES, w)) return KIND_ALIASES[w]!;
  const en = w.replaceAll('-', '_');
  return (KINDS as readonly string[]).includes(en) ? (en as Kind) : null;
}

/** A mark as written (its English word, '-' for '_', or its Chinese name); null = none. */
export function markOf(word: string): Mark | null {
  const w = word.trim();
  if (Object.hasOwn(MARK_ALIASES, w)) return MARK_ALIASES[w]!;
  const en = w.replaceAll('-', '_');
  return (MARKS as readonly string[]).includes(en) ? (en as Mark) : null;
}
