// strconv.ts — Go 1.26's strconv.Atoi, ParseFloat(s, 64) and ParseBool
// (polyforge#286 dev.29 B2), ported from internal/strconv and pinned by
// conformance/go/b2gocompat (test/config-go-compat.test.ts). Each answers
// null where Go answers an error.
//
// ParseFloat: Go's own grammar (special, readFloat, underscoreOK) decides
// acceptance; a decimal mantissa is then converted by JS's Number(), which
// V8 rounds correctly for any digit count — the same IEEE nearest-even value
// Go's Eisel-Lemire / multiprecision paths produce — after the written
// exponent is capped the way readFloat caps it (digits stop accumulating
// once it reaches 10000). Hex mantissas go through a BigInt port of atofHex.
// Overflow to ±Inf is Go's ErrRange (null); underflow to ±0 is not an error
// in Go and is not here.

const MAX_INT64 = (1n << 63n) - 1n;
const MIN_INT64 = -(1n << 63n);

/** strconv.Atoi on a 64-bit platform: null on error. A value beyond 2^53 comes back as the nearest double. */
export function atoi(s: string): number | null {
  if (!/^[+-]?[0-9]+$/.test(s)) return null;
  const neg = s[0] === '-';
  const digits = s[0] === '+' || s[0] === '-' ? s.slice(1) : s;
  let v = BigInt(digits);
  if (neg) v = -v;
  if (v > MAX_INT64 || v < MIN_INT64) return null;
  return Number(v);
}

/** strconv.ParseBool: null on error. */
export function parseBool(s: string): boolean | null {
  switch (s) {
    case '1': case 't': case 'T': case 'true': case 'TRUE': case 'True':
      return true;
    case '0': case 'f': case 'F': case 'false': case 'FALSE': case 'False':
      return false;
  }
  return null;
}

/** strconv.ParseFloat(s, 64): null when Go returns an error (syntax or ErrRange). */
export function parseFloat64(s: string): number | null {
  const sp = special(s);
  if (sp !== null) return sp.n === s.length ? sp.f : null;
  const r = readFloat(s);
  if (!r.ok || r.i !== s.length) return null;
  const f = r.hex ? atofHex(r.mantissa, r.exp, r.neg, r.trunc) : decimalValue(s, r.neg);
  return Number.isFinite(f) ? f : null;
}

function lower(c: string): string {
  return c >= 'A' && c <= 'Z' ? String.fromCharCode(c.charCodeAt(0) + 32) : c;
}

function commonPrefixLenIgnoreCase(s: string, prefix: string): number {
  const n = Math.min(prefix.length, s.length);
  for (let i = 0; i < n; i++) if (lower(s[i]!) !== prefix[i]) return i;
  return n;
}

/** Go's special: inf / infinity (signed) and nan (unsigned), case-insensitive, as a prefix. */
function special(s: string): { f: number; n: number } | null {
  if (s.length === 0) return null;
  let sign = 1;
  let nsign = 0;
  let rest = s;
  switch (s[0]) {
    case '+':
    case '-':
      if (s[0] === '-') sign = -1;
      nsign = 1;
      rest = s.slice(1);
    // fallthrough
    case 'i':
    case 'I': {
      let n = commonPrefixLenIgnoreCase(rest, 'infinity');
      if (3 < n && n < 8) n = 3;
      if (n === 3 || n === 8) return { f: sign * Infinity, n: nsign + n };
      break;
    }
    case 'n':
    case 'N':
      if (commonPrefixLenIgnoreCase(s, 'nan') === 3) return { f: NaN, n: 3 };
      break;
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

const isDigit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';

/** Go's readFloat: the longest float prefix of s and its mantissa / binary-or-decimal exponent. */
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
  let maxMantDigits = 19;
  let expChar = 'e';
  if (i + 2 < s.length && s[i] === '0' && lower(s[i + 1]!) === 'x') {
    base = 16n;
    maxMantDigits = 16;
    i += 2;
    expChar = 'p';
    r.hex = true;
  }
  let sawdot = false;
  let sawdigits = false;
  let nd = 0;
  let ndMant = 0;
  let dp = 0;
  loop: for (; i < s.length; i++) {
    const c = s[i]!;
    if (c === '_') {
      underscores = true;
      continue;
    }
    if (c === '.') {
      if (sawdot) break loop;
      sawdot = true;
      dp = nd;
      continue;
    }
    if (isDigit(c)) {
      sawdigits = true;
      if (c === '0' && nd === 0) {
        dp--;
        continue;
      }
      nd++;
      if (ndMant < maxMantDigits) {
        r.mantissa = r.mantissa * base + BigInt(c.charCodeAt(0) - 48);
        ndMant++;
      } else if (c !== '0') {
        r.trunc = true;
      }
      continue;
    }
    const lc = lower(c);
    if (base === 16n && lc >= 'a' && lc <= 'f') {
      sawdigits = true;
      nd++;
      if (ndMant < maxMantDigits) {
        r.mantissa = r.mantissa * 16n + BigInt(lc.charCodeAt(0) - 97 + 10);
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
  if (i < s.length && lower(s[i]!) === expChar) {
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
    if (i >= s.length || !isDigit(s[i])) {
      r.i = i;
      return r;
    }
    let e = 0;
    for (; i < s.length && (isDigit(s[i]) || s[i] === '_'); i++) {
      if (s[i] === '_') {
        underscores = true;
        continue;
      }
      if (e < 10000) e = e * 10 + s.charCodeAt(i) - 48;
    }
    dp += e * esign;
  } else if (base === 16n) {
    r.i = i;
    return r;
  }
  if (r.mantissa !== 0n) r.exp = dp - ndMant;
  r.i = i;
  if (underscores && !underscoreOK(s.slice(0, i))) return r;
  r.ok = true;
  return r;
}

/** Go's underscoreOK: underscores only between digits or after a base prefix. */
function underscoreOK(s: string): boolean {
  let saw = '^';
  let i = 0;
  if (s.length >= 1 && (s[0] === '-' || s[0] === '+')) s = s.slice(1);
  let hex = false;
  if (s.length >= 2 && s[0] === '0' && (lower(s[1]!) === 'b' || lower(s[1]!) === 'o' || lower(s[1]!) === 'x')) {
    i = 2;
    saw = '0';
    hex = lower(s[1]!) === 'x';
  }
  for (; i < s.length; i++) {
    const c = s[i]!;
    if (isDigit(c) || (hex && lower(c) >= 'a' && lower(c) <= 'f')) {
      saw = '0';
      continue;
    }
    if (c === '_') {
      if (saw !== '0') return false;
      saw = '_';
      continue;
    }
    if (saw === '_') return false;
    saw = '!';
  }
  return saw !== '_';
}

/**
 * The decimal value of an accepted (non-hex) s: the mantissa as written
 * (underscores dropped) times ten to the exponent as readFloat caps it.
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

const MANTBITS = 52n;
const BIAS = -1023;
const MAX_EXP = (1 << 11) + BIAS - 2;
const MIN_EXP = BIAS + 1;

/** Go's atofHex for float64: round the hex mantissa to 53 bits, nearest-even; Infinity on overflow. */
function atofHex(mantissa: bigint, exp: number, neg: boolean, trunc: boolean): number {
  exp += Number(MANTBITS);
  while (mantissa !== 0n && mantissa >> (MANTBITS + 2n) === 0n) {
    mantissa <<= 1n;
    exp--;
  }
  if (trunc) mantissa |= 1n;
  while (mantissa >> (1n + MANTBITS + 2n) !== 0n) {
    mantissa = (mantissa >> 1n) | (mantissa & 1n);
    exp++;
  }
  while (mantissa > 1n && exp < MIN_EXP - 2) {
    mantissa = (mantissa >> 1n) | (mantissa & 1n);
    exp++;
  }
  let round = mantissa & 3n;
  mantissa >>= 2n;
  round |= mantissa & 1n;
  exp += 2;
  if (round === 3n) {
    mantissa++;
    if (mantissa === 1n << (1n + MANTBITS)) {
      mantissa >>= 1n;
      exp++;
    }
  }
  if (mantissa >> MANTBITS === 0n) exp = BIAS;
  if (exp > MAX_EXP) return neg ? -Infinity : Infinity;
  let bits = mantissa & ((1n << MANTBITS) - 1n);
  bits |= BigInt((exp - BIAS) & 0x7ff) << MANTBITS;
  if (neg) bits |= 1n << 63n;
  const dv = new DataView(new ArrayBuffer(8));
  dv.setBigUint64(0, bits);
  return dv.getFloat64(0);
}
