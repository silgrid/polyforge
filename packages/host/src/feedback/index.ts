// feedback — a report for the harness maintainers as a public GitHub issue: the draft the user reviews, its secret
// scan, and the prefilled new-issue link the user opens and submits with their own GitHub account. `pf feedback`, the
// page's 反馈 and the polyforge-feedback skill all use this module, so a report is shaped and checked one way. Nothing
// here touches the network or the disk: the user's browser sends the report, or gh does (verbs/feedback/ops.ts).

import { PATTERNS } from '@polyforge/kernel';

/** Where issues are filed, and the signed-in user's own issues there. */
export const ISSUE_REPO = 'github.com/silgrid/polyforge';
export const ISSUE_NEW_URL = 'https://github.com/silgrid/polyforge/issues/new';
export const MY_ISSUES_URL = 'https://github.com/silgrid/polyforge/issues?q=is%3Aissue+author%3A%40me';

/** A context item's bounds: its last lines and bytes. */
export const ITEM_MAX_LINES = 200;
export const ITEM_MAX_BYTES = 32 << 10;
/** GitHub refuses an issue body longer than this. */
export const MAX_BODY_CHARS = 65_536;
export const TITLE_MAX_CHARS = 120;
/**
 * The body's percent-encoded length in the link. Browsers and GitHub's front end refuse links much past 8 KB; the
 * title (at most TITLE_MAX_CHARS, encoded) and the rest of the URL stay inside the remainder.
 */
export const BODY_BUDGET = 6_000;
/** Ends a cut body, where the user pastes the rest. An HTML comment: GitHub does not render it. */
export const REST_MARKER = '\n<!-- the rest of this report did not fit in the link: paste it here -->\n';

/** One context item of a draft: keep=false (or removing it) leaves it out of the issue. */
export interface DraftItem {
  id: string;
  label: string;
  content: string;
  /** the content's UTF-8 bytes (informational) */
  bytes?: number;
  keep?: boolean;
}

/** What `pf feedback preview` prints and `pf feedback issue` reads back after the user reviewed it. */
export interface Draft {
  kind?: string;
  /** what happened */
  summary: string;
  /** what was expected */
  expected?: string;
  error_code?: string;
  versions?: Record<string, string>;
  items?: DraftItem[];
}

export interface Issue {
  title: string;
  body: string;
}

/** An item's content cut to its last ITEM_MAX_LINES lines and ITEM_MAX_BYTES bytes (whole characters). */
export function tail(text: string): string {
  let lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines = lines.slice(0, -1);
  let out = lines.slice(-ITEM_MAX_LINES).join('\n');
  const buf = Buffer.from(out, 'utf8');
  if (buf.length > ITEM_MAX_BYTES) {
    let start = buf.length - ITEM_MAX_BYTES;
    while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
    out = buf.subarray(start).toString('utf8');
  }
  return out;
}

/** A draft item with its byte count filled in and its content cut to the bounds. */
export function item(id: string, label: string, content: string): DraftItem {
  const c = tail(content);
  return { id, label, content: c, bytes: Buffer.byteLength(c, 'utf8'), keep: true };
}

function keptItems(d: Draft): DraftItem[] {
  return (d.items ?? []).filter((it) => it && it.keep !== false);
}

/** The first secret shape in what the issue would carry: where and which pattern; null = clean. */
export function scanDraft(d: Draft): { where: string; pattern: string } | null {
  const fields: [string, string][] = [['summary', d.summary ?? ''], ['expected', d.expected ?? ''], ['error_code', d.error_code ?? '']];
  for (const k of Object.keys(d.versions ?? {}).sort()) fields.push([`versions.${k}`, String(d.versions![k] ?? '')]);
  for (const it of keptItems(d)) fields.push([`items.${it.id}`, `${it.label ?? ''}\n${it.content ?? ''}`]);
  for (const [where, text] of fields) {
    const p = PATTERNS.find((x) => x.re.test(text));
    if (p) return { where, pattern: p.name };
  }
  return null;
}

function fenceFor(content: string): string {
  const longest = Math.max(0, ...(content.match(/`+/g) ?? []).map((r) => r.length));
  return '`'.repeat(Math.max(3, longest + 1));
}

/** The issue a reviewed draft files: kept items only; throws on a draft that is malformed or too long for GitHub. */
export function issueOf(d: Draft): Issue {
  if (typeof d !== 'object' || d === null) throw new Error('the draft is not a JSON object');
  const summary = typeof d.summary === 'string' ? d.summary.trim() : '';
  if (summary === '') throw new Error('the draft has no summary (what happened)');
  const kind = d.kind ?? '';
  if (kind !== '' && kind !== 'bug' && kind !== 'suggestion') throw new Error(`kind ${JSON.stringify(kind)}: bug or suggestion`);
  const items = keptItems(d);
  for (const it of items) {
    if (typeof it.id !== 'string' || it.id.trim() === '' || typeof it.content !== 'string') throw new Error('every kept item needs an id and a content');
  }
  const first = summary.split('\n')[0]!.trim();
  const title = first.length > TITLE_MAX_CHARS ? first.slice(0, TITLE_MAX_CHARS - 1) + '…' : first;

  const parts: string[] = [];
  if (kind !== '') parts.push(`**Kind:** ${kind}`);
  parts.push(`### What happened\n\n${summary}`);
  if ((d.expected ?? '').trim() !== '') parts.push(`### Expected\n\n${d.expected!.trim()}`);
  if ((d.error_code ?? '').trim() !== '') parts.push(`**Error code:** \`${d.error_code!.trim()}\``);
  const versions = Object.entries(d.versions ?? {}).filter(([, v]) => typeof v === 'string' && v !== '');
  if (versions.length > 0) parts.push(`### Versions\n\n${versions.map(([k, v]) => `- ${k}: ${v}`).join('\n')}`);
  for (const it of items) {
    const f = fenceFor(it.content);
    parts.push(`### ${it.label || it.id}\n\n${f}\n${it.content}\n${f}`);
  }
  const body = parts.join('\n\n') + '\n';
  if (body.length > MAX_BODY_CHARS) throw new Error(`the issue body is ${body.length} characters, over the ${MAX_BODY_CHARS}-character bound GitHub takes: remove an item`);
  return { title, body };
}

function link(title: string, body: string): string {
  return `${ISSUE_NEW_URL}?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
}

/**
 * The prefilled new-issue link. A body whose encoding passes BODY_BUDGET is cut — after the last whole line that
 * fits, else at a whole character — and ends with REST_MARKER; `rest` is the cut-off remainder ("" when none), so
 * the cut body without the marker followed by the rest is the body.
 */
export function issueURL(is: Issue): { url: string; rest: string } {
  if (encodeURIComponent(is.body).length <= BODY_BUDGET) return { url: link(is.title, is.body), rest: '' };
  const chars = Array.from(is.body);
  const room = BODY_BUDGET - encodeURIComponent(REST_MARKER).length;
  // the encoded prefix length grows with the prefix, so the longest fitting prefix is found by halving
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (encodeURIComponent(chars.slice(0, mid).join('')).length <= room) lo = mid;
    else hi = mid - 1;
  }
  let cut = chars.slice(0, lo).join('');
  const nl = cut.lastIndexOf('\n');
  if (nl >= 0) cut = cut.slice(0, nl + 1);
  return { url: link(is.title, cut + REST_MARKER), rest: is.body.slice(cut.length) };
}
