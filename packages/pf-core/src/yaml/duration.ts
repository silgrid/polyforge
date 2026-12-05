// duration.ts — time.ParseDuration, which yaml.v3 v3.0.1 applies when a
// string scalar is decoded into a time.Duration (polyforge#286 dev.29 B1).
// Ported from Go 1.26's src/time/format.go (leadingInt, leadingFraction,
// ParseDuration); Copyright The Go Authors, BSD-style license.

const NS = 1n;
const UNITS: Record<string, bigint> = {
  ns: NS,
  us: 1000n * NS,
  'µs': 1000n * NS, // U+00B5 = micro symbol
  'μs': 1000n * NS, // U+03BC = Greek letter mu
  ms: 1000000n * NS,
  s: 1000000000n * NS,
  m: 60n * 1000000000n * NS,
  h: 3600n * 1000000000n * NS,
};

const TWO63 = 1n << 63n;

function isDigit(c: string | undefined): boolean {
  return c !== undefined && c >= '0' && c <= '9';
}

/** time.leadingInt: consume leading [0-9]*; null on overflow. */
function leadingInt(s: string): { x: bigint; rem: string } | null {
  let i = 0;
  let x = 0n;
  for (; i < s.length; i++) {
    const c = s[i];
    if (!isDigit(c)) break;
    if (x > TWO63 / 10n) return null; // overflow
    x = x * 10n + BigInt(c!.charCodeAt(0) - 0x30);
    if (x > TWO63) return null; // overflow
  }
  return { x, rem: s.slice(i) };
}

/** time.leadingFraction: consume leading [0-9]*, ignoring digits past overflow. */
function leadingFraction(s: string): { x: bigint; scale: number; rem: string } {
  let i = 0;
  let x = 0n;
  let scale = 1;
  let overflow = false;
  for (; i < s.length; i++) {
    const c = s[i];
    if (!isDigit(c)) break;
    if (overflow) continue;
    if (x > (TWO63 - 1n) / 10n) {
      // It's possible for overflow to give a positive number, so take care.
      overflow = true;
      continue;
    }
    const y = x * 10n + BigInt(c!.charCodeAt(0) - 0x30);
    if (y > TWO63) {
      overflow = true;
      continue;
    }
    x = y;
    scale *= 10;
  }
  return { x, scale, rem: s.slice(i) };
}

/** time.ParseDuration(s) in nanoseconds; null when Go returns an error. */
export function parseDuration(s: string): bigint | null {
  // [-+]?([0-9]*(\.[0-9]*)?[a-z]+)+
  let d = 0n;
  let neg = false;
  // Consume [-+]?
  if (s !== '') {
    const c = s[0];
    if (c === '-' || c === '+') {
      neg = c === '-';
      s = s.slice(1);
    }
  }
  // Special case: if all that is left is "0", this is zero.
  if (s === '0') return 0n;
  if (s === '') return null;
  while (s !== '') {
    let v: bigint;
    let f = 0n; // integers before, after decimal point
    let scale = 1; // value = v + f/scale
    // The next character must be [0-9.]
    if (!(s[0] === '.' || isDigit(s[0]))) return null;
    // Consume [0-9]*
    let pl = s.length;
    const li = leadingInt(s);
    if (li === null) return null;
    v = li.x;
    s = li.rem;
    const pre = pl !== s.length; // whether we consumed anything before a period
    // Consume (\.[0-9]*)?
    let post = false;
    if (s !== '' && s[0] === '.') {
      s = s.slice(1);
      pl = s.length;
      const lf = leadingFraction(s);
      f = lf.x;
      scale = lf.scale;
      s = lf.rem;
      post = pl !== s.length;
    }
    if (!pre && !post) return null; // no digits (e.g. ".s" or "-.s")
    // Consume unit.
    let i = 0;
    for (; i < s.length; i++) {
      const c = s[i];
      if (c === '.' || isDigit(c)) break;
    }
    if (i === 0) return null; // missing unit
    const u = s.slice(0, i);
    s = s.slice(i);
    const unit = UNITS[u];
    if (unit === undefined || !Object.hasOwn(UNITS, u)) return null; // unknown unit
    if (v > TWO63 / unit) return null; // overflow
    v *= unit;
    if (f > 0n) {
      // float64 is needed to be nanosecond accurate for fractions of hours.
      // v >= 0 && (f*unit/scale) <= 3.6e+12 (ns/h, h is the largest unit)
      v += BigInt(Math.trunc(Number(f) * (Number(unit) / scale)));
      if (v > TWO63) return null; // overflow
    }
    d += v;
    if (d > TWO63) return null;
  }
  if (neg) return -d;
  if (d > TWO63 - 1n) return null;
  return d;
}
