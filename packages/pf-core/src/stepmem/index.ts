// @polyforge/pf-core/stepmem — the one memory a workflow step writes, its work item's experience.wrap summary,
// validated for the CLI and the station alike (polyforge#286 dev.29 K0; Go: internal/common/stepmem/stepmem.go).
// The regular expressions are RE2's: ASCII classes and an ASCII \b, which JavaScript's non-unicode mode matches
// the same way; the title is trimmed and quoted the Go way (strings.TrimSpace, %q).

import { goQuote, trimSpace } from '../config/go/text.ts';

/** the only type a step writes */
export const WrapType = 'experience.wrap';
/** bytes */
export const BodyMax = 2048;
export const TitleRunes = 200;
export const MaxTags = 8;

const tagRe = /^[A-Za-z0-9._-]{1,64}$/;

/** Check answers why a step memory is refused ("" = fine). */
export function check(memType: string, title: string, tags: readonly string[] | null, body: string): string {
  title = trimSpace(title);
  const tagList = tags ?? [];
  if (memType !== WrapType) return `a workflow step writes only its ${WrapType} summary (got type ${goQuote(memType)})`;
  if (title === '') return 'a title is required';
  if (title.includes('\r') || title.includes('\n')) return 'the title must be one line';
  if (runeCount(title) > TitleRunes) return `the title exceeds ${TitleRunes} characters`;
  if (trimSpace(body) === '') return 'the body is empty';
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  if (bodyBytes > BodyMax) return `the body is ${bodyBytes} bytes (at most ${BodyMax})`;
  if (tagList.length > MaxTags) return `more than ${MaxTags} tags`;
  for (const t of tagList) {
    if (!tagRe.test(t)) return `tag ${goQuote(t)} is not a plain name`;
  }
  return secretValueDefect(title + '\n' + body);
}

/** IdempotencyKey keys a step dispatch's memory at aihub: a retry after a lost answer returns the stored memory. */
export function idempotencyKey(wi: string, step: string, attempt: number): string {
  return `pf-step-memory:${wi}:${step}:${attempt}`;
}

// secretValueRes match credential VALUES, never key names (`the key lives in cli.toml`, `api_key=${PF_API_KEY}`
// pass).
const secretValueRes: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(sk|rk)-[A-Za-z0-9_-]{20,}/,
  /\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{16,}/,
  /\b(ghp|gho|ghs|ghu|ghr|github_pat)_[A-Za-z0-9_]{20,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
];

const longToken = /[A-Za-z0-9+=_-]{40,}/g;
const identifier = /^[A-Za-z][a-z0-9]*([A-Z_][a-z0-9]+)+$/;

/**
 * SecretValueDefect answers why text looks like a credential value ("" = it does not): a known key shape, a JWT,
 * a PEM key, or a 40+ character run of high entropy that is no CamelCase/snake identifier.
 */
export function secretValueDefect(text: string): string {
  for (const re of secretValueRes) {
    if (re.test(text)) {
      return 'the memory looks like it carries a credential value — name where the secret lives, never the value';
    }
  }
  for (const [tok] of text.matchAll(longToken)) {
    if (!identifier.test(tok) && entropy(tok) > 4.0) {
      return 'the memory carries a long high-entropy token — name where the secret lives, never the value';
    }
  }
  return '';
}

/** entropy is the Shannon entropy of s in bits per character (s is ASCII: a longToken match). */
function entropy(s: string): number {
  const n = new Map<string, number>();
  for (const r of s) n.set(r, (n.get(r) ?? 0) + 1);
  let h = 0;
  const l = s.length;
  for (const c of n.values()) h -= (c / l) * Math.log2(c / l);
  return h;
}

/** utf8.RuneCountInString over the decoded text: one per code point. */
function runeCount(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}
