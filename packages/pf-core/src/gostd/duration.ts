// duration.ts — Go 1.26's time.ParseDuration and time.Duration.String
// (polyforge#286 dev.29 B1/B2/B3/C0; one copy since dev.30 GOSTD), ported
// from time/format.go and time/time.go with uint64 arithmetic as BigInt;
// Copyright The Go Authors, BSD-style license. Pinned by conformance/tables/
// b2-gocompat-vectors.json, c0-flag-vectors.json and aihubclient-vectors.json
// (test/gostd-vectors.test.ts). A Duration is int64 nanoseconds: bigint.

const ONE_63 = 1n << 63n;

const UNITS: ReadonlyMap<string, bigint> = new Map([
  ['ns', 1n],
  ['us', 1000n],
  ['µs', 1000n], // U+00B5 micro sign
  ['μs', 1000n], // U+03BC Greek small letter mu
  ['ms', 1000000n],
  ['s', 1000000000n],
  ['m', 60000000000n],
  ['h', 3600000000000n],
]);

const isDigit = (c: string): boolean => c >= '0' && c <= '9';

/** time.ParseDuration: nanoseconds, or null where Go returns an error. */
export function parseDuration(orig: string): bigint | null {
  let s = orig;
  let d = 0n;
  let neg = false;
  if (s !== '' && (s[0] === '-' || s[0] === '+')) {
    neg = s[0] === '-';
    s = s.slice(1);
  }
  if (s === '0') return 0n;
  if (s === '') return null;
  while (s !== '') {
    let v = 0n;
    let f = 0n;
    let scale = 1;
    if (!(s[0] === '.' || isDigit(s[0]!))) return null;
    // leadingInt
    let i = 0;
    for (; i < s.length && isDigit(s[i]!); i++) {
      if (v > ONE_63 / 10n) return null;
      v = v * 10n + BigInt(s.charCodeAt(i) - 48);
      if (v > ONE_63) return null;
    }
    const pre = i > 0;
    s = s.slice(i);
    let post = false;
    if (s !== '' && s[0] === '.') {
      s = s.slice(1);
      // leadingFraction
      let j = 0;
      let overflow = false;
      for (; j < s.length && isDigit(s[j]!); j++) {
        if (overflow) continue;
        if (f > (ONE_63 - 1n) / 10n) {
          overflow = true;
          continue;
        }
        const y = f * 10n + BigInt(s.charCodeAt(j) - 48);
        if (y > ONE_63) {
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
    for (; k < s.length; k++) {
      const c = s[k]!;
      if (c === '.' || isDigit(c)) break;
    }
    if (k === 0) return null;
    const unit = UNITS.get(s.slice(0, k));
    s = s.slice(k);
    if (unit === undefined) return null;
    if (v > ONE_63 / unit) return null;
    v *= unit;
    if (f > 0n) {
      // float64(f) * (float64(unit) / scale), truncated to uint64, as Go computes it
      v += BigInt(Math.trunc(Number(f) * (Number(unit) / scale)));
      if (v > ONE_63) return null;
    }
    d += v;
    if (d > ONE_63) return null;
  }
  if (neg) return -d;
  if (d > ONE_63 - 1n) return null;
  return d;
}

/** time.Duration(ns).String(); ns is wrapped to int64 first. */
export function formatDuration(ns: bigint): string {
  const d = BigInt.asIntN(64, ns);
  const neg = d < 0n;
  let u = neg ? -d : d;
  let out: string;
  if (u < 1000000000n) {
    let prec: number;
    let unit: string;
    if (u === 0n) return '0s';
    if (u < 1000n) {
      prec = 0;
      unit = 'ns';
    } else if (u < 1000000n) {
      prec = 3;
      unit = 'µs';
    } else {
      prec = 6;
      unit = 'ms';
    }
    const [frac, rest] = fmtFrac(u, prec);
    out = rest.toString() + frac + unit;
  } else {
    const [frac, rest] = fmtFrac(u, 9);
    u = rest;
    out = (u % 60n).toString() + frac + 's';
    u /= 60n;
    if (u > 0n) {
      out = (u % 60n).toString() + 'm' + out;
      u /= 60n;
      if (u > 0n) out = u.toString() + 'h' + out;
    }
  }
  return neg ? '-' + out : out;
}

/** Go's fmtFrac: ".ddd" of v/10^prec without trailing zeros ("" when zero), and v/10^prec. */
function fmtFrac(v: bigint, prec: number): [string, bigint] {
  let digits = '';
  let print = false;
  for (let i = 0; i < prec; i++) {
    const digit = v % 10n;
    print = print || digit !== 0n;
    if (print) digits = digit.toString() + digits;
    v /= 10n;
  }
  return [print ? '.' + digits : '', v];
}

/** time.Duration.String of a millisecond count (a fraction carries the nanoseconds, rounded). */
export function formatDurationMs(ms: number): string {
  return formatDuration(BigInt(Math.round(ms * 1e6)));
}
