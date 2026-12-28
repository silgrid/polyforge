import { trimSpace } from '../whitespace.ts';
import type { ReviewVerdict, TicketReview } from '../wire/client/jobs-wire.ts';
import { sectionSpan } from './analysis-section.ts';

export const TicketReviewHeading = '## 方案审查';
const reviewHeadingRe = new RegExp(`^${TicketReviewHeading}$`);

/** Exactly one of content (the review's conclusion) and skip (the owner's words for no review). */
export interface TicketReviewRequest {
  work_item_id: string;
  content?: string;
  skip?: string;
  /** Who said the words of skip. */
  by?: string;
}

/** Any refusal is an error envelope and leaves the ticket's body and status as they were. */
export interface TicketReviewReply {
  work_item_id: string;
  slug: string;
  status: 'needs_owner' | 'draft';
  verdict: ReviewVerdict;
  /** The project's default workflow, when this write bound it. */
  bound_bundle?: string;
}

/** `extra.reason` of the DAEMON-409 naming every failed machine check in `extra.problems` (one string each). */
export const TicketReviewChecksFailed = 'REVIEW_CHECKS';

const verdicts = { 通过: 'pass', 改后通过: 'revise', 退回: 'reject' } as const;
// The word must end there: an unfilled 「通过｜改后通过｜退回」 and 「通过不了」 are no verdict.
const verdictRe = /^[*_]*结论[:：][*_]*[\t ]*[*_]*(改后通过|通过|退回)[*_]*(?=$|[\s。，,；;（(])/;
const waivedRe = /^免审查[（(]/;

/** The verdict text states: its first 结论 line, or 'waived' for a dated 免审查 line; null when it states none. */
export function reviewVerdict(text: string): ReviewVerdict | null {
  for (const raw of text.split('\n')) {
    const line = trimSpace(raw);
    if (waivedRe.test(line)) return 'waived';
    const m = verdictRe.exec(line);
    if (m !== null) return verdicts[m[1] as keyof typeof verdicts];
  }
  return null;
}

/** null when it has none or the section states no verdict. */
export function ticketReviewOf(content: string): TicketReview | null {
  const lines = content.split('\n');
  const span = sectionSpan(lines, reviewHeadingRe);
  if (span === null) return null;
  const text = trimSpace(lines.slice(span.start + 1, span.end).join('\n'));
  const verdict = reviewVerdict(text);
  return verdict === null ? null : { verdict, text };
}

/** Replaced in place, else appended. */
export function withTicketReview(content: string, text: string): string {
  const block = [TicketReviewHeading, '', ...text.split('\n')];
  const lines = content.split('\n');
  const span = sectionSpan(lines, reviewHeadingRe);
  if (span === null) return [content.trimEnd(), '', ...block, ''].join('\n');
  return [...lines.slice(0, span.start), ...block, '', ...lines.slice(span.end)].join('\n');
}
