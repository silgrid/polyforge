// re2.ts — Go's regexp syntax for the TS pf (polyforge#286 dev.29 B2): the
// error text regexp.Compile answers, and a JS RegExp that finds the same
// leftmost-first match as the Go regexp.
//
// re2CompileError ports regexp/syntax's parser (Go 1.26, parse.go) with the
// Perl flags regexp.Compile uses — its parse stack, literal concatenation,
// alternation factoring, node free list and the size / nesting-depth
// limits — because those limits are computed on the parse tree. Nothing
// after syntax.Parse can fail in regexp.Compile (Simplify and Compile return
// no error), so the parse error is the whole answer. Patterns arrive as JS
// strings; a lone surrogate U+DC80–U+DCFF stands for an invalid UTF-8 byte
// (text.ts's decodeGoString) and any other lone surrogate for U+FFFD (what
// encodeGoString writes for it).
//
// Not modelled (documented deviations of re2CompileError):
//   - the rune-count limit (maxRunes, 32M runes in character classes, which
//     takes over 26 000 \pL classes): a \p{...} table's runes are not
//     counted, since the Unicode tables themselves are not embedded;
//   - a \p{...} class that holds exactly one code point (\p{Zl}, \p{Zp}) is
//     kept as a class where Go turns it into a literal, and classes mixing
//     \p tables compare equal only when built from the same items; both only
//     move the tree shape the size and nesting limits are computed on, never
//     the language matched.
//
// re2ToRegExp builds the JS source (flag `u` only: no `i`, no `m`, no
// `(?i:...)` modifier) from the parse tree after Go's Simplify rules,
// mirroring what Go compiles:
//   - case folding uses Go's own unicode.SimpleFold (GO_TABLES.fold_runs):
//     a folded literal or range becomes its explicit fold orbit, a folded
//     \p{..} table the table plus the runes whose orbit meets it;
//   - `.` is `[^\n]` (`[^]` under (?s)), \A `^`, \z and non-(?m) `$` `$`,
//     (?m)^ `(?<![^\n])`, (?m)$ `(?![^\n])`, \b \B ASCII as in Go, \d \s \w
//     and the POSIX classes as explicit ASCII ranges (\s has no \v);
//   - a negated item under (?i) is complemented after folding as in Go,
//     never JS's complement-then-fold;
//   - x? with an x that can match empty is `(?:x|)` (Go tries x's empty
//     path before skipping, JS's `?` would reject it); x{n,m} with such an x
//     is expanded the way Go's Simplify expands it;
//   - a code point Go can never see (a surrogate) is removed from classes,
//     and a class holding U+FFFD also matches every lone surrogate, as Go
//     matches an invalid byte as U+FFFD;
//   - group names that are not JS identifiers, or repeat, become unnamed
//     groups (the numbering stays Go's).
//
// Unsupported (re2ToRegExp throws "re2ToRegExp: unsupported ..."):
//   - x*, x+ and x{n,} whose x can both match empty and consume text, e.g.
//     (|a)*, (a*)+, (?:a?)*: Go (golang.org/issue/46123) stops after an empty
//     first iteration where JS keeps iterating, and no JS spelling has Go's
//     order. An x that never consumes (an assertion) is supported.
//
// Known deviations of re2ToRegExp:
//   - \p{...} tables are JS's (Node's ICU Unicode version), Go 1.26's are
//     Unicode 15.0.0: code points assigned since differ (folding them uses
//     Go's orbits over JS's table);
//   - on text with invalid UTF-8, a \p{...} class matches an escaped byte
//     the way it matches U+FFFD only through the class-level check, which
//     is exact as long as JS and Go agree on U+FFFD (So, Common);
//   - running time: the match is Go's, the cost is not. Go's engine is
//     linear in the text; JS backtracks, so a pathological pattern such as
//     (?:a|a)*b or (?:a?){500,1000}x can take exponential time.

/** The Unicode data Go 1.26 answers, generated from Go (conformance/go/b2gocompat re2_tables). */
interface GoTables {
  unicode_version: string;
  /** unicode.SimpleFold as runs start, count, stride, delta. */
  fold_runs: number[];
  categories: string[];
  scripts: string[];
  aliases: Record<string, string>;
  fold_categories: string[];
  fold_scripts: string[];
}

// ---------------------------------------------------------------- errors

const ErrInvalidCharClass = 'invalid character class';
const ErrInvalidCharRange = 'invalid character class range';
const ErrInvalidEscape = 'invalid escape sequence';
const ErrInvalidNamedCapture = 'invalid named capture';
const ErrInvalidPerlOp = 'invalid or unsupported Perl syntax';
const ErrInvalidRepeatOp = 'invalid nested repetition operator';
const ErrInvalidRepeatSize = 'invalid repeat count';
const ErrInvalidUTF8 = 'invalid UTF-8';
const ErrMissingBracket = 'missing closing ]';
const ErrMissingParen = 'missing closing )';
const ErrMissingRepeatArgument = 'missing argument to repetition operator';
const ErrTrailingBackslash = 'trailing backslash at end of expression';
const ErrUnexpectedParen = 'unexpected )';
const ErrNestingDepth = 'expression nests too deeply';
const ErrLarge = 'expression too large';
void ErrInvalidCharClass; // POSIX-mode only, unreachable with the Perl flags

class ParseError extends Error {
  code: string;
  expr: string;
  constructor(code: string, expr: string) {
    super('error parsing regexp: ' + code + ': `' + expr + '`');
    this.code = code;
    this.expr = expr;
  }
}

/** The parser's panics: the whole pattern becomes the error's text. */
const LARGE = Symbol('ErrLarge');
const NESTING = Symbol('ErrNestingDepth');

// ---------------------------------------------------------------- flags and ops

const FoldCase = 1;
const Literal = 2;
const ClassNL = 4;
const DotNL = 8;
const OneLine = 16;
const NonGreedy = 32;
const PerlX = 64;
const UnicodeGroups = 128;
const WasDollar = 256;
const Perl = ClassNL | OneLine | PerlX | UnicodeGroups;
void Literal;

const OpNoMatch = 1;
const OpEmptyMatch = 2;
const OpLiteral = 3;
const OpCharClass = 4;
const OpAnyCharNotNL = 5;
const OpAnyChar = 6;
const OpBeginLine = 7;
const OpEndLine = 8;
const OpBeginText = 9;
const OpEndText = 10;
const OpWordBoundary = 11;
const OpNoWordBoundary = 12;
const OpCapture = 13;
const OpStar = 14;
const OpPlus = 15;
const OpQuest = 16;
const OpRepeat = 17;
const OpConcat = 18;
const OpAlternate = 19;
const opPseudo = 128;
const opLeftParen = opPseudo;
const opVerticalBar = opPseudo + 1;

const MaxRune = 0x10ffff;
const maxHeight = 1000;
const maxSize = Math.floor((128 << 20) / 40);
const maxRunes = Math.floor((128 << 20) / 4);
const minFold = 0x0041;
const maxFold = 0x1e943;

/**
 * A \p{...} table inside a character class, kept symbolic: `tab` is the
 * JS property (gc=Lu, sc=Greek, ASCII, Any); `fold` = Go adds the table's
 * fold-equivalent code points; `neg` = the complement (taken after folding).
 * A `not` term is the complement of a class that holds tables.
 */
type Term =
  | { kind: 'tab'; tab: string; neg: boolean; fold: boolean; key: string }
  | { kind: 'not'; rune: number[]; terms: Term[]; key: string };

interface Re {
  op: number;
  flags: number;
  sub: Re[];
  rune: number[];
  terms: Term[];
  min: number;
  max: number;
  cap: number;
  name: string;
}

function blank(op: number): Re {
  return { op, flags: 0, sub: [], rune: [], terms: [], min: 0, max: 0, cap: 0, name: '' };
}

// ---------------------------------------------------------------- Unicode data

let foldMap: Map<number, number> | null = null;

/** unicode.SimpleFold (Unicode 15.0.0, from GO_TABLES). */
function simpleFold(r: number): number {
  if (foldMap === null) {
    foldMap = new Map();
    const runs = GO_TABLES.fold_runs;
    for (let i = 0; i < runs.length; i += 4) {
      const start = runs[i]!;
      const count = runs[i + 1]!;
      const stride = runs[i + 2]!;
      const delta = runs[i + 3]!;
      for (let k = 0; k < count; k++) foldMap.set(start + k * stride, start + k * stride + delta);
    }
  }
  return foldMap.get(r) ?? r;
}

function minFoldRune(r: number): number {
  if (r < minFold || r > maxFold) return r;
  let m = r;
  const r0 = r;
  for (r = simpleFold(r); r !== r0; r = simpleFold(r)) m = Math.min(m, r);
  return m;
}

interface UniTable {
  key: string;
  tab: string;
  sign: number;
  fold: boolean;
}

let uni: { cats: Set<string>; scripts: Set<string>; aliases: Map<string, string>; foldCats: Set<string>; foldScripts: Set<string> } | null = null;

function uniData() {
  if (uni === null) {
    const aliases = new Map<string, string>();
    for (const [name, actual] of Object.entries(GO_TABLES.aliases)) aliases.set(canonicalName(name), actual);
    uni = {
      cats: new Set(GO_TABLES.categories),
      scripts: new Set(GO_TABLES.scripts),
      aliases,
      foldCats: new Set(GO_TABLES.fold_categories),
      foldScripts: new Set(GO_TABLES.fold_scripts),
    };
  }
  return uni;
}

/** regexp/syntax canonicalName: separators _ - space dropped, first letter upper, the rest lower. */
function canonicalName(name: string): string {
  let out = '';
  let first = true;
  for (let i = 0; i < name.length; i++) {
    let c = name[i]!;
    if (c === '_' || c === '-' || c === ' ') continue;
    if (first) {
      if (c >= 'a' && c <= 'z') c = c.toUpperCase();
      first = false;
    } else if (c >= 'A' && c <= 'Z') {
      c = c.toLowerCase();
    }
    out += c;
  }
  return out;
}

/** regexp/syntax unicodeTable: the table a \p name resolves to, null = unknown. */
function unicodeTable(name: string): UniTable | null {
  const d = uniData();
  name = canonicalName(name);
  switch (name) {
    case 'Any':
      return { key: 'Any', tab: 'Any', sign: +1, fold: false };
    case 'Assigned':
      return { key: 'Cn', tab: 'gc=Cn', sign: -1, fold: false };
    case 'Ascii':
      return { key: 'ASCII', tab: 'ASCII', sign: +1, fold: true };
    case 'Lc':
      return { key: 'LC', tab: 'gc=LC', sign: +1, fold: d.foldCats.has('LC') };
  }
  if (d.cats.has(name)) return { key: name, tab: 'gc=' + name, sign: +1, fold: d.foldCats.has(name) };
  if (d.scripts.has(name)) return { key: name, tab: 'sc=' + name, sign: +1, fold: d.foldScripts.has(name) };
  const actual = d.aliases.get(name);
  if (actual !== undefined) return { key: actual, tab: 'gc=' + actual, sign: +1, fold: d.foldCats.has(actual) };
  return null;
}

// ---------------------------------------------------------------- strings as Go sees them

/** Lone surrogates other than the invalid-byte escapes are U+FFFD in Go. */
function normalize(s: string): string {
  return s.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udc7f\udd00-\udfff]/g, '\ufffd');
}

const isBadByte = (c: number): boolean => c >= 0xdc80 && c <= 0xdcff;

/** utf8.DecodeRuneInString + the invalid-UTF-8 error; "" yields RuneError and no error. */
function nextRune(s: string): [number, string] {
  if (s === '') return [0xfffd, ''];
  const c = s.codePointAt(0)!;
  if (isBadByte(c)) throw new ParseError(ErrInvalidUTF8, s);
  return [c, s.slice(c > 0xffff ? 2 : 1)];
}

function checkUTF8(s: string): void {
  for (let i = 0; i < s.length; i++) {
    if (isBadByte(s.charCodeAt(i))) throw new ParseError(ErrInvalidUTF8, s.slice(i));
  }
}

const isalnum = (c: number): boolean => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);

function unhex(c: number): number {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x61 && c <= 0x66) return c - 0x61 + 10;
  if (c >= 0x41 && c <= 0x46) return c - 0x41 + 10;
  return -1;
}

// ---------------------------------------------------------------- character classes (rune pair lists)

function cleanClass(r: number[]): number[] {
  const pairs: [number, number][] = [];
  for (let i = 0; i < r.length; i += 2) pairs.push([r[i]!, r[i + 1]!]);
  pairs.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : b[1] - a[1]));
  const out: number[] = [];
  for (const [lo, hi] of pairs) {
    const w = out.length;
    if (w >= 2 && lo <= out[w - 1]! + 1) {
      if (hi > out[w - 1]!) out[w - 1] = hi;
      continue;
    }
    out.push(lo, hi);
  }
  return out;
}

function appendRange(r: number[], lo: number, hi: number): number[] {
  const n = r.length;
  for (let i = 2; i <= 4; i += 2) {
    if (n >= i) {
      const rlo = r[n - i]!;
      const rhi = r[n - i + 1]!;
      if (lo <= rhi + 1 && rlo <= hi + 1) {
        if (lo < rlo) r[n - i] = lo;
        if (hi > rhi) r[n - i + 1] = hi;
        return r;
      }
    }
  }
  r.push(lo, hi);
  return r;
}

function appendFoldedRange(r: number[], lo: number, hi: number): number[] {
  if (lo <= minFold && hi >= maxFold) return appendRange(r, lo, hi);
  if (hi < minFold || lo > maxFold) return appendRange(r, lo, hi);
  if (lo < minFold) {
    r = appendRange(r, lo, minFold - 1);
    lo = minFold;
  }
  if (hi > maxFold) {
    r = appendRange(r, maxFold + 1, hi);
    hi = maxFold;
  }
  for (let c = lo; c <= hi; c++) {
    r = appendRange(r, c, c);
    for (let f = simpleFold(c); f !== c; f = simpleFold(f)) r = appendRange(r, f, f);
  }
  return r;
}

function appendLiteral(r: number[], x: number, flags: number): number[] {
  return flags & FoldCase ? appendFoldedRange(r, x, x) : appendRange(r, x, x);
}

function appendClass(r: number[], x: number[]): number[] {
  for (let i = 0; i < x.length; i += 2) r = appendRange(r, x[i]!, x[i + 1]!);
  return r;
}

function appendFoldedClass(r: number[], x: number[]): number[] {
  for (let i = 0; i < x.length; i += 2) r = appendFoldedRange(r, x[i]!, x[i + 1]!);
  return r;
}

function appendNegatedClass(r: number[], x: number[]): number[] {
  let nextLo = 0;
  for (let i = 0; i < x.length; i += 2) {
    const lo = x[i]!;
    const hi = x[i + 1]!;
    if (nextLo <= lo - 1) r = appendRange(r, nextLo, lo - 1);
    nextLo = hi + 1;
  }
  if (nextLo <= MaxRune) r = appendRange(r, nextLo, MaxRune);
  return r;
}

function negateClass(r: number[]): number[] {
  const out: number[] = [];
  let nextLo = 0;
  for (let i = 0; i < r.length; i += 2) {
    const lo = r[i]!;
    const hi = r[i + 1]!;
    if (nextLo <= lo - 1) out.push(nextLo, lo - 1);
    nextLo = hi + 1;
  }
  if (nextLo <= MaxRune) out.push(nextLo, MaxRune);
  return out;
}

function inRanges(r: number[], c: number): boolean {
  for (let i = 0; i < r.length; i += 2) if (r[i]! <= c && c <= r[i + 1]!) return true;
  return false;
}

/** A class under construction: concrete ranges plus symbolic \p tables (their union). */
interface ClassBuf {
  rune: number[];
  terms: Term[];
}

function termKeyOf(rune: number[], terms: Term[]): string {
  return rune.join(',') + ';' + terms.map((t) => t.key).join('|');
}

function addTerm(c: ClassBuf, t: Term): void {
  if (c.terms.some((u) => u.key === t.key)) return;
  c.terms.push(t);
  c.terms.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function negateBuf(c: ClassBuf): ClassBuf {
  if (c.terms.length === 0) return { rune: negateClass(c.rune), terms: [] };
  const rune = cleanClass(c.rune);
  return { rune: [], terms: [{ kind: 'not', rune, terms: c.terms, key: '!(' + termKeyOf(rune, c.terms) + ')' }] };
}

/** Whether the JS matcher of a term set matches code point c. */
function termsMatch(terms: Term[], c: number): boolean {
  if (terms.length === 0) return false;
  return new RegExp('^(?:' + emitClassUnion([], terms) + ')$', 'u').test(String.fromCodePoint(c));
}

// ---------------------------------------------------------------- the parser

interface CharGroup {
  sign: number;
  cls: number[];
}

const perlGroup: Record<string, CharGroup> = {
  '\\d': { sign: +1, cls: [0x30, 0x39] },
  '\\D': { sign: -1, cls: [0x30, 0x39] },
  '\\s': { sign: +1, cls: [0x9, 0xa, 0xc, 0xd, 0x20, 0x20] },
  '\\S': { sign: -1, cls: [0x9, 0xa, 0xc, 0xd, 0x20, 0x20] },
  '\\w': { sign: +1, cls: [0x30, 0x39, 0x41, 0x5a, 0x5f, 0x5f, 0x61, 0x7a] },
  '\\W': { sign: -1, cls: [0x30, 0x39, 0x41, 0x5a, 0x5f, 0x5f, 0x61, 0x7a] },
};

const posixClasses: Record<string, number[]> = {
  alnum: [0x30, 0x39, 0x41, 0x5a, 0x61, 0x7a],
  alpha: [0x41, 0x5a, 0x61, 0x7a],
  ascii: [0x0, 0x7f],
  blank: [0x9, 0x9, 0x20, 0x20],
  cntrl: [0x0, 0x1f, 0x7f, 0x7f],
  digit: [0x30, 0x39],
  graph: [0x21, 0x7e],
  lower: [0x61, 0x7a],
  print: [0x20, 0x7e],
  punct: [0x21, 0x2f, 0x3a, 0x40, 0x5b, 0x60, 0x7b, 0x7e],
  space: [0x9, 0xd, 0x20, 0x20],
  upper: [0x41, 0x5a],
  word: [0x30, 0x39, 0x41, 0x5a, 0x5f, 0x5f, 0x61, 0x7a],
  xdigit: [0x30, 0x39, 0x41, 0x46, 0x61, 0x66],
};

function posixGroup(name: string): CharGroup | undefined {
  const m = /^\[:(\^?)([a-z]+):\]$/.exec(name);
  if (m === null || !Object.hasOwn(posixClasses, m[2]!)) return undefined;
  return { sign: m[1] === '^' ? -1 : +1, cls: posixClasses[m[2]!]! };
}

function isCharClass(re: Re): boolean {
  return (re.op === OpLiteral && re.rune.length === 1) || re.op === OpCharClass || re.op === OpAnyCharNotNL || re.op === OpAnyChar;
}

function matchRune(re: Re, r: number): boolean {
  switch (re.op) {
    case OpLiteral:
      return re.rune.length === 1 && re.rune[0] === r;
    case OpCharClass:
      return inRanges(re.rune, r) || termsMatch(re.terms, r);
    case OpAnyCharNotNL:
      return r !== 0x0a;
    case OpAnyChar:
      return true;
  }
  return false;
}

function mergeCharClass(dst: Re, src: Re): void {
  switch (dst.op) {
    case OpAnyChar:
      break;
    case OpAnyCharNotNL:
      if (matchRune(src, 0x0a)) dst.op = OpAnyChar;
      break;
    case OpCharClass:
      if (src.op === OpLiteral) {
        dst.rune = appendLiteral(dst.rune, src.rune[0]!, src.flags);
      } else {
        dst.rune = appendClass(dst.rune, src.rune);
        const buf: ClassBuf = { rune: dst.rune, terms: dst.terms.slice() };
        for (const t of src.terms) addTerm(buf, t);
        dst.terms = buf.terms;
      }
      break;
    case OpLiteral:
      if (src.rune[0] === dst.rune[0] && src.flags === dst.flags) break;
      dst.op = OpCharClass;
      dst.rune = appendLiteral([], dst.rune[0]!, dst.flags);
      dst.rune = appendLiteral(dst.rune, src.rune[0]!, src.flags);
      break;
  }
}

function cleanAlt(re: Re): void {
  if (re.op !== OpCharClass) return;
  re.rune = cleanClass(re.rune);
  const r = re.rune;
  if (r.length === 2 && r[0] === 0 && r[1] === MaxRune) {
    re.rune = [];
    re.terms = [];
    re.op = OpAnyChar;
    return;
  }
  if (r.length === 4 && r[0] === 0 && r[1] === 0x09 && r[2] === 0x0b && r[3] === MaxRune) {
    re.op = termsMatch(re.terms, 0x0a) ? OpAnyChar : OpAnyCharNotNL;
    re.rune = [];
    re.terms = [];
  }
}

function equalRe(x: Re | null, y: Re | null): boolean {
  if (x === null || y === null) return x === y;
  if (x.op !== y.op) return false;
  switch (x.op) {
    case OpEndText:
      if ((x.flags & WasDollar) !== (y.flags & WasDollar)) return false;
      break;
    case OpLiteral:
    case OpCharClass:
      return (x.flags & FoldCase) === (y.flags & FoldCase) && termKeyOf(x.rune, x.terms) === termKeyOf(y.rune, y.terms);
    case OpAlternate:
    case OpConcat:
      return x.sub.length === y.sub.length && x.sub.every((s, i) => equalRe(s, y.sub[i]!));
    case OpStar:
    case OpPlus:
    case OpQuest:
      if ((x.flags & NonGreedy) !== (y.flags & NonGreedy) || !equalRe(x.sub[0]!, y.sub[0]!)) return false;
      break;
    case OpRepeat:
      if ((x.flags & NonGreedy) !== (y.flags & NonGreedy) || x.min !== y.min || x.max !== y.max || !equalRe(x.sub[0]!, y.sub[0]!)) return false;
      break;
    case OpCapture:
      if (x.cap !== y.cap || x.name !== y.name || !equalRe(x.sub[0]!, y.sub[0]!)) return false;
      break;
  }
  return true;
}

function repeatIsValid(re: Re, n: number): boolean {
  if (re.op === OpRepeat) {
    let m = re.max;
    if (m === 0) return true;
    if (m < 0) m = re.min;
    if (m > n) return false;
    if (m > 0) n = Math.trunc(n / m);
  }
  for (const sub of re.sub) if (!repeatIsValid(sub, n)) return false;
  return true;
}

function isValidCaptureName(name: string): boolean {
  if (name === '') return false;
  for (const ch of name) {
    const c = ch.codePointAt(0)!;
    if (c !== 0x5f && !isalnum(c)) return false;
  }
  return true;
}

/** Go's ranges/runes length of a class, a \p table counted as large (only orders merges). */
const runeWeight = (re: Re): number => re.rune.length + re.terms.length * 1000;

class Parser {
  flags: number;
  stack: Re[] = [];
  free: Re[] = [];
  numCap = 0;
  wholeRegexp: string;
  numRegexp = 0;
  numRunes = 0;
  repeats = 0;
  height: Map<Re, number> | null = null;
  size: Map<Re, number> | null = null;

  constructor(flags: number, whole: string) {
    this.flags = flags;
    this.wholeRegexp = whole;
  }

  newRegexp(op: number): Re {
    const re = this.free.pop();
    if (re === undefined) {
      this.numRegexp++;
      return blank(op);
    }
    Object.assign(re, blank(op));
    return re;
  }

  reuse(re: Re): void {
    if (this.height !== null) this.height.delete(re);
    this.free.push(re);
  }

  checkLimits(re: Re): void {
    if (this.numRunes > maxRunes) throw LARGE;
    this.checkSize(re);
    this.checkHeight(re);
  }

  checkSize(re: Re): void {
    if (this.size === null) {
      if (this.repeats === 0) this.repeats = 1;
      if (re.op === OpRepeat) {
        let n = re.max;
        if (n === -1) n = re.min;
        if (n <= 0) n = 1;
        if (n > Math.floor(maxSize / this.repeats)) this.repeats = maxSize;
        else this.repeats *= n;
      }
      if (this.numRegexp < Math.floor(maxSize / this.repeats)) return;
      this.size = new Map();
      for (const r of this.stack) this.checkSize(r);
    }
    if (this.calcSize(re, true) > maxSize) throw LARGE;
  }

  calcSize(re: Re, force: boolean): number {
    const size = this.size!;
    if (!force) {
      const s = size.get(re);
      if (s !== undefined) return s;
    }
    let n = 0;
    switch (re.op) {
      case OpLiteral:
        n = re.rune.length;
        break;
      case OpCapture:
      case OpStar:
        n = 2 + this.calcSize(re.sub[0]!, false);
        break;
      case OpPlus:
      case OpQuest:
        n = 1 + this.calcSize(re.sub[0]!, false);
        break;
      case OpConcat:
        for (const sub of re.sub) n += this.calcSize(sub, false);
        break;
      case OpAlternate:
        for (const sub of re.sub) n += this.calcSize(sub, false);
        if (re.sub.length > 1) n += re.sub.length - 1;
        break;
      case OpRepeat: {
        const sub = this.calcSize(re.sub[0]!, false);
        if (re.max === -1) {
          n = re.min === 0 ? 2 + sub : 1 + re.min * sub;
          break;
        }
        n = re.max * sub + (re.max - re.min);
        break;
      }
    }
    n = Math.max(1, n);
    size.set(re, n);
    return n;
  }

  checkHeight(re: Re): void {
    if (this.numRegexp < maxHeight) return;
    if (this.height === null) {
      this.height = new Map();
      for (const r of this.stack) this.checkHeight(r);
    }
    if (this.calcHeight(re, true) > maxHeight) throw NESTING;
  }

  calcHeight(re: Re, force: boolean): number {
    const height = this.height!;
    if (!force) {
      const h = height.get(re);
      if (h !== undefined) return h;
    }
    let h = 1;
    for (const sub of re.sub) {
      const hsub = this.calcHeight(sub, false);
      if (h < 1 + hsub) h = 1 + hsub;
    }
    height.set(re, h);
    return h;
  }

  push(re: Re): Re | null {
    this.numRunes += re.rune.length;
    const r = re.rune;
    if (re.op === OpCharClass && re.terms.length === 0 && r.length === 2 && r[0] === r[1]) {
      if (this.maybeConcat(r[0]!, this.flags & ~FoldCase)) return null;
      re.op = OpLiteral;
      re.rune = [r[0]!];
      re.flags = this.flags & ~FoldCase;
    } else if (
      re.op === OpCharClass && re.terms.length === 0 &&
      ((r.length === 4 && r[0] === r[1] && r[2] === r[3] && simpleFold(r[0]!) === r[2] && simpleFold(r[2]!) === r[0]) ||
        (r.length === 2 && r[0]! + 1 === r[1] && simpleFold(r[0]!) === r[1] && simpleFold(r[1]!) === r[0]))
    ) {
      if (this.maybeConcat(r[0]!, this.flags | FoldCase)) return null;
      re.op = OpLiteral;
      re.rune = [r[0]!];
      re.flags = this.flags | FoldCase;
    } else {
      this.maybeConcat(-1, 0);
    }
    this.stack.push(re);
    this.checkLimits(re);
    return re;
  }

  maybeConcat(r: number, flags: number): boolean {
    const n = this.stack.length;
    if (n < 2) return false;
    const re1 = this.stack[n - 1]!;
    const re2 = this.stack[n - 2]!;
    if (re1.op !== OpLiteral || re2.op !== OpLiteral || (re1.flags & FoldCase) !== (re2.flags & FoldCase)) return false;
    re2.rune = re2.rune.concat(re1.rune);
    if (r >= 0) {
      re1.rune = [r];
      re1.flags = flags;
      return true;
    }
    this.stack.pop();
    this.reuse(re1);
    return false;
  }

  literal(r: number): void {
    const re = this.newRegexp(OpLiteral);
    re.flags = this.flags;
    if (this.flags & FoldCase) r = minFoldRune(r);
    re.rune = [r];
    this.push(re);
  }

  op(op: number): Re | null {
    const re = this.newRegexp(op);
    re.flags = this.flags;
    return this.push(re);
  }

  repeat(op: number, min: number, max: number, before: string, after: string, lastRepeat: string): string {
    let flags = this.flags;
    if (this.flags & PerlX) {
      if (after.length > 0 && after[0] === '?') {
        after = after.slice(1);
        flags ^= NonGreedy;
      }
      if (lastRepeat !== '') throw new ParseError(ErrInvalidRepeatOp, lastRepeat.slice(0, lastRepeat.length - after.length));
    }
    const n = this.stack.length;
    if (n === 0) throw new ParseError(ErrMissingRepeatArgument, before.slice(0, before.length - after.length));
    const sub = this.stack[n - 1]!;
    if (sub.op >= opPseudo) throw new ParseError(ErrMissingRepeatArgument, before.slice(0, before.length - after.length));
    const re = this.newRegexp(op);
    re.min = min;
    re.max = max;
    re.flags = flags;
    re.sub = [sub];
    this.stack[n - 1] = re;
    this.checkLimits(re);
    if (op === OpRepeat && (min >= 2 || max >= 2) && !repeatIsValid(re, 1000)) {
      throw new ParseError(ErrInvalidRepeatSize, before.slice(0, before.length - after.length));
    }
    return after;
  }

  concat(): Re | null {
    this.maybeConcat(-1, 0);
    let i = this.stack.length;
    while (i > 0 && this.stack[i - 1]!.op < opPseudo) i--;
    const subs = this.stack.slice(i);
    this.stack.length = i;
    if (subs.length === 0) return this.push(this.newRegexp(OpEmptyMatch));
    return this.push(this.collapse(subs, OpConcat));
  }

  alternate(): Re | null {
    let i = this.stack.length;
    while (i > 0 && this.stack[i - 1]!.op < opPseudo) i--;
    const subs = this.stack.slice(i);
    this.stack.length = i;
    if (subs.length > 0) cleanAlt(subs[subs.length - 1]!);
    if (subs.length === 0) return this.push(this.newRegexp(OpNoMatch));
    return this.push(this.collapse(subs, OpAlternate));
  }

  collapse(subs: Re[], op: number): Re {
    if (subs.length === 1) return subs[0]!;
    let re = this.newRegexp(op);
    re.sub = [];
    for (const sub of subs) {
      if (sub.op === op) {
        re.sub.push(...sub.sub);
        this.reuse(sub);
      } else {
        re.sub.push(sub);
      }
    }
    if (op === OpAlternate) {
      re.sub = this.factor(re.sub);
      if (re.sub.length === 1) {
        const old = re;
        re = re.sub[0]!;
        this.reuse(old);
      }
    }
    return re;
  }

  factor(sub: Re[]): Re[] {
    if (sub.length < 2) return sub;
    sub = sub.slice();

    // Round 1: common literal prefixes.
    let str: number[] = [];
    let strflags = 0;
    let start = 0;
    let out: Re[] = [];
    for (let i = 0; i <= sub.length; i++) {
      let istr: number[] = [];
      let iflags = 0;
      if (i < sub.length) {
        [istr, iflags] = leadingString(sub[i]!);
        if (iflags === strflags) {
          let same = 0;
          while (same < str.length && same < istr.length && str[same] === istr[same]) same++;
          if (same > 0) {
            str = str.slice(0, same);
            continue;
          }
        }
      }
      if (i === start) {
        // nothing
      } else if (i === start + 1) {
        out.push(sub[start]!);
      } else {
        const prefix = this.newRegexp(OpLiteral);
        prefix.flags = strflags;
        prefix.rune = str.slice();
        for (let j = start; j < i; j++) {
          sub[j] = this.removeLeadingString(sub[j]!, str.length);
          this.checkLimits(sub[j]!);
        }
        const suffix = this.collapse(sub.slice(start, i), OpAlternate);
        const re = this.newRegexp(OpConcat);
        re.sub = [prefix, suffix];
        out.push(re);
      }
      start = i;
      str = istr;
      strflags = iflags;
    }
    sub = out;

    // Round 2: common simple prefixes (a char class, or a fixed repeat of one).
    start = 0;
    out = [];
    let first: Re | null = null;
    for (let i = 0; i <= sub.length; i++) {
      let ifirst: Re | null = null;
      if (i < sub.length) {
        ifirst = leadingRegexp(sub[i]!);
        if (
          first !== null && equalRe(first, ifirst) &&
          (isCharClass(first) || (first.op === OpRepeat && first.min === first.max && isCharClass(first.sub[0]!)))
        ) {
          continue;
        }
      }
      if (i === start) {
        // nothing
      } else if (i === start + 1) {
        out.push(sub[start]!);
      } else {
        const prefix = first!;
        for (let j = start; j < i; j++) {
          sub[j] = this.removeLeadingRegexp(sub[j]!, j !== start);
          this.checkLimits(sub[j]!);
        }
        const suffix = this.collapse(sub.slice(start, i), OpAlternate);
        const re = this.newRegexp(OpConcat);
        re.sub = [prefix, suffix];
        out.push(re);
      }
      start = i;
      first = ifirst;
    }
    sub = out;

    // Round 3: runs of single literals / classes into one class.
    start = 0;
    out = [];
    for (let i = 0; i <= sub.length; i++) {
      if (i < sub.length && isCharClass(sub[i]!)) continue;
      if (i === start) {
        // nothing
      } else if (i === start + 1) {
        out.push(sub[start]!);
      } else {
        let max = start;
        for (let j = start + 1; j < i; j++) {
          if (sub[max]!.op < sub[j]!.op || (sub[max]!.op === sub[j]!.op && runeWeight(sub[max]!) < runeWeight(sub[j]!))) max = j;
        }
        [sub[start], sub[max]] = [sub[max]!, sub[start]!];
        for (let j = start + 1; j < i; j++) {
          mergeCharClass(sub[start]!, sub[j]!);
          this.reuse(sub[j]!);
        }
        cleanAlt(sub[start]!);
        out.push(sub[start]!);
      }
      if (i < sub.length) out.push(sub[i]!);
      start = i + 1;
    }
    sub = out;

    // Round 4: runs of empty matches into one.
    out = [];
    for (let i = 0; i < sub.length; i++) {
      if (i + 1 < sub.length && sub[i]!.op === OpEmptyMatch && sub[i + 1]!.op === OpEmptyMatch) continue;
      out.push(sub[i]!);
    }
    return out;
  }

  removeLeadingString(re: Re, n: number): Re {
    if (re.op === OpConcat && re.sub.length > 0) {
      const sub = this.removeLeadingString(re.sub[0]!, n);
      re.sub[0] = sub;
      if (sub.op === OpEmptyMatch) {
        this.reuse(sub);
        switch (re.sub.length) {
          case 0:
          case 1:
            re.op = OpEmptyMatch;
            re.sub = [];
            break;
          case 2: {
            const old = re;
            re = re.sub[1]!;
            this.reuse(old);
            break;
          }
          default:
            re.sub = re.sub.slice(1);
        }
      }
      return re;
    }
    if (re.op === OpLiteral) {
      re.rune = re.rune.slice(n);
      if (re.rune.length === 0) re.op = OpEmptyMatch;
    }
    return re;
  }

  removeLeadingRegexp(re: Re, reuse: boolean): Re {
    if (re.op === OpConcat && re.sub.length > 0) {
      if (reuse) this.reuse(re.sub[0]!);
      re.sub = re.sub.slice(1);
      switch (re.sub.length) {
        case 0:
          re.op = OpEmptyMatch;
          re.sub = [];
          break;
        case 1: {
          const old = re;
          re = re.sub[0]!;
          this.reuse(old);
          break;
        }
      }
      return re;
    }
    if (reuse) this.reuse(re);
    return this.newRegexp(OpEmptyMatch);
  }

  parseVerticalBar(): void {
    this.concat();
    if (!this.swapVerticalBar()) this.op(opVerticalBar);
  }

  swapVerticalBar(): boolean {
    const n = this.stack.length;
    if (n >= 3 && this.stack[n - 2]!.op === opVerticalBar && isCharClass(this.stack[n - 1]!) && isCharClass(this.stack[n - 3]!)) {
      let re1 = this.stack[n - 1]!;
      let re3 = this.stack[n - 3]!;
      if (re1.op > re3.op) {
        [re1, re3] = [re3, re1];
        this.stack[n - 3] = re3;
      }
      mergeCharClass(re3, re1);
      this.reuse(re1);
      this.stack.length = n - 1;
      return true;
    }
    if (n >= 2) {
      const re1 = this.stack[n - 1]!;
      const re2 = this.stack[n - 2]!;
      if (re2.op === opVerticalBar) {
        if (n >= 3) cleanAlt(this.stack[n - 3]!);
        this.stack[n - 2] = re1;
        this.stack[n - 1] = re2;
        return true;
      }
    }
    return false;
  }

  parseRightParen(): void {
    this.concat();
    if (this.swapVerticalBar()) this.stack.pop();
    this.alternate();
    const n = this.stack.length;
    if (n < 2) throw new ParseError(ErrUnexpectedParen, this.wholeRegexp);
    const re1 = this.stack[n - 1]!;
    const re2 = this.stack[n - 2]!;
    this.stack.length = n - 2;
    if (re2.op !== opLeftParen) throw new ParseError(ErrUnexpectedParen, this.wholeRegexp);
    this.flags = re2.flags;
    if (re2.cap === 0) {
      this.push(re1);
    } else {
      re2.op = OpCapture;
      re2.sub = [re1];
      this.push(re2);
    }
  }

  parseEscape(s: string): [number, string] {
    let t = s.slice(1);
    if (t === '') throw new ParseError(ErrTrailingBackslash, '');
    let c: number;
    [c, t] = nextRune(t);
    sw: switch (c) {
      case 0x31: case 0x32: case 0x33: case 0x34: case 0x35: case 0x36: case 0x37:
        // a single non-zero digit is a backreference; not supported
        if (t === '' || t[0]! < '0' || t[0]! > '7') break;
      // fallthrough
      case 0x30: {
        let r = c - 0x30;
        for (let i = 1; i < 3; i++) {
          if (t === '' || t[0]! < '0' || t[0]! > '7') break;
          r = r * 8 + t.charCodeAt(0) - 0x30;
          t = t.slice(1);
        }
        return [r, t];
      }
      case 0x78: { // x
        if (t === '') break;
        [c, t] = nextRune(t);
        if (c === 0x7b) {
          let nhex = 0;
          let r = 0;
          for (;;) {
            if (t === '') break sw;
            [c, t] = nextRune(t);
            if (c === 0x7d) break;
            const v = unhex(c);
            if (v < 0) break sw;
            r = r * 16 + v;
            if (r > MaxRune) break sw;
            nhex++;
          }
          if (nhex === 0) break sw;
          return [r, t];
        }
        const x = unhex(c);
        [c, t] = nextRune(t);
        const y = unhex(c);
        if (x < 0 || y < 0) break;
        return [x * 16 + y, t];
      }
      case 0x61: return [0x07, t]; // a
      case 0x66: return [0x0c, t]; // f
      case 0x6e: return [0x0a, t]; // n
      case 0x72: return [0x0d, t]; // r
      case 0x74: return [0x09, t]; // t
      case 0x76: return [0x0b, t]; // v
      default:
        if (c < 0x80 && !isalnum(c)) return [c, t];
    }
    throw new ParseError(ErrInvalidEscape, s.slice(0, s.length - t.length));
  }

  parseClassChar(s: string, wholeClass: string): [number, string] {
    if (s === '') throw new ParseError(ErrMissingBracket, wholeClass);
    if (s[0] === '\\') return this.parseEscape(s);
    return nextRune(s);
  }

  parsePerlClassEscape(s: string, c: ClassBuf): string | null {
    if (!(this.flags & PerlX) || s.length < 2 || s[0] !== '\\') return null;
    const g = perlGroup[s.slice(0, 2)];
    if (g === undefined || !Object.hasOwn(perlGroup, s.slice(0, 2))) return null;
    this.appendGroup(c, g);
    return s.slice(2);
  }

  parseNamedClass(s: string, c: ClassBuf): string | null {
    if (s.length < 2 || s[0] !== '[' || s[1] !== ':') return null;
    let i = s.slice(2).indexOf(':]');
    if (i < 0) return null;
    i += 2;
    const name = s.slice(0, i + 2);
    const g = posixGroup(name);
    if (g === undefined) throw new ParseError(ErrInvalidCharRange, name);
    this.appendGroup(c, g);
    return s.slice(i + 2);
  }

  appendGroup(c: ClassBuf, g: CharGroup): void {
    if (!(this.flags & FoldCase)) {
      c.rune = g.sign < 0 ? appendNegatedClass(c.rune, g.cls) : appendClass(c.rune, g.cls);
    } else {
      const tmp = cleanClass(appendFoldedClass([], g.cls));
      c.rune = g.sign < 0 ? appendNegatedClass(c.rune, tmp) : appendClass(c.rune, tmp);
    }
  }

  parseUnicodeClass(s: string, c: ClassBuf): string | null {
    if (!(this.flags & UnicodeGroups) || s.length < 2 || s[0] !== '\\' || (s[1] !== 'p' && s[1] !== 'P')) return null;
    let sign = s[1] === 'P' ? -1 : +1;
    let t = s.slice(2);
    let ch: number;
    [ch, t] = nextRune(t);
    let seq: string;
    let name: string;
    if (ch !== 0x7b) {
      seq = s.slice(0, s.length - t.length);
      name = seq.slice(2);
    } else {
      const end = s.indexOf('}');
      if (end < 0) {
        checkUTF8(s);
        throw new ParseError(ErrInvalidCharRange, s);
      }
      seq = s.slice(0, end + 1);
      t = s.slice(end + 1);
      name = s.slice(3, end);
      checkUTF8(name);
    }
    if (name !== '' && name[0] === '^') {
      sign = -sign;
      name = name.slice(1);
    }
    const tab = unicodeTable(name);
    if (tab === null) throw new ParseError(ErrInvalidCharRange, seq);
    if (tab.sign < 0) sign = -sign;
    const fold = (this.flags & FoldCase) !== 0 && tab.fold;
    const neg = sign < 0;
    addTerm(c, { kind: 'tab', tab: tab.tab, neg, fold, key: (neg ? '^' : '') + (fold ? 'i:' : '') + tab.key });
    return t;
  }

  parseClass(s: string): string {
    let t = s.slice(1);
    const re = this.newRegexp(OpCharClass);
    re.flags = this.flags;
    let c: ClassBuf = { rune: [], terms: [] };
    let sign = +1;
    if (t !== '' && t[0] === '^') {
      sign = -1;
      t = t.slice(1);
      if (!(this.flags & ClassNL)) c.rune.push(0x0a, 0x0a);
    }
    let first = true;
    while (t === '' || t[0] !== ']' || first) {
      if (t !== '' && t[0] === '-' && !(this.flags & PerlX) && !first && (t.length === 1 || t[1] !== ']')) {
        const [, rest] = nextRune(t.slice(1));
        throw new ParseError(ErrInvalidCharRange, t.slice(0, t.length - rest.length));
      }
      first = false;
      if (t.length > 2 && t[0] === '[' && t[1] === ':') {
        const nt = this.parseNamedClass(t, c);
        if (nt !== null) {
          t = nt;
          continue;
        }
      }
      let nt = this.parseUnicodeClass(t, c);
      if (nt !== null) {
        t = nt;
        continue;
      }
      nt = this.parsePerlClassEscape(t, c);
      if (nt !== null) {
        t = nt;
        continue;
      }
      let rng = t;
      let lo: number;
      [lo, t] = this.parseClassChar(t, s);
      let hi = lo;
      if (t.length >= 2 && t[0] === '-' && t[1] !== ']') {
        t = t.slice(1);
        [hi, t] = this.parseClassChar(t, s);
        if (hi < lo) {
          rng = rng.slice(0, rng.length - t.length);
          throw new ParseError(ErrInvalidCharRange, rng);
        }
      }
      c.rune = this.flags & FoldCase ? appendFoldedRange(c.rune, lo, hi) : appendRange(c.rune, lo, hi);
    }
    t = t.slice(1);
    c.rune = cleanClass(c.rune);
    if (sign < 0) c = negateBuf(c);
    re.rune = c.rune;
    re.terms = c.terms;
    this.push(re);
    return t;
  }

  parsePerlFlags(s: string): string {
    let t = s;
    const startsWithP = t.length > 4 && t[2] === 'P' && t[3] === '<';
    const startsWithName = t.length > 3 && t[2] === '<';
    if (startsWithP || startsWithName) {
      const exprStartPos = startsWithName ? 3 : 4;
      const end = t.indexOf('>');
      if (end < 0) {
        checkUTF8(t);
        throw new ParseError(ErrInvalidNamedCapture, s);
      }
      const capture = t.slice(0, end + 1);
      const name = t.slice(exprStartPos, end);
      checkUTF8(name);
      if (!isValidCaptureName(name)) throw new ParseError(ErrInvalidNamedCapture, capture);
      this.numCap++;
      const re = this.op(opLeftParen)!;
      re.cap = this.numCap;
      re.name = name;
      return t.slice(end + 1);
    }
    t = t.slice(2);
    let flags = this.flags;
    let sign = +1;
    let sawFlag = false;
    loop: while (t !== '') {
      let c: number;
      [c, t] = nextRune(t);
      switch (c) {
        default:
          break loop;
        case 0x69: // i
          flags |= FoldCase;
          sawFlag = true;
          break;
        case 0x6d: // m
          flags &= ~OneLine;
          sawFlag = true;
          break;
        case 0x73: // s
          flags |= DotNL;
          sawFlag = true;
          break;
        case 0x55: // U
          flags |= NonGreedy;
          sawFlag = true;
          break;
        case 0x2d: // -
          if (sign < 0) break loop;
          sign = -1;
          flags = ~flags;
          sawFlag = false;
          break;
        case 0x3a: // :
        case 0x29: // )
          if (sign < 0) {
            if (!sawFlag) break loop;
            flags = ~flags;
          }
          if (c === 0x3a) this.op(opLeftParen);
          this.flags = flags;
          return t;
      }
    }
    throw new ParseError(ErrInvalidPerlOp, s.slice(0, s.length - t.length));
  }
}

function leadingString(re: Re): [number[], number] {
  if (re.op === OpConcat && re.sub.length > 0) re = re.sub[0]!;
  if (re.op !== OpLiteral) return [[], 0];
  return [re.rune, re.flags & FoldCase];
}

function leadingRegexp(re: Re): Re | null {
  if (re.op === OpEmptyMatch) return null;
  if (re.op === OpConcat && re.sub.length > 0) {
    const sub = re.sub[0]!;
    if (sub.op === OpEmptyMatch) return null;
    return sub;
  }
  return re;
}

/** parseRepeat: {min} {min,} {min,max}; null = not a repeat (a literal {). */
function parseRepeat(s: string): { min: number; max: number; rest: string } | null {
  if (s === '' || s[0] !== '{') return null;
  s = s.slice(1);
  let r = parseInt10(s);
  if (r === null) return null;
  let min = r[0];
  let max: number;
  s = r[1];
  if (s === '') return null;
  if (s[0] !== ',') {
    max = min;
  } else {
    s = s.slice(1);
    if (s === '') return null;
    if (s[0] === '}') {
      max = -1;
    } else {
      r = parseInt10(s);
      if (r === null) return null;
      max = r[0];
      s = r[1];
      if (max < 0) min = -1;
    }
  }
  if (s === '' || s[0] !== '}') return null;
  return { min, max, rest: s.slice(1) };
}

function parseInt10(s: string): [number, string] | null {
  if (s === '' || s[0]! < '0' || s[0]! > '9') return null;
  if (s.length >= 2 && s[0] === '0' && s[1]! >= '0' && s[1]! <= '9') return null;
  let i = 0;
  while (i < s.length && s[i]! >= '0' && s[i]! <= '9') i++;
  let n = 0;
  for (let j = 0; j < i; j++) {
    if (n >= 1e8) {
      n = -1;
      break;
    }
    n = n * 10 + s.charCodeAt(j) - 0x30;
  }
  return [n, s.slice(i)];
}

/** syntax.Parse(s, syntax.Perl); throws ParseError. */
function parse(s: string): Re {
  try {
    return parseInner(s);
  } catch (e) {
    if (e === LARGE) throw new ParseError(ErrLarge, s);
    if (e === NESTING) throw new ParseError(ErrNestingDepth, s);
    throw e;
  }
}

function parseInner(s: string): Re {
  const p = new Parser(Perl, s);
  let t = s;
  let lastRepeat = '';
  while (t !== '') {
    let repeat = '';
    bigSwitch: switch (t[0]) {
      default: {
        let c: number;
        [c, t] = nextRune(t);
        p.literal(c);
        break;
      }
      case '(':
        if (p.flags & PerlX && t.length >= 2 && t[1] === '?') {
          t = p.parsePerlFlags(t);
          break;
        }
        p.numCap++;
        p.op(opLeftParen)!.cap = p.numCap;
        t = t.slice(1);
        break;
      case '|':
        p.parseVerticalBar();
        t = t.slice(1);
        break;
      case ')':
        p.parseRightParen();
        t = t.slice(1);
        break;
      case '^':
        p.op(p.flags & OneLine ? OpBeginText : OpBeginLine);
        t = t.slice(1);
        break;
      case '$':
        if (p.flags & OneLine) p.op(OpEndText)!.flags |= WasDollar;
        else p.op(OpEndLine);
        t = t.slice(1);
        break;
      case '.':
        p.op(p.flags & DotNL ? OpAnyChar : OpAnyCharNotNL);
        t = t.slice(1);
        break;
      case '[':
        t = p.parseClass(t);
        break;
      case '*':
      case '+':
      case '?': {
        const before = t;
        const op = t[0] === '*' ? OpStar : t[0] === '+' ? OpPlus : OpQuest;
        t = p.repeat(op, 0, 0, before, t.slice(1), lastRepeat);
        repeat = before;
        break;
      }
      case '{': {
        const before = t;
        const r = parseRepeat(t);
        if (r === null) {
          p.literal(0x7b);
          t = t.slice(1);
          break;
        }
        const { min, max, rest: after } = r;
        if (min < 0 || min > 1000 || max > 1000 || (max >= 0 && min > max)) {
          throw new ParseError(ErrInvalidRepeatSize, before.slice(0, before.length - after.length));
        }
        t = p.repeat(OpRepeat, min, max, before, after, lastRepeat);
        repeat = before;
        break;
      }
      case '\\': {
        if (p.flags & PerlX && t.length >= 2) {
          switch (t[1]) {
            case 'A':
              p.op(OpBeginText);
              t = t.slice(2);
              break bigSwitch;
            case 'b':
              p.op(OpWordBoundary);
              t = t.slice(2);
              break bigSwitch;
            case 'B':
              p.op(OpNoWordBoundary);
              t = t.slice(2);
              break bigSwitch;
            case 'C':
              throw new ParseError(ErrInvalidEscape, t.slice(0, 2));
            case 'Q': {
              let lit: string;
              const k = t.indexOf('\\E', 2);
              if (k < 0) {
                lit = t.slice(2);
                t = '';
              } else {
                lit = t.slice(2, k);
                t = t.slice(k + 2);
              }
              while (lit !== '') {
                let c: number;
                [c, lit] = nextRune(lit);
                p.literal(c);
              }
              break bigSwitch;
            }
            case 'z':
              p.op(OpEndText);
              t = t.slice(2);
              break bigSwitch;
          }
        }
        const re = p.newRegexp(OpCharClass);
        re.flags = p.flags;
        if (t.length >= 2 && (t[1] === 'p' || t[1] === 'P')) {
          const c: ClassBuf = { rune: [], terms: [] };
          const rest = p.parseUnicodeClass(t, c);
          if (rest !== null) {
            re.rune = c.rune;
            re.terms = c.terms;
            t = rest;
            p.push(re);
            break;
          }
        }
        {
          const c: ClassBuf = { rune: [], terms: [] };
          const rest = p.parsePerlClassEscape(t, c);
          if (rest !== null) {
            re.rune = c.rune;
            t = rest;
            p.push(re);
            break;
          }
        }
        p.reuse(re);
        let c: number;
        [c, t] = p.parseEscape(t);
        p.literal(c);
        break;
      }
    }
    lastRepeat = repeat;
  }
  p.concat();
  if (p.swapVerticalBar()) p.stack.pop();
  p.alternate();
  if (p.stack.length !== 1) throw new ParseError(ErrMissingParen, s);
  return p.stack[0]!;
}

// ---------------------------------------------------------------- public: compile error

/** regexp.Compile(pattern)'s err.Error(), or null when it compiles. */
export function re2CompileError(pattern: string): string | null {
  try {
    parse(normalize(pattern));
    return null;
  } catch (e) {
    if (e instanceof ParseError) return e.message;
    throw e;
  }
}

// ---------------------------------------------------------------- simplify (Go's Simplify, repeats kept compact)

function mk(op: number, flags: number, sub: Re[]): Re {
  const re = blank(op);
  re.flags = flags;
  re.sub = sub;
  return re;
}

function simplify1(op: number, flags: number, sub: Re): Re {
  if (sub.op === OpEmptyMatch) return sub;
  if (op === sub.op && (flags & NonGreedy) === (sub.flags & NonGreedy)) return sub;
  return mk(op, flags, [sub]);
}

interface Frag {
  fail: boolean;
  nullable: boolean;
  consumes: boolean;
}

/** The compiled fragment's failure / nullable flags (syntax.compile), plus "some path consumes text". */
function frag(re: Re): Frag {
  switch (re.op) {
    case OpNoMatch:
      return { fail: true, nullable: false, consumes: false };
    case OpEmptyMatch:
      return { fail: false, nullable: true, consumes: false };
    case OpLiteral:
      return re.rune.length === 0 ? { fail: false, nullable: true, consumes: false } : { fail: false, nullable: false, consumes: true };
    case OpCharClass:
    case OpAnyCharNotNL:
    case OpAnyChar:
      return { fail: false, nullable: false, consumes: true };
    case OpBeginLine:
    case OpEndLine:
    case OpBeginText:
    case OpEndText:
    case OpWordBoundary:
    case OpNoWordBoundary:
      return { fail: false, nullable: true, consumes: false };
    case OpCapture:
      return frag(re.sub[0]!);
    case OpStar: {
      const f = frag(re.sub[0]!);
      return { fail: false, nullable: true, consumes: !f.fail && f.consumes };
    }
    case OpPlus:
      return frag(re.sub[0]!);
    case OpQuest: {
      const f = frag(re.sub[0]!);
      return { fail: false, nullable: true, consumes: !f.fail && f.consumes };
    }
    case OpRepeat: {
      const f = frag(re.sub[0]!);
      return { fail: f.fail && re.min > 0, nullable: re.min === 0 || f.nullable, consumes: !f.fail && f.consumes };
    }
    case OpConcat: {
      let fail = false;
      let nullable = true;
      let consumes = false;
      for (const s of re.sub) {
        const f = frag(s);
        fail ||= f.fail;
        nullable &&= f.nullable;
        consumes ||= f.consumes;
      }
      return fail ? { fail: true, nullable: false, consumes: false } : { fail, nullable, consumes };
    }
    case OpAlternate: {
      let fail = true;
      let nullable = false;
      let consumes = false;
      for (const s of re.sub) {
        const f = frag(s);
        if (f.fail) continue;
        fail = false;
        nullable ||= f.nullable;
        consumes ||= f.consumes;
      }
      return { fail, nullable, consumes };
    }
  }
  return { fail: false, nullable: true, consumes: false };
}

/** Go's Simplify, except that x{n,m} with an x that cannot match empty stays a repeat (same match order in JS). */
function simplify(re: Re): Re {
  switch (re.op) {
    case OpCapture: {
      const out = mk(OpCapture, re.flags, [simplify(re.sub[0]!)]);
      out.cap = re.cap;
      out.name = re.name;
      return out;
    }
    case OpConcat:
    case OpAlternate:
      return mk(re.op, re.flags, re.sub.map(simplify));
    case OpStar:
    case OpPlus:
    case OpQuest:
      return simplify1(re.op, re.flags, simplify(re.sub[0]!));
    case OpRepeat: {
      if (re.min === 0 && re.max === 0) return blank(OpEmptyMatch);
      const sub = simplify(re.sub[0]!);
      if (re.max === -1) {
        if (re.min === 0) return simplify1(OpStar, re.flags, sub);
        if (re.min === 1) return simplify1(OpPlus, re.flags, sub);
      } else if (re.min === 1 && re.max === 1) {
        return sub;
      }
      const f = frag(sub);
      if (!f.nullable || f.fail) {
        const out = mk(OpRepeat, re.flags, [sub]);
        out.min = re.min;
        out.max = re.max;
        return out;
      }
      // n copies of x, written x{n}: JS's required iterations have no empty check
      const copies = (n: number): Re[] => {
        if (n === 0) return [];
        if (n === 1) return [sub];
        const out = mk(OpRepeat, re.flags, [sub]);
        out.min = n;
        out.max = n;
        return [out];
      };
      if (re.max === -1) return mk(OpConcat, 0, [...copies(re.min - 1), simplify1(OpPlus, re.flags, sub)]);
      const prefix = copies(re.min);
      if (re.max > re.min) {
        let suffix = simplify1(OpQuest, re.flags, sub);
        for (let i = re.min + 1; i < re.max; i++) suffix = simplify1(OpQuest, re.flags, mk(OpConcat, 0, [sub, suffix]));
        if (prefix.length === 0) return suffix;
        prefix.push(suffix);
      }
      if (prefix.length > 0) return mk(OpConcat, 0, prefix);
      return blank(OpNoMatch);
    }
  }
  return re;
}

// ---------------------------------------------------------------- emit JS

const SURROGATES = '\\u{D800}-\\u{DFFF}';

function hex(c: number): string {
  return '\\u{' + c.toString(16).toUpperCase() + '}';
}

/** A code point outside a class. */
function emitChar(c: number): string {
  if (c >= 0xd800 && c <= 0xdfff) return '[]'; // Go never decodes a surrogate
  if (c === 0xfffd) return '[\\u{FFFD}' + SURROGATES + ']';
  if (isalnum(c) || c === 0x5f) return String.fromCharCode(c);
  if (c >= 0x20 && c < 0x7f) return '^$\\.*+?()[]{}|/'.includes(String.fromCharCode(c)) ? '\\' + String.fromCharCode(c) : String.fromCharCode(c);
  return hex(c);
}

/** A code point inside a class. */
function classChar(c: number): string {
  if (isalnum(c) || c === 0x5f) return String.fromCharCode(c);
  if (c >= 0x20 && c < 0x7f) return '^$\\.*+?()[]{}|/-'.includes(String.fromCharCode(c)) ? '\\' + String.fromCharCode(c) : String.fromCharCode(c);
  return hex(c);
}

/** Class body for Go rune ranges: surrogates dropped, all of them added back when U+FFFD is in. */
function rangesBody(r: number[]): string {
  const rr = cleanClass(r.slice());
  const hasFFFD = inRanges(rr, 0xfffd);
  let out = '';
  const put = (lo: number, hi: number) => {
    if (lo > hi) return;
    out += lo === hi ? classChar(lo) : classChar(lo) + (hi === lo + 1 ? '' : '-') + classChar(hi);
  };
  for (let i = 0; i < rr.length; i += 2) {
    const lo = rr[i]!;
    const hi = rr[i + 1]!;
    if (hi < 0xd800 || lo > 0xdfff) put(lo, hi);
    else {
      put(lo, 0xd7ff);
      put(0xe000, hi);
    }
  }
  if (hasFFFD) out += SURROGATES;
  return out;
}

const foldExtraCache = new Map<string, number[]>();

/**
 * The code points Go's case folding adds to the JS property `tab`: every
 * rune outside it whose SimpleFold orbit meets it (Go's FoldCategory /
 * FoldScript, computed from Go's orbits over JS's property).
 */
function foldExtra(tab: string): number[] {
  let extra = foldExtraCache.get(tab);
  if (extra === undefined) {
    simpleFold(0);
    const rx = new RegExp('^\\p{' + tab + '}$', 'u');
    const has = (c: number) => rx.test(String.fromCodePoint(c));
    extra = [];
    for (const c of [...foldMap!.keys()].sort((a, b) => a - b)) {
      if (has(c)) continue;
      for (let f = simpleFold(c); f !== c; f = simpleFold(f)) {
        if (has(f)) {
          extra.push(c, c);
          break;
        }
      }
    }
    foldExtraCache.set(tab, extra);
  }
  return extra;
}

/** JS for one term: a class-embeddable body, or a standalone single-character matcher. */
function emitTerm(t: Term): { body?: string; atom?: string } {
  if (t.kind === 'tab') {
    if (!t.fold) return { body: (t.neg ? '\\P{' : '\\p{') + t.tab + '}' };
    // folded: the table plus its fold-equivalents; negated after folding, as Go does
    const body = '\\p{' + t.tab + '}' + rangesBody(foldExtra(t.tab));
    return t.neg ? { atom: '[^' + body + ']' } : { body };
  }
  const inner = t.terms.map(emitTerm);
  if (inner.every((e) => e.body !== undefined)) {
    return { atom: '[^' + rangesBody(t.rune) + inner.map((e) => e.body!).join('') + ']' };
  }
  return { atom: '(?:(?!' + emitClassUnion(t.rune, t.terms) + ')[^])' };
}

/** The union of Go ranges and terms as one single-character matcher. */
function emitClassUnion(r: number[], terms: Term[]): string {
  let body = rangesBody(r);
  const atoms: string[] = [];
  for (const t of terms) {
    const e = emitTerm(t);
    if (e.body !== undefined) body += e.body;
    else atoms.push(e.atom!);
  }
  if (atoms.length === 0) return '[' + body + ']';
  if (body !== '') atoms.unshift('[' + body + ']');
  return atoms.length === 1 ? atoms[0]! : '(?:' + atoms.join('|') + ')';
}

/** A Go character class (ranges + \p terms) as a JS single-character matcher. */
function emitClass(r: number[], terms: Term[]): string {
  const m = emitClassUnion(r, terms);
  if (terms.length === 0) return m;
  // Go matches an invalid byte as U+FFFD and never sees a surrogate.
  const rx = new RegExp('^(?:' + m + ')$', 'u');
  const hasSur = rx.test('\ud800');
  const hasFFFD = rx.test('\ufffd');
  if (hasSur === hasFFFD) return m;
  if (hasSur) return '(?:(?![' + SURROGATES + '])' + m + ')';
  return '(?:' + m + '|[' + SURROGATES + '])';
}

function emitLiteralRune(c: number, flags: number): string {
  if (!(flags & FoldCase)) return emitChar(c);
  const orbit = [c];
  for (let f = simpleFold(c); f !== c; f = simpleFold(f)) orbit.push(f);
  if (orbit.length === 1) return emitChar(c);
  const r: number[] = [];
  for (const o of orbit) r.push(o, o);
  return emitClass(r, []);
}

function group(s: string): string {
  return '(?:' + s + ')';
}

class Emitter {
  names = new Map<string, number>();
  pattern: string;

  constructor(pattern: string) {
    this.pattern = pattern;
  }

  unsupported(what: string): never {
    throw new Error('re2ToRegExp: unsupported ' + what + ': `' + this.pattern + '`');
  }

  countNames(re: Re): void {
    if (re.op === OpCapture && re.name !== '') this.names.set(re.name, (this.names.get(re.name) ?? 0) + 1);
    for (const s of re.sub) this.countNames(s);
  }

  emit(re: Re): string {
    switch (re.op) {
      case OpNoMatch:
        return '[]';
      case OpEmptyMatch:
        return '(?:)';
      case OpLiteral:
        return re.rune.length === 0 ? '(?:)' : re.rune.map((c) => emitLiteralRune(c, re.flags)).join('');
      case OpCharClass:
        return emitClass(re.rune, re.terms);
      case OpAnyCharNotNL:
        return '[^\\n]';
      case OpAnyChar:
        return '[^]';
      case OpBeginLine:
        return '(?<![^\\n])';
      case OpEndLine:
        return '(?![^\\n])';
      case OpBeginText:
        return '^';
      case OpEndText:
        return '$';
      case OpWordBoundary:
        return '\\b';
      case OpNoWordBoundary:
        return '\\B';
      case OpCapture: {
        const named = re.name !== '' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(re.name) && this.names.get(re.name) === 1;
        return (named ? '(?<' + re.name + '>' : '(') + this.emit(re.sub[0]!) + ')';
      }
      case OpStar:
      case OpPlus:
      case OpQuest:
      case OpRepeat:
        return this.emitRepeat(re);
      case OpConcat:
        return re.sub.length === 0 ? '(?:)' : re.sub.map((s) => this.emit(s)).join('');
      case OpAlternate:
        return group(re.sub.map((s) => this.emit(s)).join('|'));
    }
    return this.unsupported('node');
  }

  emitRepeat(re: Re): string {
    const sub = re.sub[0]!;
    const x = this.emit(sub);
    const f = frag(sub);
    const lazy = (re.flags & NonGreedy) !== 0;
    const q = lazy ? '?' : '';
    const loopsEmpty = !f.fail && f.nullable && f.consumes;
    switch (re.op) {
      case OpStar:
        if (loopsEmpty) this.unsupported('star over an expression that can match empty');
        if (!f.fail && f.nullable) return lazy ? group('|' + x) : group(x + '|');
        return group(x) + '*' + q;
      case OpPlus:
        if (loopsEmpty) this.unsupported('plus over an expression that can match empty');
        if (!f.fail && f.nullable) return group(x);
        return group(x) + '+' + q;
      case OpQuest:
        if (!f.fail && f.nullable) return lazy ? group('|' + x) : group(x + '|');
        return group(x) + '?' + q;
      default: {
        // OpRepeat left by simplify: x cannot match empty, or min == max
        const n = re.max === -1 ? '{' + re.min + ',}' : re.min === re.max ? '{' + re.min + '}' : '{' + re.min + ',' + re.max + '}';
        return group(x) + n + q;
      }
    }
  }
}

/**
 * A JS RegExp (flag u) whose first match (exec, lastIndex 0) is Go's
 * FindStringIndex for the same pattern and text. Throws an Error with
 * regexp.Compile's error text for an invalid pattern, and an Error starting
 * "re2ToRegExp: unsupported" for the constructs listed at the top.
 */
export function re2ToRegExp(pattern: string): RegExp {
  const re = parse(normalize(pattern));
  const em = new Emitter(pattern);
  const s = simplify(re);
  em.countNames(s);
  return new RegExp(em.emit(s), 'u');
}

// ---------------------------------------------------------------- generated data
// GO_TABLES is conformance/tables/b2-gocompat-vectors.json's re2_tables
// (written by Go 1.26, conformance/go/b2gocompat); the TS test checks the
// copy is current. Keep it on one line.
const GO_TABLES: GoTables = {"unicode_version":"15.0.0","fold_runs":[65,26,1,32,97,10,1,-32,107,1,1,8383,108,7,1,-32,115,1,1,268,116,7,1,-32,181,1,1,743,192,23,1,32,216,7,1,32,223,1,1,7615,224,5,1,-32,229,1,1,8262,230,17,1,-32,248,7,1,-32,255,1,1,121,256,1,1,1,257,1,1,-1,258,1,1,1,259,1,1,-1,260,1,1,1,261,1,1,-1,262,1,1,1,263,1,1,-1,264,1,1,1,265,1,1,-1,266,1,1,1,267,1,1,-1,268,1,1,1,269,1,1,-1,270,1,1,1,271,1,1,-1,272,1,1,1,273,1,1,-1,274,1,1,1,275,1,1,-1,276,1,1,1,277,1,1,-1,278,1,1,1,279,1,1,-1,280,1,1,1,281,1,1,-1,282,1,1,1,283,1,1,-1,284,1,1,1,285,1,1,-1,286,1,1,1,287,1,1,-1,288,1,1,1,289,1,1,-1,290,1,1,1,291,1,1,-1,292,1,1,1,293,1,1,-1,294,1,1,1,295,1,1,-1,296,1,1,1,297,1,1,-1,298,1,1,1,299,1,1,-1,300,1,1,1,301,1,1,-1,302,1,1,1,303,1,1,-1,306,1,1,1,307,1,1,-1,308,1,1,1,309,1,1,-1,310,1,1,1,311,1,1,-1,313,1,1,1,314,1,1,-1,315,1,1,1,316,1,1,-1,317,1,1,1,318,1,1,-1,319,1,1,1,320,1,1,-1,321,1,1,1,322,1,1,-1,323,1,1,1,324,1,1,-1,325,1,1,1,326,1,1,-1,327,1,1,1,328,1,1,-1,330,1,1,1,331,1,1,-1,332,1,1,1,333,1,1,-1,334,1,1,1,335,1,1,-1,336,1,1,1,337,1,1,-1,338,1,1,1,339,1,1,-1,340,1,1,1,341,1,1,-1,342,1,1,1,343,1,1,-1,344,1,1,1,345,1,1,-1,346,1,1,1,347,1,1,-1,348,1,1,1,349,1,1,-1,350,1,1,1,351,1,1,-1,352,1,1,1,353,1,1,-1,354,1,1,1,355,1,1,-1,356,1,1,1,357,1,1,-1,358,1,1,1,359,1,1,-1,360,1,1,1,361,1,1,-1,362,1,1,1,363,1,1,-1,364,1,1,1,365,1,1,-1,366,1,1,1,367,1,1,-1,368,1,1,1,369,1,1,-1,370,1,1,1,371,1,1,-1,372,1,1,1,373,1,1,-1,374,1,1,1,375,1,1,-1,376,1,1,-121,377,1,1,1,378,1,1,-1,379,1,1,1,380,1,1,-1,381,1,1,1,382,1,1,-1,383,1,1,-300,384,1,1,195,385,1,1,210,386,1,1,1,387,1,1,-1,388,1,1,1,389,1,1,-1,390,1,1,206,391,1,1,1,392,1,1,-1,393,2,1,205,395,1,1,1,396,1,1,-1,398,1,1,79,399,1,1,202,400,1,1,203,401,1,1,1,402,1,1,-1,403,1,1,205,404,1,1,207,405,1,1,97,406,1,1,211,407,1,1,209,408,1,1,1,409,1,1,-1,410,1,1,163,412,1,1,211,413,1,1,213,414,1,1,130,415,1,1,214,416,1,1,1,417,1,1,-1,418,1,1,1,419,1,1,-1,420,1,1,1,421,1,1,-1,422,1,1,218,423,1,1,1,424,1,1,-1,425,1,1,218,428,1,1,1,429,1,1,-1,430,1,1,218,431,1,1,1,432,1,1,-1,433,2,1,217,435,1,1,1,436,1,1,-1,437,1,1,1,438,1,1,-1,439,1,1,219,440,1,1,1,441,1,1,-1,444,1,1,1,445,1,1,-1,447,1,1,56,452,2,1,1,454,1,1,-2,455,2,1,1,457,1,1,-2,458,2,1,1,460,1,1,-2,461,1,1,1,462,1,1,-1,463,1,1,1,464,1,1,-1,465,1,1,1,466,1,1,-1,467,1,1,1,468,1,1,-1,469,1,1,1,470,1,1,-1,471,1,1,1,472,1,1,-1,473,1,1,1,474,1,1,-1,475,1,1,1,476,1,1,-1,477,1,1,-79,478,1,1,1,479,1,1,-1,480,1,1,1,481,1,1,-1,482,1,1,1,483,1,1,-1,484,1,1,1,485,1,1,-1,486,1,1,1,487,1,1,-1,488,1,1,1,489,1,1,-1,490,1,1,1,491,1,1,-1,492,1,1,1,493,1,1,-1,494,1,1,1,495,1,1,-1,497,2,1,1,499,1,1,-2,500,1,1,1,501,1,1,-1,502,1,1,-97,503,1,1,-56,504,1,1,1,505,1,1,-1,506,1,1,1,507,1,1,-1,508,1,1,1,509,1,1,-1,510,1,1,1,511,1,1,-1,512,1,1,1,513,1,1,-1,514,1,1,1,515,1,1,-1,516,1,1,1,517,1,1,-1,518,1,1,1,519,1,1,-1,520,1,1,1,521,1,1,-1,522,1,1,1,523,1,1,-1,524,1,1,1,525,1,1,-1,526,1,1,1,527,1,1,-1,528,1,1,1,529,1,1,-1,530,1,1,1,531,1,1,-1,532,1,1,1,533,1,1,-1,534,1,1,1,535,1,1,-1,536,1,1,1,537,1,1,-1,538,1,1,1,539,1,1,-1,540,1,1,1,541,1,1,-1,542,1,1,1,543,1,1,-1,544,1,1,-130,546,1,1,1,547,1,1,-1,548,1,1,1,549,1,1,-1,550,1,1,1,551,1,1,-1,552,1,1,1,553,1,1,-1,554,1,1,1,555,1,1,-1,556,1,1,1,557,1,1,-1,558,1,1,1,559,1,1,-1,560,1,1,1,561,1,1,-1,562,1,1,1,563,1,1,-1,570,1,1,10795,571,1,1,1,572,1,1,-1,573,1,1,-163,574,1,1,10792,575,2,1,10815,577,1,1,1,578,1,1,-1,579,1,1,-195,580,1,1,69,581,1,1,71,582,1,1,1,583,1,1,-1,584,1,1,1,585,1,1,-1,586,1,1,1,587,1,1,-1,588,1,1,1,589,1,1,-1,590,1,1,1,591,1,1,-1,592,1,1,10783,593,1,1,10780,594,1,1,10782,595,1,1,-210,596,1,1,-206,598,2,1,-205,601,1,1,-202,603,1,1,-203,604,1,1,42319,608,1,1,-205,609,1,1,42315,611,1,1,-207,613,1,1,42280,614,1,1,42308,616,1,1,-209,617,1,1,-211,618,1,1,42308,619,1,1,10743,620,1,1,42305,623,1,1,-211,625,1,1,10749,626,1,1,-213,629,1,1,-214,637,1,1,10727,640,1,1,-218,642,1,1,42307,643,1,1,-218,647,1,1,42282,648,1,1,-218,649,1,1,-69,650,2,1,-217,652,1,1,-71,658,1,1,-219,669,1,1,42261,670,1,1,42258,837,1,1,84,880,1,1,1,881,1,1,-1,882,1,1,1,883,1,1,-1,886,1,1,1,887,1,1,-1,891,3,1,130,895,1,1,116,902,1,1,38,904,3,1,37,908,1,1,64,910,2,1,63,913,17,1,32,931,1,1,31,932,8,1,32,940,1,1,-38,941,3,1,-37,945,1,1,-32,946,1,1,30,947,2,1,-32,949,1,1,64,950,2,1,-32,952,1,1,25,953,1,1,7173,954,1,1,54,955,1,1,-32,956,1,1,-775,957,3,1,-32,960,1,1,22,961,1,1,48,962,1,1,1,963,3,1,-32,966,1,1,15,967,2,1,-32,969,1,1,7517,970,2,1,-32,972,1,1,-64,973,2,1,-63,975,1,1,8,976,1,1,-62,977,1,1,35,981,1,1,-47,982,1,1,-54,983,1,1,-8,984,1,1,1,985,1,1,-1,986,1,1,1,987,1,1,-1,988,1,1,1,989,1,1,-1,990,1,1,1,991,1,1,-1,992,1,1,1,993,1,1,-1,994,1,1,1,995,1,1,-1,996,1,1,1,997,1,1,-1,998,1,1,1,999,1,1,-1,1000,1,1,1,1001,1,1,-1,1002,1,1,1,1003,1,1,-1,1004,1,1,1,1005,1,1,-1,1006,1,1,1,1007,1,1,-1,1008,1,1,-86,1009,1,1,-80,1010,1,1,7,1011,1,1,-116,1012,1,1,-92,1013,1,1,-96,1015,1,1,1,1016,1,1,-1,1017,1,1,-7,1018,1,1,1,1019,1,1,-1,1021,3,1,-130,1024,16,1,80,1040,32,1,32,1072,2,1,-32,1074,1,1,6222,1075,1,1,-32,1076,1,1,6221,1077,9,1,-32,1086,1,1,6212,1087,2,1,-32,1089,2,1,6210,1091,7,1,-32,1098,1,1,6204,1099,5,1,-32,1104,16,1,-80,1120,1,1,1,1121,1,1,-1,1122,1,1,1,1123,1,1,6180,1124,1,1,1,1125,1,1,-1,1126,1,1,1,1127,1,1,-1,1128,1,1,1,1129,1,1,-1,1130,1,1,1,1131,1,1,-1,1132,1,1,1,1133,1,1,-1,1134,1,1,1,1135,1,1,-1,1136,1,1,1,1137,1,1,-1,1138,1,1,1,1139,1,1,-1,1140,1,1,1,1141,1,1,-1,1142,1,1,1,1143,1,1,-1,1144,1,1,1,1145,1,1,-1,1146,1,1,1,1147,1,1,-1,1148,1,1,1,1149,1,1,-1,1150,1,1,1,1151,1,1,-1,1152,1,1,1,1153,1,1,-1,1162,1,1,1,1163,1,1,-1,1164,1,1,1,1165,1,1,-1,1166,1,1,1,1167,1,1,-1,1168,1,1,1,1169,1,1,-1,1170,1,1,1,1171,1,1,-1,1172,1,1,1,1173,1,1,-1,1174,1,1,1,1175,1,1,-1,1176,1,1,1,1177,1,1,-1,1178,1,1,1,1179,1,1,-1,1180,1,1,1,1181,1,1,-1,1182,1,1,1,1183,1,1,-1,1184,1,1,1,1185,1,1,-1,1186,1,1,1,1187,1,1,-1,1188,1,1,1,1189,1,1,-1,1190,1,1,1,1191,1,1,-1,1192,1,1,1,1193,1,1,-1,1194,1,1,1,1195,1,1,-1,1196,1,1,1,1197,1,1,-1,1198,1,1,1,1199,1,1,-1,1200,1,1,1,1201,1,1,-1,1202,1,1,1,1203,1,1,-1,1204,1,1,1,1205,1,1,-1,1206,1,1,1,1207,1,1,-1,1208,1,1,1,1209,1,1,-1,1210,1,1,1,1211,1,1,-1,1212,1,1,1,1213,1,1,-1,1214,1,1,1,1215,1,1,-1,1216,1,1,15,1217,1,1,1,1218,1,1,-1,1219,1,1,1,1220,1,1,-1,1221,1,1,1,1222,1,1,-1,1223,1,1,1,1224,1,1,-1,1225,1,1,1,1226,1,1,-1,1227,1,1,1,1228,1,1,-1,1229,1,1,1,1230,1,1,-1,1231,1,1,-15,1232,1,1,1,1233,1,1,-1,1234,1,1,1,1235,1,1,-1,1236,1,1,1,1237,1,1,-1,1238,1,1,1,1239,1,1,-1,1240,1,1,1,1241,1,1,-1,1242,1,1,1,1243,1,1,-1,1244,1,1,1,1245,1,1,-1,1246,1,1,1,1247,1,1,-1,1248,1,1,1,1249,1,1,-1,1250,1,1,1,1251,1,1,-1,1252,1,1,1,1253,1,1,-1,1254,1,1,1,1255,1,1,-1,1256,1,1,1,1257,1,1,-1,1258,1,1,1,1259,1,1,-1,1260,1,1,1,1261,1,1,-1,1262,1,1,1,1263,1,1,-1,1264,1,1,1,1265,1,1,-1,1266,1,1,1,1267,1,1,-1,1268,1,1,1,1269,1,1,-1,1270,1,1,1,1271,1,1,-1,1272,1,1,1,1273,1,1,-1,1274,1,1,1,1275,1,1,-1,1276,1,1,1,1277,1,1,-1,1278,1,1,1,1279,1,1,-1,1280,1,1,1,1281,1,1,-1,1282,1,1,1,1283,1,1,-1,1284,1,1,1,1285,1,1,-1,1286,1,1,1,1287,1,1,-1,1288,1,1,1,1289,1,1,-1,1290,1,1,1,1291,1,1,-1,1292,1,1,1,1293,1,1,-1,1294,1,1,1,1295,1,1,-1,1296,1,1,1,1297,1,1,-1,1298,1,1,1,1299,1,1,-1,1300,1,1,1,1301,1,1,-1,1302,1,1,1,1303,1,1,-1,1304,1,1,1,1305,1,1,-1,1306,1,1,1,1307,1,1,-1,1308,1,1,1,1309,1,1,-1,1310,1,1,1,1311,1,1,-1,1312,1,1,1,1313,1,1,-1,1314,1,1,1,1315,1,1,-1,1316,1,1,1,1317,1,1,-1,1318,1,1,1,1319,1,1,-1,1320,1,1,1,1321,1,1,-1,1322,1,1,1,1323,1,1,-1,1324,1,1,1,1325,1,1,-1,1326,1,1,1,1327,1,1,-1,1329,38,1,48,1377,38,1,-48,4256,38,1,7264,4295,1,1,7264,4301,1,1,7264,4304,43,1,3008,4349,3,1,3008,5024,80,1,38864,5104,6,1,8,5112,6,1,-8,7296,1,1,-6254,7297,1,1,-6253,7298,1,1,-6244,7299,1,1,-6242,7300,1,1,1,7301,1,1,-6243,7302,1,1,-6236,7303,1,1,-6181,7304,1,1,35266,7312,43,1,-3008,7357,3,1,-3008,7545,1,1,35332,7549,1,1,3814,7566,1,1,35384,7680,1,1,1,7681,1,1,-1,7682,1,1,1,7683,1,1,-1,7684,1,1,1,7685,1,1,-1,7686,1,1,1,7687,1,1,-1,7688,1,1,1,7689,1,1,-1,7690,1,1,1,7691,1,1,-1,7692,1,1,1,7693,1,1,-1,7694,1,1,1,7695,1,1,-1,7696,1,1,1,7697,1,1,-1,7698,1,1,1,7699,1,1,-1,7700,1,1,1,7701,1,1,-1,7702,1,1,1,7703,1,1,-1,7704,1,1,1,7705,1,1,-1,7706,1,1,1,7707,1,1,-1,7708,1,1,1,7709,1,1,-1,7710,1,1,1,7711,1,1,-1,7712,1,1,1,7713,1,1,-1,7714,1,1,1,7715,1,1,-1,7716,1,1,1,7717,1,1,-1,7718,1,1,1,7719,1,1,-1,7720,1,1,1,7721,1,1,-1,7722,1,1,1,7723,1,1,-1,7724,1,1,1,7725,1,1,-1,7726,1,1,1,7727,1,1,-1,7728,1,1,1,7729,1,1,-1,7730,1,1,1,7731,1,1,-1,7732,1,1,1,7733,1,1,-1,7734,1,1,1,7735,1,1,-1,7736,1,1,1,7737,1,1,-1,7738,1,1,1,7739,1,1,-1,7740,1,1,1,7741,1,1,-1,7742,1,1,1,7743,1,1,-1,7744,1,1,1,7745,1,1,-1,7746,1,1,1,7747,1,1,-1,7748,1,1,1,7749,1,1,-1,7750,1,1,1,7751,1,1,-1,7752,1,1,1,7753,1,1,-1,7754,1,1,1,7755,1,1,-1,7756,1,1,1,7757,1,1,-1,7758,1,1,1,7759,1,1,-1,7760,1,1,1,7761,1,1,-1,7762,1,1,1,7763,1,1,-1,7764,1,1,1,7765,1,1,-1,7766,1,1,1,7767,1,1,-1,7768,1,1,1,7769,1,1,-1,7770,1,1,1,7771,1,1,-1,7772,1,1,1,7773,1,1,-1,7774,1,1,1,7775,1,1,-1,7776,1,1,1,7777,1,1,58,7778,1,1,1,7779,1,1,-1,7780,1,1,1,7781,1,1,-1,7782,1,1,1,7783,1,1,-1,7784,1,1,1,7785,1,1,-1,7786,1,1,1,7787,1,1,-1,7788,1,1,1,7789,1,1,-1,7790,1,1,1,7791,1,1,-1,7792,1,1,1,7793,1,1,-1,7794,1,1,1,7795,1,1,-1,7796,1,1,1,7797,1,1,-1,7798,1,1,1,7799,1,1,-1,7800,1,1,1,7801,1,1,-1,7802,1,1,1,7803,1,1,-1,7804,1,1,1,7805,1,1,-1,7806,1,1,1,7807,1,1,-1,7808,1,1,1,7809,1,1,-1,7810,1,1,1,7811,1,1,-1,7812,1,1,1,7813,1,1,-1,7814,1,1,1,7815,1,1,-1,7816,1,1,1,7817,1,1,-1,7818,1,1,1,7819,1,1,-1,7820,1,1,1,7821,1,1,-1,7822,1,1,1,7823,1,1,-1,7824,1,1,1,7825,1,1,-1,7826,1,1,1,7827,1,1,-1,7828,1,1,1,7829,1,1,-1,7835,1,1,-59,7838,1,1,-7615,7840,1,1,1,7841,1,1,-1,7842,1,1,1,7843,1,1,-1,7844,1,1,1,7845,1,1,-1,7846,1,1,1,7847,1,1,-1,7848,1,1,1,7849,1,1,-1,7850,1,1,1,7851,1,1,-1,7852,1,1,1,7853,1,1,-1,7854,1,1,1,7855,1,1,-1,7856,1,1,1,7857,1,1,-1,7858,1,1,1,7859,1,1,-1,7860,1,1,1,7861,1,1,-1,7862,1,1,1,7863,1,1,-1,7864,1,1,1,7865,1,1,-1,7866,1,1,1,7867,1,1,-1,7868,1,1,1,7869,1,1,-1,7870,1,1,1,7871,1,1,-1,7872,1,1,1,7873,1,1,-1,7874,1,1,1,7875,1,1,-1,7876,1,1,1,7877,1,1,-1,7878,1,1,1,7879,1,1,-1,7880,1,1,1,7881,1,1,-1,7882,1,1,1,7883,1,1,-1,7884,1,1,1,7885,1,1,-1,7886,1,1,1,7887,1,1,-1,7888,1,1,1,7889,1,1,-1,7890,1,1,1,7891,1,1,-1,7892,1,1,1,7893,1,1,-1,7894,1,1,1,7895,1,1,-1,7896,1,1,1,7897,1,1,-1,7898,1,1,1,7899,1,1,-1,7900,1,1,1,7901,1,1,-1,7902,1,1,1,7903,1,1,-1,7904,1,1,1,7905,1,1,-1,7906,1,1,1,7907,1,1,-1,7908,1,1,1,7909,1,1,-1,7910,1,1,1,7911,1,1,-1,7912,1,1,1,7913,1,1,-1,7914,1,1,1,7915,1,1,-1,7916,1,1,1,7917,1,1,-1,7918,1,1,1,7919,1,1,-1,7920,1,1,1,7921,1,1,-1,7922,1,1,1,7923,1,1,-1,7924,1,1,1,7925,1,1,-1,7926,1,1,1,7927,1,1,-1,7928,1,1,1,7929,1,1,-1,7930,1,1,1,7931,1,1,-1,7932,1,1,1,7933,1,1,-1,7934,1,1,1,7935,1,1,-1,7936,8,1,8,7944,8,1,-8,7952,6,1,8,7960,6,1,-8,7968,8,1,8,7976,8,1,-8,7984,8,1,8,7992,8,1,-8,8000,6,1,8,8008,6,1,-8,8017,4,2,8,8025,4,2,-8,8032,8,1,8,8040,8,1,-8,8048,2,1,74,8050,4,1,86,8054,2,1,100,8056,2,1,128,8058,2,1,112,8060,2,1,126,8064,8,1,8,8072,8,1,-8,8080,8,1,8,8088,8,1,-8,8096,8,1,8,8104,8,1,-8,8112,2,1,8,8115,1,1,9,8120,2,1,-8,8122,2,1,-74,8124,1,1,-9,8126,1,1,-7289,8131,1,1,9,8136,4,1,-86,8140,1,1,-9,8144,2,1,8,8152,2,1,-8,8154,2,1,-100,8160,2,1,8,8165,1,1,7,8168,2,1,-8,8170,2,1,-112,8172,1,1,-7,8179,1,1,9,8184,2,1,-128,8186,2,1,-126,8188,1,1,-9,8486,1,1,-7549,8490,1,1,-8415,8491,1,1,-8294,8498,1,1,28,8526,1,1,-28,8544,16,1,16,8560,16,1,-16,8579,1,1,1,8580,1,1,-1,9398,26,1,26,9424,26,1,-26,11264,48,1,48,11312,48,1,-48,11360,1,1,1,11361,1,1,-1,11362,1,1,-10743,11363,1,1,-3814,11364,1,1,-10727,11365,1,1,-10795,11366,1,1,-10792,11367,1,1,1,11368,1,1,-1,11369,1,1,1,11370,1,1,-1,11371,1,1,1,11372,1,1,-1,11373,1,1,-10780,11374,1,1,-10749,11375,1,1,-10783,11376,1,1,-10782,11378,1,1,1,11379,1,1,-1,11381,1,1,1,11382,1,1,-1,11390,2,1,-10815,11392,1,1,1,11393,1,1,-1,11394,1,1,1,11395,1,1,-1,11396,1,1,1,11397,1,1,-1,11398,1,1,1,11399,1,1,-1,11400,1,1,1,11401,1,1,-1,11402,1,1,1,11403,1,1,-1,11404,1,1,1,11405,1,1,-1,11406,1,1,1,11407,1,1,-1,11408,1,1,1,11409,1,1,-1,11410,1,1,1,11411,1,1,-1,11412,1,1,1,11413,1,1,-1,11414,1,1,1,11415,1,1,-1,11416,1,1,1,11417,1,1,-1,11418,1,1,1,11419,1,1,-1,11420,1,1,1,11421,1,1,-1,11422,1,1,1,11423,1,1,-1,11424,1,1,1,11425,1,1,-1,11426,1,1,1,11427,1,1,-1,11428,1,1,1,11429,1,1,-1,11430,1,1,1,11431,1,1,-1,11432,1,1,1,11433,1,1,-1,11434,1,1,1,11435,1,1,-1,11436,1,1,1,11437,1,1,-1,11438,1,1,1,11439,1,1,-1,11440,1,1,1,11441,1,1,-1,11442,1,1,1,11443,1,1,-1,11444,1,1,1,11445,1,1,-1,11446,1,1,1,11447,1,1,-1,11448,1,1,1,11449,1,1,-1,11450,1,1,1,11451,1,1,-1,11452,1,1,1,11453,1,1,-1,11454,1,1,1,11455,1,1,-1,11456,1,1,1,11457,1,1,-1,11458,1,1,1,11459,1,1,-1,11460,1,1,1,11461,1,1,-1,11462,1,1,1,11463,1,1,-1,11464,1,1,1,11465,1,1,-1,11466,1,1,1,11467,1,1,-1,11468,1,1,1,11469,1,1,-1,11470,1,1,1,11471,1,1,-1,11472,1,1,1,11473,1,1,-1,11474,1,1,1,11475,1,1,-1,11476,1,1,1,11477,1,1,-1,11478,1,1,1,11479,1,1,-1,11480,1,1,1,11481,1,1,-1,11482,1,1,1,11483,1,1,-1,11484,1,1,1,11485,1,1,-1,11486,1,1,1,11487,1,1,-1,11488,1,1,1,11489,1,1,-1,11490,1,1,1,11491,1,1,-1,11499,1,1,1,11500,1,1,-1,11501,1,1,1,11502,1,1,-1,11506,1,1,1,11507,1,1,-1,11520,38,1,-7264,11559,1,1,-7264,11565,1,1,-7264,42560,1,1,1,42561,1,1,-1,42562,1,1,1,42563,1,1,-1,42564,1,1,1,42565,1,1,-1,42566,1,1,1,42567,1,1,-1,42568,1,1,1,42569,1,1,-1,42570,1,1,1,42571,1,1,-35267,42572,1,1,1,42573,1,1,-1,42574,1,1,1,42575,1,1,-1,42576,1,1,1,42577,1,1,-1,42578,1,1,1,42579,1,1,-1,42580,1,1,1,42581,1,1,-1,42582,1,1,1,42583,1,1,-1,42584,1,1,1,42585,1,1,-1,42586,1,1,1,42587,1,1,-1,42588,1,1,1,42589,1,1,-1,42590,1,1,1,42591,1,1,-1,42592,1,1,1,42593,1,1,-1,42594,1,1,1,42595,1,1,-1,42596,1,1,1,42597,1,1,-1,42598,1,1,1,42599,1,1,-1,42600,1,1,1,42601,1,1,-1,42602,1,1,1,42603,1,1,-1,42604,1,1,1,42605,1,1,-1,42624,1,1,1,42625,1,1,-1,42626,1,1,1,42627,1,1,-1,42628,1,1,1,42629,1,1,-1,42630,1,1,1,42631,1,1,-1,42632,1,1,1,42633,1,1,-1,42634,1,1,1,42635,1,1,-1,42636,1,1,1,42637,1,1,-1,42638,1,1,1,42639,1,1,-1,42640,1,1,1,42641,1,1,-1,42642,1,1,1,42643,1,1,-1,42644,1,1,1,42645,1,1,-1,42646,1,1,1,42647,1,1,-1,42648,1,1,1,42649,1,1,-1,42650,1,1,1,42651,1,1,-1,42786,1,1,1,42787,1,1,-1,42788,1,1,1,42789,1,1,-1,42790,1,1,1,42791,1,1,-1,42792,1,1,1,42793,1,1,-1,42794,1,1,1,42795,1,1,-1,42796,1,1,1,42797,1,1,-1,42798,1,1,1,42799,1,1,-1,42802,1,1,1,42803,1,1,-1,42804,1,1,1,42805,1,1,-1,42806,1,1,1,42807,1,1,-1,42808,1,1,1,42809,1,1,-1,42810,1,1,1,42811,1,1,-1,42812,1,1,1,42813,1,1,-1,42814,1,1,1,42815,1,1,-1,42816,1,1,1,42817,1,1,-1,42818,1,1,1,42819,1,1,-1,42820,1,1,1,42821,1,1,-1,42822,1,1,1,42823,1,1,-1,42824,1,1,1,42825,1,1,-1,42826,1,1,1,42827,1,1,-1,42828,1,1,1,42829,1,1,-1,42830,1,1,1,42831,1,1,-1,42832,1,1,1,42833,1,1,-1,42834,1,1,1,42835,1,1,-1,42836,1,1,1,42837,1,1,-1,42838,1,1,1,42839,1,1,-1,42840,1,1,1,42841,1,1,-1,42842,1,1,1,42843,1,1,-1,42844,1,1,1,42845,1,1,-1,42846,1,1,1,42847,1,1,-1,42848,1,1,1,42849,1,1,-1,42850,1,1,1,42851,1,1,-1,42852,1,1,1,42853,1,1,-1,42854,1,1,1,42855,1,1,-1,42856,1,1,1,42857,1,1,-1,42858,1,1,1,42859,1,1,-1,42860,1,1,1,42861,1,1,-1,42862,1,1,1,42863,1,1,-1,42873,1,1,1,42874,1,1,-1,42875,1,1,1,42876,1,1,-1,42877,1,1,-35332,42878,1,1,1,42879,1,1,-1,42880,1,1,1,42881,1,1,-1,42882,1,1,1,42883,1,1,-1,42884,1,1,1,42885,1,1,-1,42886,1,1,1,42887,1,1,-1,42891,1,1,1,42892,1,1,-1,42893,1,1,-42280,42896,1,1,1,42897,1,1,-1,42898,1,1,1,42899,1,1,-1,42900,1,1,48,42902,1,1,1,42903,1,1,-1,42904,1,1,1,42905,1,1,-1,42906,1,1,1,42907,1,1,-1,42908,1,1,1,42909,1,1,-1,42910,1,1,1,42911,1,1,-1,42912,1,1,1,42913,1,1,-1,42914,1,1,1,42915,1,1,-1,42916,1,1,1,42917,1,1,-1,42918,1,1,1,42919,1,1,-1,42920,1,1,1,42921,1,1,-1,42922,1,1,-42308,42923,1,1,-42319,42924,1,1,-42315,42925,1,1,-42305,42926,1,1,-42308,42928,1,1,-42258,42929,1,1,-42282,42930,1,1,-42261,42931,1,1,928,42932,1,1,1,42933,1,1,-1,42934,1,1,1,42935,1,1,-1,42936,1,1,1,42937,1,1,-1,42938,1,1,1,42939,1,1,-1,42940,1,1,1,42941,1,1,-1,42942,1,1,1,42943,1,1,-1,42944,1,1,1,42945,1,1,-1,42946,1,1,1,42947,1,1,-1,42948,1,1,-48,42949,1,1,-42307,42950,1,1,-35384,42951,1,1,1,42952,1,1,-1,42953,1,1,1,42954,1,1,-1,42960,1,1,1,42961,1,1,-1,42966,1,1,1,42967,1,1,-1,42968,1,1,1,42969,1,1,-1,42997,1,1,1,42998,1,1,-1,43859,1,1,-928,43888,80,1,-38864,65313,26,1,32,65345,26,1,-32,66560,40,1,40,66600,40,1,-40,66736,36,1,40,66776,36,1,-40,66928,11,1,39,66940,15,1,39,66956,7,1,39,66964,2,1,39,66967,11,1,-39,66979,15,1,-39,66995,7,1,-39,67003,2,1,-39,68736,51,1,64,68800,51,1,-64,71840,32,1,32,71872,32,1,-32,93760,32,1,32,93792,32,1,-32,125184,34,1,34,125218,34,1,-34],"categories":["C","Cc","Cf","Cn","Co","Cs","L","LC","Ll","Lm","Lo","Lt","Lu","M","Mc","Me","Mn","N","Nd","Nl","No","P","Pc","Pd","Pe","Pf","Pi","Po","Ps","S","Sc","Sk","Sm","So","Z","Zl","Zp","Zs"],"scripts":["Adlam","Ahom","Anatolian_Hieroglyphs","Arabic","Armenian","Avestan","Balinese","Bamum","Bassa_Vah","Batak","Bengali","Bhaiksuki","Bopomofo","Brahmi","Braille","Buginese","Buhid","Canadian_Aboriginal","Carian","Caucasian_Albanian","Chakma","Cham","Cherokee","Chorasmian","Common","Coptic","Cuneiform","Cypriot","Cypro_Minoan","Cyrillic","Deseret","Devanagari","Dives_Akuru","Dogra","Duployan","Egyptian_Hieroglyphs","Elbasan","Elymaic","Ethiopic","Georgian","Glagolitic","Gothic","Grantha","Greek","Gujarati","Gunjala_Gondi","Gurmukhi","Han","Hangul","Hanifi_Rohingya","Hanunoo","Hatran","Hebrew","Hiragana","Imperial_Aramaic","Inherited","Inscriptional_Pahlavi","Inscriptional_Parthian","Javanese","Kaithi","Kannada","Katakana","Kawi","Kayah_Li","Kharoshthi","Khitan_Small_Script","Khmer","Khojki","Khudawadi","Lao","Latin","Lepcha","Limbu","Linear_A","Linear_B","Lisu","Lycian","Lydian","Mahajani","Makasar","Malayalam","Mandaic","Manichaean","Marchen","Masaram_Gondi","Medefaidrin","Meetei_Mayek","Mende_Kikakui","Meroitic_Cursive","Meroitic_Hieroglyphs","Miao","Modi","Mongolian","Mro","Multani","Myanmar","Nabataean","Nag_Mundari","Nandinagari","New_Tai_Lue","Newa","Nko","Nushu","Nyiakeng_Puachue_Hmong","Ogham","Ol_Chiki","Old_Hungarian","Old_Italic","Old_North_Arabian","Old_Permic","Old_Persian","Old_Sogdian","Old_South_Arabian","Old_Turkic","Old_Uyghur","Oriya","Osage","Osmanya","Pahawh_Hmong","Palmyrene","Pau_Cin_Hau","Phags_Pa","Phoenician","Psalter_Pahlavi","Rejang","Runic","Samaritan","Saurashtra","Sharada","Shavian","Siddham","SignWriting","Sinhala","Sogdian","Sora_Sompeng","Soyombo","Sundanese","Syloti_Nagri","Syriac","Tagalog","Tagbanwa","Tai_Le","Tai_Tham","Tai_Viet","Takri","Tamil","Tangsa","Tangut","Telugu","Thaana","Thai","Tibetan","Tifinagh","Tirhuta","Toto","Ugaritic","Vai","Vithkuqi","Wancho","Warang_Citi","Yezidi","Yi","Zanabazar_Square"],"aliases":{"Cased_Letter":"LC","Close_Punctuation":"Pe","Combining_Mark":"M","Connector_Punctuation":"Pc","Control":"Cc","Currency_Symbol":"Sc","Dash_Punctuation":"Pd","Decimal_Number":"Nd","Enclosing_Mark":"Me","Final_Punctuation":"Pf","Format":"Cf","Initial_Punctuation":"Pi","Letter":"L","Letter_Number":"Nl","Line_Separator":"Zl","Lowercase_Letter":"Ll","Mark":"M","Math_Symbol":"Sm","Modifier_Letter":"Lm","Modifier_Symbol":"Sk","Nonspacing_Mark":"Mn","Number":"N","Open_Punctuation":"Ps","Other":"C","Other_Letter":"Lo","Other_Number":"No","Other_Punctuation":"Po","Other_Symbol":"So","Paragraph_Separator":"Zp","Private_Use":"Co","Punctuation":"P","Separator":"Z","Space_Separator":"Zs","Spacing_Mark":"Mc","Surrogate":"Cs","Symbol":"S","Titlecase_Letter":"Lt","Unassigned":"Cn","Uppercase_Letter":"Lu","cntrl":"Cc","digit":"Nd","punct":"P"},"fold_categories":["L","Ll","Lt","Lu","M","Mn"],"fold_scripts":["Common","Greek","Inherited"]};
