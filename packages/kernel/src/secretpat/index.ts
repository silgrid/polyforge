// AIHub (Go, internal/common/secretpat) enforces the same list before it stores a message (CORE-422);
// conformance/tables/secretpat-vectors.json pins that both match the same texts. So each expression must match exactly
// what RE2 matches:
// - RE2's \b is ASCII-only; JS's with the `u` and `i` flags also counts U+017F and U+212A as word characters, so it is
//   spelled out as ASCII look-arounds;
// - RE2's \s is [\t\n\f\r ], without \v and Unicode spaces;
// - RE2's (?i)s also matches U+017F and (?i)k U+212A. No `i` flag, which would fold the look-arounds too: each letter's
//   case orbit is listed instead.

export interface Pattern {
  readonly name: string;
  readonly re: RegExp;
}

const W = '[0-9A-Za-z_]';
/** RE2's ASCII word boundary. */
const B = `(?:(?<=${W})(?!${W})|(?<!${W})(?=${W}))`;
/** RE2's \s and its complement. */
const S = '[\\t\\n\\f\\r ]';
const NS = '[^\\t\\n\\f\\r ]';

/** A letter's case orbit, as RE2's (?i) folds it. */
function fold(c: string): string {
  if (c === 'k' || c === 'K') return 'kK\u212A';
  if (c === 's' || c === 'S') return 'sS\u017F';
  if (/[a-z]/i.test(c)) return c.toLowerCase() + c.toUpperCase();
  return c === '-' ? '\\-' : c;
}

function ci(word: string): string {
  let out = '';
  for (const c of word) out += /[a-z]/i.test(c) ? `[${fold(c)}]` : c;
  return out;
}

/** For ASCII letters, digits and punctuation. */
function ciClass(members: string): string {
  return `[${members}\u017F\u212A]`;
}

function re(source: string): RegExp {
  return new RegExp(source, 'u');
}

/** In scan order: the first match names the text. */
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
 * The shapes mask replaces beside PATTERNS: URL userinfo, an assignment whose name says it holds a credential, the
 * `--password <value>` flag. Values are greedy: over-masking costs only fidelity, under-masking leaks.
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

/** MASKS' shapes become `***`, then each pattern's `[masked <name>]`. */
export function mask(text: string): string {
  for (const [r, repl] of MASKS) text = text.replace(r, repl);
  PATTERNS.forEach((p, i) => {
    text = text.replace(GLOBAL[i]!, `[masked ${p.name}]`);
  });
  return text;
}
