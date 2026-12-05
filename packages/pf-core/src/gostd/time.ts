// time.ts — Go 1.26's time.Parse for the layouts the TS pf reads (yaml.v3's
// timestamp formats, time.RFC3339Nano) and the RFC3339Nano UTC text of an
// instant (polyforge#286 dev.29 B1/B3; one parser since dev.30 GOSTD),
// ported from src/time/format.go; Copyright The Go Authors, BSD-style
// license. Pinned by conformance/tables/capsule-vectors.json
// (awaiting_since) and test/yaml-leaf.test.ts. Instants are bigint
// nanoseconds since the Unix epoch.
//
// time.Parse with the RFC3339Nano layout tries a strict fast path and falls
// back to the general layout parser, which takes more: a one-digit hour, a
// comma before the fraction, any number of fraction digits (truncated to
// nanoseconds), offsets up to +24:60. parseLayout is that general parser;
// every stamp the fast path takes it takes the same way.

/** A layout element (time's std values): "2006", "1"/"01", "2"/"02", "15", "4"/"04", "5"/"05", ".999999999", "Z07:00". */
export type Std = 'year' | 'month' | 'zeroMonth' | 'day' | 'zeroDay' | 'hour' | 'minute' | 'zeroMinute' | 'second' | 'zeroSecond' | 'frac9' | 'colonTZ';

/** A layout as time.nextStdChunk splits it: each element's literal prefix, then the element. */
export type Layout = readonly { readonly prefix: string; readonly std: Std }[];

/** What time.Parse read: the wall clock, and the zone (utc for "Z"; offset in seconds east for a numeric zone, null for none). */
export interface ParsedTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  nanosecond: number;
  utc: boolean;
  offset: number | null;
}

/** time.RFC3339Nano: "2006-01-02T15:04:05.999999999Z07:00". */
export const RFC3339Nano: Layout = [
  { prefix: '', std: 'year' }, { prefix: '-', std: 'zeroMonth' }, { prefix: '-', std: 'zeroDay' },
  { prefix: 'T', std: 'hour' }, { prefix: ':', std: 'zeroMinute' }, { prefix: ':', std: 'zeroSecond' },
  { prefix: '', std: 'frac9' }, { prefix: '', std: 'colonTZ' },
];

const NS_PER_S = 1_000_000_000n;

function isDigitAt(s: string, i: number): boolean {
  if (s.length <= i) return false;
  const c = s.charCodeAt(i);
  return c >= 0x30 && c <= 0x39;
}

/** time.getnum: one or two digits (two required when fixed); null when s does not start with a digit. */
function getnum(s: string, fixed: boolean): [number, string] | null {
  if (!isDigitAt(s, 0)) return null;
  if (!isDigitAt(s, 1)) return fixed ? null : [s.charCodeAt(0) - 0x30, s.slice(1)];
  return [(s.charCodeAt(0) - 0x30) * 10 + (s.charCodeAt(1) - 0x30), s.slice(2)];
}

/** time.skip: match a layout's literal prefix; a space matches any run of spaces. */
function skip(value: string, prefix: string): string | null {
  const cutspace = (s: string): string => s.replace(/^ +/, '');
  while (prefix.length > 0) {
    if (prefix[0] === ' ') {
      if (value.length > 0 && value[0] !== ' ') return null;
      prefix = cutspace(prefix);
      value = cutspace(value);
      continue;
    }
    if (value.length === 0 || value[0] !== prefix[0]) return null;
    prefix = prefix.slice(1);
    value = value.slice(1);
  }
  return value;
}

function isLeap(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

/** time.daysIn. */
function daysIn(month: number, year: number): number {
  if (month === 2 && isLeap(year)) return 29;
  return [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
}

/** Days from 1970-01-01 to a proleptic Gregorian civil date. */
export function daysFromCivil(y: number, m: number, d: number): number {
  y -= m <= 2 ? 1 : 0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function civilFromDays(z: number): [number, number, number] {
  z += 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  return [yoe + era * 400 + (m <= 2 ? 1 : 0), m, d];
}

/** time.Parse(layout, value): what it read, or null where it answers an error. */
export function parseLayout(layout: Layout, value: string): ParsedTime | null {
  const t: ParsedTime = { year: 0, month: -1, day: -1, hour: 0, minute: 0, second: 0, nanosecond: 0, utc: false, offset: null };
  for (const chunk of layout) {
    const v = skip(value, chunk.prefix);
    if (v === null) return null;
    value = v;
    let r: [number, string] | null;
    switch (chunk.std) {
      case 'year':
        // atoi of four bytes that start with a digit (e.g. "20x1" fails)
        if (!/^[0-9]{4}/.test(value)) return null;
        t.year = Number(value.slice(0, 4));
        value = value.slice(4);
        break;
      case 'month':
      case 'zeroMonth':
        if ((r = getnum(value, chunk.std === 'zeroMonth')) === null || r[0] <= 0 || r[0] > 12) return null;
        [t.month, value] = r;
        break;
      case 'day':
      case 'zeroDay':
        // validated against the month at the end
        if ((r = getnum(value, chunk.std === 'zeroDay')) === null) return null;
        [t.day, value] = r;
        break;
      case 'hour':
        if ((r = getnum(value, false)) === null || r[0] >= 24) return null;
        [t.hour, value] = r;
        break;
      case 'minute':
      case 'zeroMinute':
        if ((r = getnum(value, chunk.std === 'zeroMinute')) === null || r[0] >= 60) return null;
        [t.minute, value] = r;
        break;
      case 'second':
      case 'zeroSecond':
        // the layouts here always have .999999999 next: Parse proceeds normally
        if ((r = getnum(value, chunk.std === 'zeroSecond')) === null || r[0] >= 60) return null;
        [t.second, value] = r;
        break;
      case 'frac9': {
        // optional; any number of digits, nanoseconds kept (parseNanoseconds)
        if (value.length < 2 || (value[0] !== '.' && value[0] !== ',') || !isDigitAt(value, 1)) break;
        let i = 0;
        while (i + 1 < value.length && isDigitAt(value, i + 1)) i++;
        const digits = value.slice(1, Math.min(1 + i, 10));
        t.nanosecond = Number(digits) * 10 ** (9 - digits.length);
        value = value.slice(1 + i);
        break;
      }
      case 'colonTZ': {
        if (value[0] === 'Z') {
          value = value.slice(1);
          t.utc = true;
          break;
        }
        if (value.length < 6 || value[3] !== ':') return null;
        const sign = value[0];
        const hr = getnum(value.slice(1, 3), true);
        const mm = getnum(value.slice(4, 6), true);
        value = value.slice(6);
        // the range test uses > rather than >=: offsets of 24 hours or 60 minutes are accepted
        if (hr === null || mm === null || hr[0] > 24 || mm[0] > 60) return null;
        if (sign !== '+' && sign !== '-') return null;
        const offset = (hr[0] * 60 + mm[0]) * 60;
        t.offset = sign === '-' ? -offset : offset;
        break;
      }
    }
  }
  if (value.length !== 0) return null; // extra text
  if (t.month < 0) t.month = 1;
  if (t.day < 0) t.day = 1;
  if (t.day < 1 || t.day > daysIn(t.month, t.year)) return null; // day out of range
  return t;
}

/** The instant of a parsed time, in nanoseconds since the Unix epoch. */
export function unixNano(t: ParsedTime): bigint {
  const secs = BigInt(daysFromCivil(t.year, t.month, t.day)) * 86400n + BigInt(t.hour * 3600 + t.minute * 60 + t.second - (t.offset ?? 0));
  return secs * NS_PER_S + BigInt(t.nanosecond);
}

/** The instant time.Parse(time.RFC3339Nano, s) answers, or null where it answers an error. */
export function parseRFC3339Nano(s: string): bigint | null {
  const t = parseLayout(RFC3339Nano, s);
  return t === null ? null : unixNano(t);
}

/** The instant as time.Time.UTC().Format(time.RFC3339Nano) writes it. */
export function formatRFC3339NanoUTC(ns: bigint): string {
  let secs = ns / NS_PER_S;
  let frac = ns % NS_PER_S;
  if (frac < 0n) {
    frac += NS_PER_S;
    secs -= 1n;
  }
  let days = secs / 86400n;
  let rem = secs % 86400n;
  if (rem < 0n) {
    rem += 86400n;
    days -= 1n;
  }
  const [y, m, d] = civilFromDays(Number(days));
  const t = Number(rem);
  const p2 = (n: number) => String(n).padStart(2, '0');
  const year = y < 0 ? '-' + String(-y).padStart(4, '0') : String(y).padStart(4, '0');
  let out = `${year}-${p2(m)}-${p2(d)}T${p2(Math.floor(t / 3600))}:${p2(Math.floor(t / 60) % 60)}:${p2(t % 60)}`;
  if (frac !== 0n) out += '.' + frac.toString().padStart(9, '0').replace(/0+$/, '');
  return out + 'Z';
}
