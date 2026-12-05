// secretpat — the one secret-shape scanner (polyforge#286 dev.29 B3; Go:
// internal/common/secretpat). scan answers the first matching pattern name,
// mask replaces every credential-shaped substring. AIHub (Go) enforces the
// same list before a message row is stored (CORE-422); the TS pf masks a
// command's kept output with it.
//
// The patterns are Go's RE2 expressions written so that a JavaScript
// RegExp matches exactly what RE2 matches (conformance/tables/
// secretpat-vectors.json pins it):
// - RE2's \b is ASCII-only (word = [0-9A-Za-z_]) whatever the flags; JS's
//   \b with the `u` and `i` flags also counts U+017F ſ and U+212A K as word
//   characters, so \b is spelled out as ASCII look-arounds;
// - RE2's \s is [\t\n\f\r ] (no \v, no Unicode spaces); JS's \s is wider;
// - RE2's (?i) folds Unicode simple case orbits, so (?i)s also matches ſ
//   and (?i)k also matches K. The expressions use no `i` flag (it would
//   fold the ASCII look-arounds too) and list each letter's orbit instead.

/** One named secret shape. */
export interface Pattern {
  readonly name: string;
  readonly re: RegExp;
}

const W = '[0-9A-Za-z_]';
/** RE2's ASCII word boundary. */
const B = `(?:(?<=${W})(?!${W})|(?<!${W})(?=${W}))`;
/** RE2's \s and \S. */
const S = '[\\t\\n\\f\\r ]';
const NS = '[^\\t\\n\\f\\r ]';

/** A letter's (?i) case orbit, as RE2 folds it. */
function fold(c: string): string {
  if (c === 'k' || c === 'K') return 'kK\u212A';
  if (c === 's' || c === 'S') return 'sS\u017F';
  if (/[a-z]/i.test(c)) return c.toLowerCase() + c.toUpperCase();
  return c === '-' ? '\\-' : c;
}

/** (?i)word: each letter as its case orbit. */
function ci(word: string): string {
  let out = '';
  for (const c of word) out += /[a-z]/i.test(c) ? `[${fold(c)}]` : c;
  return out;
}

/** (?i)[class] for a class of ASCII letters, digits and punctuation. */
function ciClass(members: string): string {
  return `[${members}\u017F\u212A]`;
}

function re(source: string): RegExp {
  return new RegExp(source, 'u');
}

/** Go's Patterns, in scan order. */
export const PATTERNS: readonly Pattern[] = [
  { name: 'polyforge_key', re: re('pf_k1_[A-Za-z0-9]{16,}') },
  { name: 'polyforge_short_key', re: re(`${B}key_[A-Za-z0-9]{12}`) },
  { name: 'pem_private_key', re: re('-----BEGIN [A-Z ]*PRIVATE KEY-----') },
  { name: 'openai_key', re: re('sk-[A-Za-z0-9]{20,}') },
  { name: 'anthropic_key', re: re('sk-ant-[A-Za-z0-9_\\-]{20,}') },
  { name: 'aws_access_key', re: re('AKIA[0-9A-Z]{16}') },
  { name: 'github_token', re: re('gh[pousr]_[A-Za-z0-9]{30,}') },
  { name: 'slack_token', re: re('xox[baprs]-[A-Za-z0-9\\-]{10,}') },
  { name: 'google_api_key', re: re('AIza[0-9A-Za-z_\\-]{35}') },
  { name: 'hex64', re: re(`${B}[0-9a-fA-F]{64}${B}`) },
];

/**
 * The credential shapes mask replaces beside PATTERNS (Go's masks): URL
 * userinfo, an assignment whose name says it holds a credential, the
 * `--password <value>` flag. Values are greedy: over-masking costs only
 * fidelity, under-masking leaks.
 */
const MASKS: readonly (readonly [RegExp, string])[] = [
  // (?i)\b([a-z][a-z0-9+.-]*://)[^/\s@]+@
  [new RegExp(`${B}(${ciClass('a-zA-Z')}${ciClass('a-zA-Z0-9+.\\-')}*://)[^/\\t\\n\\f\\r @]+@`, 'gu'), '$1***@'],
  // (?i)\b([a-z0-9_]*(?:api_key|token|secret|password|passwd)=)\S+
  [
    new RegExp(
      `${B}(${ciClass('a-zA-Z0-9_')}*(?:${['api_key', 'token', 'secret', 'password', 'passwd'].map(ci).join('|')})=)${NS}+`,
      'gu',
    ),
    '$1***',
  ],
  // (?i)(--password\s+)\S+
  [new RegExp(`(--${ci('password')}${S}+)${NS}+`, 'gu'), '$1***'],
];

const GLOBAL = PATTERNS.map((p) => new RegExp(p.re.source, 'gu'));

/** The first matching pattern's name, or null for clean text (Go's Scan). */
export function scan(text: string): string | null {
  for (const p of PATTERNS) if (p.re.test(text)) return p.name;
  return null;
}

/**
 * text with every credential-shaped substring replaced (Go's Mask): the
 * masks' shapes by `***`, then each pattern's by `[masked <name>]`.
 */
export function mask(text: string): string {
  for (const [r, repl] of MASKS) text = text.replace(r, repl);
  PATTERNS.forEach((p, i) => {
    text = text.replace(GLOBAL[i]!, `[masked ${p.name}]`);
  });
  return text;
}
