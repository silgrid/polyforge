// strconv.ts — Go 1.26's strconv as the TS pf needs it (polyforge#286 dev.29
// B1/B2/C0; one copy since dev.30 GOSTD): ParseUint, ParseInt, Atoi,
// ParseBool, ParseFloat(s, 64) and FormatFloat(f, 'g', -1, 64), ported from
// Go's src/internal/strconv (atoi.go, atof.go, ftoa.go); Copyright The Go
// Authors, BSD-style license. Pinned by conformance/tables/
// b2-gocompat-vectors.json, c0-flag-vectors.json and yaml-vectors.json
// (test/gostd-vectors.test.ts, test/yaml-leaf.test.ts).
//
// Go parses bytes; a JS string here is read one UTF-16 code unit at a time
// and any unit above 0x7F stands for "some non-ASCII byte(s)": every parser
// below rejects such a byte at the same point Go does, so the result is the
// same (the count of non-ASCII bytes never matters). Only the error class is
// reported ('syntax' / 'range'), not Go's *NumError text.
//
// ParseFloat: Go's own grammar (special, readFloat, underscoreOK) decides
// acceptance; a decimal mantissa is then converted by JS's Number(), which
// V8 rounds correctly for any digit count — the same IEEE nearest-even value
// Go's Eisel-Lemire / multiprecision paths produce — after the written
// exponent is capped the way readFloat caps it (digits stop accumulating
// once it reaches 10000). Hex mantissas go through a BigInt port of atofHex.
// Overflow to ±Inf is Go's ErrRange; underflow to ±0 is not an error.

/** The error class of a strconv parse ('syntax' | 'range'), null when it parsed. */
export type NumErr = 'syntax' | 'range' | null;

const MAX_UINT64 = (1n << 64n) - 1n;

/** lower: c | ('x' - 'X') — maps ASCII letters to lower case. */
function lower(c: number): number {
  return c | 0x20;
}

function isDigitCode(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

/** strconv.underscoreOK: underscores only between digits or after a base prefix. */
export function underscoreOK(s: string): boolean {
  // saw: ^ beginning of number, 0 a digit or base prefix, _ an underscore, ! none of the above
  let saw = '^';
  let i = 0;
  if (s.length >= 1 && (s[0] === '-' || s[0] === '+')) s = s.slice(1);
  let hex = false;
  if (s.length >= 2 && s[0] === '0') {
    const c1 = lower(s.charCodeAt(1));
    if (c1 === 0x62 || c1 === 0x6f || c1 === 0x78) {
      i = 2;
      saw = '0'; // base prefix counts as a digit for "underscore as digit separator"
      hex = c1 === 0x78;
    }
  }
  for (; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (isDigitCode(c) || (hex && lower(c) >= 0x61 && lower(c) <= 0x66)) {
      saw = '0';
      continue;
    }
    if (c === 0x5f) {
      if (saw !== '0') return false;
      saw = '_';
      continue;
    }
    if (saw === '_') return false;
    saw = '!';
  }
  return saw !== '_';
}

/** strconv.ParseUint(s, base, bitSize). */
export function parseUint(s: string, base: number, bitSize: number): { v: bigint; err: NumErr } {
  if (s === '') return { v: 0n, err: 'syntax' };
  const base0 = base === 0;
  const s0 = s;
  if (base >= 2 && base <= 36) {
    // valid base; nothing to do
  } else if (base === 0) {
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
  } else {
    return { v: 0n, err: 'syntax' }; // ErrBase
  }
  if (bitSize === 0) bitSize = 64;
  else if (bitSize < 0 || bitSize > 64) return { v: 0n, err: 'syntax' }; // ErrBitSize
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
    } else if (isDigitCode(c)) {
      d = c - 0x30;
    } else if (c < 0x80 && lower(c) >= 0x61 && lower(c) <= 0x7a) {
      d = lower(c) - 0x61 + 10;
    } else {
      return { v: 0n, err: 'syntax' };
    }
    if (d >= base) return { v: 0n, err: 'syntax' };
    if (n >= cutoff) return { v: maxVal, err: 'range' }; // n*base overflows
    n *= b;
    const n1 = n + BigInt(d);
    if (n1 > maxVal) return { v: maxVal, err: 'range' }; // n+d overflows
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
    s = s.slice(1);
    neg = true;
  }
  const u = parseUint(s, base, bitSize);
  if (u.err !== null && u.err !== 'range') return { v: 0n, err: u.err };
  if (bitSize === 0) bitSize = 64;
  const cutoff = 1n << BigInt(bitSize - 1);
  if (!neg && u.v >= cutoff) return { v: cutoff - 1n, err: 'range' };
  if (neg && u.v > cutoff) return { v: -cutoff, err: 'range' };
  return { v: neg ? -u.v : u.v, err: null };
}

/** strconv.ParseInt(s, 10, 64): null on a syntax or range error. */
export function parseInt64(s: string): bigint | null {
  const r = parseInt(s, 10, 64);
  return r.err === null ? r.v : null;
}

/** strconv.Atoi on a 64-bit platform: null on error. A value beyond 2^53 comes back as the nearest double. */
export function atoi(s: string): number | null {
  const r = parseInt(s, 10, 64);
  return r.err === null ? Number(r.v) : null;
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

interface ReadFloat {
  mantissa: bigint;
  exp: number;
  neg: boolean;
  trunc: boolean;
  hex: boolean;
  i: number;
  ok: boolean;
}

/** strconv.readFloat: the longest float prefix of s and its mantissa / binary-or-decimal exponent. */
function readFloat(s: string): ReadFloat {
  const r: ReadFloat = { mantissa: 0n, exp: 0, neg: false, trunc: false, hex: false, i: 0, ok: false };
  let underscores = false;
  let i = 0;
  if (i >= s.length) return r;
  if (s[i] === '+') i++;
  else if (s[i] === '-') {
    i++;
    r.neg = true;
  }
  let base = 10n;
  let maxMantDigits = 19; // 10^19 fits in uint64
  let expChar = 0x65; // 'e'
  if (i + 2 < s.length && s[i] === '0' && lower(s.charCodeAt(i + 1)) === 0x78) {
    base = 16n;
    maxMantDigits = 16; // 16^16 fits in uint64
    i += 2;
    expChar = 0x70; // 'p'
    r.hex = true;
  }
  let sawdot = false;
  let sawdigits = false;
  let nd = 0;
  let ndMant = 0;
  let dp = 0;
  let mantissa = 0n;
  loop: for (; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x5f) {
      underscores = true;
      continue;
    } else if (c === 0x2e) {
      if (sawdot) break loop;
      sawdot = true;
      dp = nd;
      continue;
    } else if (isDigitCode(c)) {
      sawdigits = true;
      if (c === 0x30 && nd === 0) {
        // ignore leading zeros
        dp--;
        continue;
      }
      nd++;
      if (ndMant < maxMantDigits) {
        mantissa = mantissa * base + BigInt(c - 0x30);
        ndMant++;
      } else if (c !== 0x30) {
        r.trunc = true;
      }
      continue;
    } else if (base === 16n && c < 0x80 && lower(c) >= 0x61 && lower(c) <= 0x66) {
      sawdigits = true;
      nd++;
      if (ndMant < maxMantDigits) {
        mantissa = mantissa * 16n + BigInt(lower(c) - 0x61 + 10);
        ndMant++;
      } else {
        r.trunc = true;
      }
      continue;
    }
    break;
  }
  if (!sawdigits) {
    r.i = i;
    return r;
  }
  if (!sawdot) dp = nd;
  if (base === 16n) {
    dp *= 4;
    ndMant *= 4;
  }
  if (i < s.length && lower(s.charCodeAt(i)) === expChar) {
    i++;
    if (i >= s.length) {
      r.i = i;
      return r;
    }
    let esign = 1;
    if (s[i] === '+') i++;
    else if (s[i] === '-') {
      i++;
      esign = -1;
    }
    if (i >= s.length || !isDigitCode(s.charCodeAt(i))) {
      r.i = i;
      return r;
    }
    let e = 0;
    for (; i < s.length && (isDigitCode(s.charCodeAt(i)) || s[i] === '_'); i++) {
      if (s[i] === '_') {
        underscores = true;
        continue;
      }
      if (e < 10000) e = e * 10 + s.charCodeAt(i) - 0x30;
    }
    dp += e * esign;
  } else if (base === 16n) {
    // Must have exponent.
    r.i = i;
    return r;
  }
  if (mantissa !== 0n) r.exp = dp - ndMant;
  r.mantissa = mantissa;
  r.i = i;
  if (underscores && !underscoreOK(s.slice(0, i))) return r;
  r.ok = true;
  return r;
}

/** strconv.special: an optional sign, then "inf", "infinity" or "nan" (any case), as a prefix. */
function special(s: string): { f: number; n: number } | null {
  if (s.length === 0) return null;
  let sign = 1;
  let nsign = 0;
  let c = s[0]!;
  if (c === '+' || c === '-') {
    if (c === '-') sign = -1;
    nsign = 1;
    s = s.slice(1);
    c = 'i'; // fallthrough into the infinity case
  }
  if (c === 'i' || c === 'I') {
    let n = commonPrefixLenIgnoreCase(s, 'infinity');
    // Anything longer than "inf" is ok, but if we dont have "infinity", only consume "inf".
    if (n > 3 && n < 8) n = 3;
    if (n === 3 || n === 8) return { f: sign * Infinity, n: nsign + n };
  } else if (c === 'n' || c === 'N') {
    if (commonPrefixLenIgnoreCase(s, 'nan') === 3) return { f: NaN, n: 3 };
  }
  return null;
}

/** strconv.commonPrefixLenIgnoreCase. */
function commonPrefixLenIgnoreCase(s: string, prefix: string): number {
  const n = Math.min(prefix.length, s.length);
  for (let i = 0; i < n; i++) {
    let c = s.charCodeAt(i);
    if (c >= 0x41 && c <= 0x5a) c += 0x20;
    if (c !== prefix.charCodeAt(i)) return i;
  }
  return n;
}

/**
 * The value of an accepted decimal s: the mantissa as written (underscores
 * dropped) times ten to the exponent as readFloat caps it.
 */
function decimalValue(s: string, neg: boolean): number {
  let t = s.replace(/_/g, '');
  if (t[0] === '+' || t[0] === '-') t = t.slice(1);
  const ePos = t.search(/[eE]/);
  let mant = t;
  let exp = 0;
  if (ePos >= 0) {
    mant = t.slice(0, ePos);
    let j = ePos + 1;
    let esign = 1;
    if (t[j] === '+') j++;
    else if (t[j] === '-') {
      j++;
      esign = -1;
    }
    let e = 0;
    for (; j < t.length; j++) if (e < 10000) e = e * 10 + t.charCodeAt(j) - 48;
    exp = esign * e;
  }
  const f = Number(`${mant}e${exp}`);
  return neg ? -f : f;
}

const F64 = new DataView(new ArrayBuffer(8));

/** strconv.atofHex for float64: round a hex mantissa*2^exp to nearest even. */
function atofHex(mantissa: bigint, exp: number, neg: boolean, trunc: boolean): { v: number; err: NumErr } {
  const mantbits = 52n;
  const bias = -1023;
  const maxExp = (1 << 11) + bias - 2;
  const minExp = bias + 1;
  exp += 52; // mantissa now implicitly divided by 2^mantbits.
  // Shift mantissa and exponent to bring representation into float range: a
  // leading 1-bit, mantbits other bits, and two rounding bits (the bottom one
  // sticky: whether that bit or any later bit was non-zero).
  while (mantissa !== 0n && mantissa >> (mantbits + 2n) === 0n) {
    mantissa <<= 1n;
    exp--;
  }
  if (trunc) mantissa |= 1n;
  while (mantissa >> (1n + mantbits + 2n) !== 0n) {
    mantissa = (mantissa >> 1n) | (mantissa & 1n);
    exp++;
  }
  // If exponent is too negative, denormalize in hopes of making it representable.
  while (mantissa > 1n && exp < minExp - 2) {
    mantissa = (mantissa >> 1n) | (mantissa & 1n);
    exp++;
  }
  // Round using two bottom bits.
  let round = mantissa & 3n;
  mantissa >>= 2n;
  round |= mantissa & 1n; // round to even (round up if mantissa is odd)
  exp += 2;
  if (round === 3n) {
    mantissa++;
    if (mantissa === 1n << (1n + mantbits)) {
      mantissa >>= 1n;
      exp++;
    }
  }
  if (mantissa >> mantbits === 0n) exp = bias; // Denormal or zero.
  let err: NumErr = null;
  if (exp > maxExp) {
    // infinity and range error
    mantissa = 1n << mantbits;
    exp = maxExp + 1;
    err = 'range';
  }
  let bits = mantissa & ((1n << mantbits) - 1n);
  bits |= BigInt((exp - bias) & ((1 << 11) - 1)) << mantbits;
  if (neg) bits |= 1n << 63n;
  F64.setBigUint64(0, bits);
  return { v: F64.getFloat64(0), err };
}

/** strconv.ParseFloat(s, 64): the value and the error class. */
export function parseFloat(s: string): { v: number; err: NumErr } {
  const sp = special(s);
  if (sp !== null) return sp.n === s.length ? { v: sp.f, err: null } : { v: 0, err: 'syntax' };
  const r = readFloat(s);
  if (!r.ok || r.i !== s.length) return { v: 0, err: 'syntax' };
  if (r.hex) return atofHex(r.mantissa, r.exp, r.neg, r.trunc);
  const v = decimalValue(s, r.neg);
  return { v, err: Number.isFinite(v) ? null : 'range' };
}

/** strconv.ParseFloat(s, 64): null when Go returns an error (syntax or ErrRange). */
export function parseFloat64(s: string): number | null {
  const r = parseFloat(s);
  return r.err === null ? r.v : null;
}

/** The shortest decimal digits of a finite non-zero |f| and its decimal point position. */
function shortestDigits(f: number): { d: string; dp: number } {
  const t = String(Math.abs(f));
  let mant = t;
  let e = 0;
  const ei = t.indexOf('e');
  if (ei >= 0) {
    mant = t.slice(0, ei);
    e = Number(t.slice(ei + 1));
  }
  const dot = mant.indexOf('.');
  let intPart = mant;
  let frac = '';
  if (dot >= 0) {
    intPart = mant.slice(0, dot);
    frac = mant.slice(dot + 1);
  }
  let d = intPart + frac;
  let dp = intPart.length + e;
  // strip leading zeros (0.00012 → "12", dp -3)
  let k = 0;
  while (k < d.length - 1 && d[k] === '0') k++;
  d = d.slice(k);
  dp -= k;
  // strip trailing zeros (1e+21 → "1"; 100 → "1", dp 3)
  let j = d.length;
  while (j > 1 && d[j - 1] === '0') j--;
  d = d.slice(0, j);
  return { d, dp };
}

/** strconv.FormatFloat(f, 'g', -1, 64) (what fmt's %v prints for a float64). */
export function formatFloatG(f: number): string {
  if (Number.isNaN(f)) return 'NaN';
  if (f === Infinity) return '+Inf';
  if (f === -Infinity) return '-Inf';
  const neg = f < 0 || Object.is(f, -0);
  if (f === 0) return neg ? '-0' : '0';
  const { d, dp } = shortestDigits(f);
  const nd = d.length;
  const sign = neg ? '-' : '';
  const exp = dp - 1;
  // %e is used if the exponent from the conversion is less than -4 or
  // greater than or equal to the precision (6 for the shortest form).
  if (exp < -4 || exp >= 6) {
    let out = sign + d[0];
    if (nd > 1) out += '.' + d.slice(1);
    const ae = Math.abs(exp);
    out += 'e' + (exp < 0 ? '-' : '+') + (ae < 10 ? '0' + ae : String(ae));
    return out;
  }
  // fmtF with prec = max(nd - dp, 0)
  let out = sign;
  if (dp > 0) {
    out += d.slice(0, Math.min(nd, dp));
    for (let m = nd; m < dp; m++) out += '0';
  } else {
    out += '0';
  }
  const prec = Math.max(nd - dp, 0);
  if (prec > 0) {
    out += '.';
    for (let i = 0; i < prec; i++) {
      const j = dp + i;
      out += j >= 0 && j < nd ? d[j] : '0';
    }
  }
  return out;
}
