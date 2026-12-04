// gostd.ts — the few Go standard-library behaviours the CLI kernel's text
// depends on (polyforge#286 dev.29 C0; Go 1.26 strconv.ParseInt/ParseBool/
// Quote, time.ParseDuration and Duration.String). Pinned against Go by
// conformance/tables/c0-flag-vectors.json (conformance/go/c0xval).

const MAX_UINT64 = (1n << 64n) - 1n;

const lower = (c: number): number => c | 0x20;

/** strconv's underscoreOK: underscores only between digits (base-prefixed literals). */
function underscoreOK(s: string): boolean {
  let saw = '^';
  let i = 0;
  if (s.length >= 1 && (s[0] === '-' || s[0] === '+')) s = s.slice(1);
  let hex = false;
  if (s.length >= 2 && s[0] === '0' && ['b', 'o', 'x'].includes(String.fromCharCode(lower(s.charCodeAt(1))))) {
    i = 2;
    saw = '0';
    hex = lower(s.charCodeAt(1)) === 0x78;
  }
  for (; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c >= 0x30 && c <= 0x39) || (hex && lower(c) >= 0x61 && lower(c) <= 0x66)) {
      saw = '0';
      continue;
    }
    if (s[i] === '_') {
      if (saw !== '0') return false;
      saw = '_';
      continue;
    }
    if (saw === '_') return false;
    saw = '!';
  }
  return saw !== '_';
}

/** The error class of a strconv parse ('syntax' | 'range'), null when it parsed. */
export type NumErr = 'syntax' | 'range' | null;

/** strconv.ParseUint(s, base, bitSize) for base 0 or 2..36. */
export function parseUint(s: string, base: number, bitSize: number): { v: bigint; err: NumErr } {
  if (s === '') return { v: 0n, err: 'syntax' };
  const base0 = base === 0;
  const s0 = s;
  if (base === 0) {
    base = 10;
    if (s[0] === '0') {
      const c1 = s.length >= 3 ? lower(s.charCodeAt(1)) : 0;
      if (c1 === 0x62) {
        base = 2;
        s = s.slice(2);
      } else if (c1 === 0x6f) {
        base = 8;
        s = s.slice(2);
      } else if (c1 === 0x78) {
        base = 16;
        s = s.slice(2);
      } else {
        base = 8;
        s = s.slice(1);
      }
    }
  } else if (base < 2 || base > 36) {
    return { v: 0n, err: 'syntax' };
  }
  const b = BigInt(base);
  const cutoff = MAX_UINT64 / b + 1n;
  const maxVal = (1n << BigInt(bitSize)) - 1n;
  let underscores = false;
  let n = 0n;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    let d: number;
    if (c === 0x5f && base0) {
      underscores = true;
      continue;
    } else if (c >= 0x30 && c <= 0x39) {
      d = c - 0x30;
    } else if (lower(c) >= 0x61 && lower(c) <= 0x7a) {
      d = lower(c) - 0x61 + 10;
    } else {
      return { v: 0n, err: 'syntax' };
    }
    if (d >= base) return { v: 0n, err: 'syntax' };
    if (n >= cutoff) return { v: maxVal, err: 'range' };
    n *= b;
    const n1 = n + BigInt(d);
    if (n1 > maxVal) return { v: maxVal, err: 'range' };
    n = n1;
  }
  if (underscores && !underscoreOK(s0)) return { v: 0n, err: 'syntax' };
  return { v: n, err: null };
}

/** strconv.ParseInt(s, base, bitSize). */
export function parseInt(s: string, base: number, bitSize: number): { v: bigint; err: NumErr } {
  if (s === '') return { v: 0n, err: 'syntax' };
  let neg = false;
  if (s[0] === '+') s = s.slice(1);
  else if (s[0] === '-') {
    neg = true;
    s = s.slice(1);
  }
  const u = parseUint(s, base, bitSize);
  if (u.err !== null && u.err !== 'range') return { v: 0n, err: u.err };
  const cutoff = 1n << BigInt(bitSize - 1);
  if (!neg && u.v >= cutoff) return { v: cutoff - 1n, err: 'range' };
  if (neg && u.v > cutoff) return { v: -cutoff, err: 'range' };
  return { v: neg ? -u.v : u.v, err: null };
}

/** strconv.ParseBool: null for an invalid spelling. */
export function parseBool(s: string): boolean | null {
  switch (s) {
    case '1': case 't': case 'T': case 'true': case 'TRUE': case 'True':
      return true;
    case '0': case 'f': case 'F': case 'false': case 'FALSE': case 'False':
      return false;
  }
  return null;
}

const PRINT = /^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u;
const HEX = '0123456789abcdef';

/** strconv.IsPrint. */
function isPrint(cp: number): boolean {
  if (cp === 0x20) return true;
  return PRINT.test(String.fromCodePoint(cp));
}

/** strconv.Quote (fmt's %q of a string). */
export function goQuote(s: string): string {
  let out = '"';
  for (const ch of s) {
    let r = ch.codePointAt(0)!;
    if (ch === '"' || ch === '\\') {
      out += '\\' + ch;
      continue;
    }
    if (r >= 0xd800 && r <= 0xdfff) r = 0xfffd; // a lone surrogate: no valid rune
    if (isPrint(r)) {
      out += String.fromCodePoint(r);
      continue;
    }
    switch (r) {
      case 0x07: out += '\\a'; continue;
      case 0x08: out += '\\b'; continue;
      case 0x0c: out += '\\f'; continue;
      case 0x0a: out += '\\n'; continue;
      case 0x0d: out += '\\r'; continue;
      case 0x09: out += '\\t'; continue;
      case 0x0b: out += '\\v'; continue;
    }
    if (r < 0x20 || r === 0x7f) out += '\\x' + HEX[r >> 4] + HEX[r & 0xf];
    else if (r < 0x10000) out += '\\u' + r.toString(16).padStart(4, '0');
    else out += '\\U' + r.toString(16).padStart(8, '0');
  }
  return out + '"';
}

const UNITS: Record<string, bigint> = {
  ns: 1n,
  us: 1000n,
  'µs': 1000n, // U+00B5
  'μs': 1000n, // U+03BC
  ms: 1_000_000n,
  s: 1_000_000_000n,
  m: 60_000_000_000n,
  h: 3_600_000_000_000n,
};
const TWO63 = 1n << 63n;
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';

/** time.ParseDuration in nanoseconds; null when Go answers an error. */
export function parseGoDuration(s: string): bigint | null {
  let d = 0n;
  let neg = false;
  if (s !== '' && (s[0] === '-' || s[0] === '+')) {
    neg = s[0] === '-';
    s = s.slice(1);
  }
  if (s === '0') return 0n;
  if (s === '') return null;
  while (s !== '') {
    if (!(s[0] === '.' || isDigit(s[0]))) return null;
    let i = 0;
    let v = 0n;
    for (; i < s.length && isDigit(s[i]); i++) {
      if (v > TWO63 / 10n) return null;
      v = v * 10n + BigInt(s.charCodeAt(i) - 0x30);
      if (v > TWO63) return null;
    }
    const pre = i > 0;
    s = s.slice(i);
    let post = false;
    let f = 0n;
    let scale = 1;
    if (s !== '' && s[0] === '.') {
      s = s.slice(1);
      let j = 0;
      let overflow = false;
      for (; j < s.length && isDigit(s[j]); j++) {
        if (overflow) continue;
        if (f > (TWO63 - 1n) / 10n) {
          overflow = true;
          continue;
        }
        const y = f * 10n + BigInt(s.charCodeAt(j) - 0x30);
        if (y > TWO63) {
          overflow = true;
          continue;
        }
        f = y;
        scale *= 10;
      }
      post = j > 0;
      s = s.slice(j);
    }
    if (!pre && !post) return null;
    let k = 0;
    for (; k < s.length; k++) if (s[k] === '.' || isDigit(s[k])) break;
    if (k === 0) return null;
    const unit = UNITS[s.slice(0, k)];
    s = s.slice(k);
    if (unit === undefined) return null;
    if (v > TWO63 / unit) return null;
    v *= unit;
    if (f > 0n) {
      v += BigInt(Math.trunc(Number(f) * (Number(unit) / scale)));
      if (v > TWO63) return null;
    }
    d += v;
    if (d > TWO63) return null;
  }
  if (neg) return -d;
  if (d > TWO63 - 1n) return null;
  return d;
}

/** time.Duration.String of a nanosecond count. */
export function formatGoDuration(ns: bigint): string {
  const neg = ns < 0n;
  let u = neg ? -ns : ns;
  const frac = (v: bigint, prec: number): { s: string; v: bigint } => {
    let out = '';
    let print = false;
    for (let i = 0; i < prec; i++) {
      const digit = v % 10n;
      print = print || digit !== 0n;
      if (print) out = digit.toString() + out;
      v /= 10n;
    }
    return { s: print ? '.' + out : '', v };
  };
  let s: string;
  if (u < 1_000_000_000n) {
    if (u === 0n) return '0s';
    let unit: string;
    let prec: number;
    if (u < 1000n) {
      unit = 'ns';
      prec = 0;
    } else if (u < 1_000_000n) {
      unit = 'µs';
      prec = 3;
    } else {
      unit = 'ms';
      prec = 6;
    }
    const f = frac(u, prec);
    s = f.v.toString() + f.s + unit;
  } else {
    const f = frac(u, 9);
    u = f.v;
    s = (u % 60n).toString() + f.s + 's';
    u /= 60n;
    if (u > 0n) {
      s = (u % 60n).toString() + 'm' + s;
      u /= 60n;
      if (u > 0n) s = u.toString() + 'h' + s;
    }
  }
  return neg ? '-' + s : s;
}

/** Go strings.TrimSpace (unicode.IsSpace; U+FEFF is not a space). */
export function goTrimSpace(s: string): string {
  return s.replace(/^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g, '');
}


/** fmt's %v of a []string: "[a b c]". */
export function goList(xs: readonly string[]): string {
  return '[' + xs.join(' ') + ']';
}

/** fmt's %-<width>s: s padded with spaces to width runes. */
export function padRunes(s: string, width: number): string {
  const n = [...s].length;
  return n >= width ? s : s + ' '.repeat(width - n);
}
