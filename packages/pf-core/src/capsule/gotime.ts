// gotime.ts — time.Parse(time.RFC3339Nano, s) and the instant's RFC3339Nano
// UTC text, as Go has them (polyforge#286 dev.29 B3). Instants are bigint
// nanoseconds since the Unix epoch (Go's time.Time range for these years).
//
// time.Parse with the RFC3339Nano layout tries a strict fast path and falls
// back to the general layout parser, which takes more: a one-digit hour, a
// comma before the fraction, any number of fraction digits (truncated to
// nanoseconds), offsets up to +24:60. parseRFC3339Nano is that general
// parser for this one layout ("2006-01-02T15:04:05.999999999Z07:00"); every
// stamp the fast path takes it takes the same way. conformance/tables/
// capsule-vectors.json (awaiting_since) pins it against Go.

const NS_PER_S = 1_000_000_000n;

function isDigit(s: string, i: number): boolean {
  const c = s.charCodeAt(i);
  return c >= 0x30 && c <= 0x39;
}

/** getnum: one or two digits (fixed: exactly two); null when s does not start with a digit. */
function getnum(s: string, fixed: boolean): [number, string] | null {
  if (!isDigit(s, 0)) return null;
  if (!isDigit(s, 1)) return fixed ? null : [s.charCodeAt(0) - 48, s.slice(1)];
  return [(s.charCodeAt(0) - 48) * 10 + (s.charCodeAt(1) - 48), s.slice(2)];
}

function isLeap(y: number): boolean {
  return y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
}

function daysIn(month: number, year: number): number {
  if (month === 2) return isLeap(year) ? 29 : 28;
  return [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
}

/** Days from 1970-01-01 to the proleptic Gregorian date. */
function daysFromCivil(y: number, m: number, d: number): number {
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

/** The instant time.Parse(time.RFC3339Nano, s) answers, or null where it answers an error. */
export function parseRFC3339Nano(s: string): bigint | null {
  let v = s;
  const lit = (c: string): boolean => {
    if (v[0] !== c) return false;
    v = v.slice(1);
    return true;
  };
  // 2006
  if (v.length < 4 || !isDigit(v, 0) || !/^[0-9]{4}$/.test(v.slice(0, 4))) return null;
  const year = Number(v.slice(0, 4));
  v = v.slice(4);
  if (!lit('-')) return null;
  // 01
  let r = getnum(v, true);
  if (!r) return null;
  const month = r[0];
  v = r[1];
  if (month <= 0 || month > 12) return null;
  if (!lit('-')) return null;
  // 02 (validated against the month at the end)
  r = getnum(v, true);
  if (!r) return null;
  const day = r[0];
  v = r[1];
  if (!lit('T')) return null;
  // 15: one or two digits
  r = getnum(v, false);
  if (!r) return null;
  const hour = r[0];
  v = r[1];
  if (hour >= 24) return null;
  if (!lit(':')) return null;
  // 04
  r = getnum(v, true);
  if (!r) return null;
  const min = r[0];
  v = r[1];
  if (min >= 60) return null;
  if (!lit(':')) return null;
  // 05
  r = getnum(v, true);
  if (!r) return null;
  const sec = r[0];
  v = r[1];
  if (sec >= 60) return null;
  // .999999999: optional; any number of digits, nanoseconds kept
  let nsec = 0;
  if (v.length >= 2 && (v[0] === '.' || v[0] === ',') && isDigit(v, 1)) {
    let i = 0;
    while (i + 1 < v.length && isDigit(v, i + 1)) i++;
    const digits = v.slice(1, Math.min(1 + i, 10));
    nsec = Number(digits) * 10 ** (9 - digits.length);
    v = v.slice(1 + i);
  }
  // Z07:00
  let offset = 0;
  if (v[0] === 'Z') {
    v = v.slice(1);
  } else {
    if (v.length < 6 || v[3] !== ':') return null;
    const sign = v[0];
    const hr = getnum(v.slice(1, 3), true);
    const mm = getnum(v.slice(4, 6), true);
    v = v.slice(6);
    if (!hr || !mm || hr[0] > 24 || mm[0] > 60) return null;
    offset = (hr[0] * 60 + mm[0]) * 60;
    if (sign === '-') offset = -offset;
    else if (sign !== '+') return null;
  }
  if (v.length > 0) return null;
  if (day < 1 || day > daysIn(month, year)) return null;
  const secs = BigInt(daysFromCivil(year, month, day)) * 86400n + BigInt(hour * 3600 + min * 60 + sec - offset);
  return secs * NS_PER_S + BigInt(nsec);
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
