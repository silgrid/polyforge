// gotime.ts — the time.Time values yaml.v3 v3.0.1 resolves timestamps to
// (polyforge#286 dev.29 B1): resolve.go's parseTimestamp (Copyright (c)
// 2011-2019 Canonical Ltd, Apache-2.0) over an emulation of Go 1.26's
// time.Parse for exactly its four layouts, plus the two renderings anything
// downstream needs: Format(time.RFC3339Nano) and GoString (%#v). Ported
// from Go's src/time/format.go, format_rfc3339.go, zoneinfo.go; Copyright
// The Go Authors, BSD-style license.
//
// Zones: time.Parse gives time.UTC for "Z" and for a layout without a zone.
// For a numeric offset it gives time.Local when Local has that offset at
// that instant, else FixedZone("", offset). Known gap: TS cannot know the
// Go process's Local; it is taken to be UTC (TZ unset, /etc/localtime =
// Etc/UTC, as in the dev containers), so offset 0 → 'Local' and any other
// offset → 'Fixed'. Only GoString ("time.Local" vs `time.Location("")`)
// and map-key identity can tell; the instant, the wall clock and the
// RFC 3339 text are the same either way.

const LONG_MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

let fixedSeq = 0;

/** days since 1970-01-01 of a proleptic Gregorian civil date. */
function daysFromCivil(y: number, m: number, d: number): number {
  y -= m <= 2 ? 1 : 0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function pad(n: number, width: number): string {
  let s = String(n);
  while (s.length < width) s = '0' + s;
  return s;
}

/** A Go time.Time (no monotonic reading), as time.Parse returns it. */
export class GoTime {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly nanosecond: number;
  /** seconds east of UTC */
  readonly offset: number;
  /** time.UTC, time.Local, or a FixedZone(zoneName, offset) */
  readonly loc: 'UTC' | 'Local' | 'Fixed';
  readonly zoneName: string;
  private readonly ident: string;

  constructor(
    year: number, month: number, day: number, hour: number, minute: number, second: number,
    nanosecond: number, offset: number, loc: 'UTC' | 'Local' | 'Fixed', zoneName: string,
  ) {
    this.year = year;
    this.month = month;
    this.day = day;
    this.hour = hour;
    this.minute = minute;
    this.second = second;
    this.nanosecond = nanosecond;
    this.offset = offset;
    this.loc = loc;
    this.zoneName = zoneName;
    // Go's == on time.Time compares the instant and the *Location pointer.
    // FixedZone("", h*3600) for -12 <= h <= 14 is one cached Location per
    // hour; any other fixed zone is a fresh pointer per Parse.
    const instant = `${this.unixSeconds()}:${nanosecond}`;
    if (loc === 'UTC') this.ident = 'U' + instant;
    else if (loc === 'Local') this.ident = 'L' + instant;
    else {
      const hour = Math.trunc(Math.trunc(offset / 60) / 60);
      if (zoneName === '' && hour >= -12 && hour <= 14 && hour * 3600 === offset) this.ident = `F${offset}:${instant}`;
      else this.ident = 'X' + fixedSeq++;
    }
  }

  /** Seconds since the Unix epoch of the instant. */
  unixSeconds(): number {
    const days = daysFromCivil(this.year, this.month, this.day);
    return days * 86400 + this.hour * 3600 + this.minute * 60 + this.second - this.offset;
  }

  /** t.Format(time.RFC3339Nano): Time.appendFormatRFC3339(b, true). */
  rfc3339Nano(): string {
    let s = `${pad(this.year, 4)}-${pad(this.month, 2)}-${pad(this.day, 2)}T` +
      `${pad(this.hour, 2)}:${pad(this.minute, 2)}:${pad(this.second, 2)}`;
    if (this.nanosecond !== 0) {
      // appendNano with stdFracSecond9: trailing zeros trimmed
      let frac = pad(this.nanosecond, 9);
      while (frac.endsWith('0')) frac = frac.slice(0, -1);
      s += '.' + frac;
    }
    if (this.offset === 0) return s + 'Z';
    let zone = Math.trunc(this.offset / 60); // convert to minutes
    if (zone < 0) {
      s += '-';
      zone = -zone;
    } else {
      s += '+';
    }
    return s + pad(Math.trunc(zone / 60), 2) + ':' + pad(zone % 60, 2);
  }

  /** t.GoString(), what fmt's %#v prints. */
  goString(): string {
    let loc: string;
    if (this.loc === 'UTC') loc = 'time.UTC';
    else if (this.loc === 'Local') loc = 'time.Local';
    else loc = 'time.Location(' + timeQuote(this.zoneName) + ')';
    return `time.Date(${this.year}, time.${LONG_MONTHS[this.month - 1]}, ${this.day}, ${this.hour}, ` +
      `${this.minute}, ${this.second}, ${this.nanosecond}, ${loc})`;
  }

  /** Identity for Go's == on time.Time (as a map key). */
  key(): string {
    return this.ident;
  }
}

/** time.quote: the time package's own small quoting (ASCII printable kept). */
function timeQuote(s: string): string {
  let out = '"';
  for (const ch of new TextEncoder().encode(s)) {
    if (ch >= 0x80 || ch < 0x20) {
      out += '\\x' + '0123456789abcdef'[ch >> 4] + '0123456789abcdef'[ch & 15];
    } else {
      if (ch === 0x22 || ch === 0x5c) out += '\\';
      out += String.fromCharCode(ch);
    }
  }
  return out + '"';
}

function isLeap(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

/** time.daysIn. */
function daysIn(month: number, year: number): number {
  if (month === 2 && isLeap(year)) return 29;
  return [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
}

function isDigitAt(s: string, i: number): boolean {
  if (s.length <= i) return false;
  const c = s.charCodeAt(i);
  return c >= 0x30 && c <= 0x39;
}

/** time.getnum: one or two digits (two required when fixed). */
function getnum(s: string, fixed: boolean): { n: number; rest: string; ok: boolean } {
  if (!isDigitAt(s, 0)) return { n: 0, rest: s, ok: false };
  if (!isDigitAt(s, 1)) {
    if (fixed) return { n: 0, rest: s, ok: false };
    return { n: s.charCodeAt(0) - 0x30, rest: s.slice(1), ok: true };
  }
  return { n: (s.charCodeAt(0) - 0x30) * 10 + (s.charCodeAt(1) - 0x30), rest: s.slice(2), ok: true };
}

/** time.cutspace. */
function cutspace(s: string): string {
  let i = 0;
  while (i < s.length && s[i] === ' ') i++;
  return s.slice(i);
}

/** time.skip: match a layout's literal prefix; a space matches any run of spaces. */
function skip(value: string, prefix: string): string | null {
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

/** time.parseNanoseconds: value[0] is '.' or ','; digits beyond 9 are dropped. */
function parseNanoseconds(value: string, nbytes: number): number | null {
  if (value[0] !== '.' && value[0] !== ',') return null;
  if (nbytes > 10) {
    value = value.slice(0, 10);
    nbytes = 10;
  }
  const digits = value.slice(1, nbytes);
  // atoi of an all-digit string (leadingInt cannot overflow on 9 digits)
  if (!/^[0-9]*$/.test(digits)) return null;
  let ns = digits === '' ? 0 : Number(digits);
  for (let i = 0; i < 10 - nbytes; i++) ns *= 10;
  return ns;
}

// The chunks of yaml.v3's allowedTimestampFormats, as time.nextStdChunk
// splits them: a literal prefix, then a std element.
type Std = 'year4' | 'month' | 'day' | 'hour' | 'minute' | 'second' | 'frac9' | 'tzColon';
type Layout = { prefix: string; std: Std }[];

const LAYOUTS: Layout[] = [
  // "2006-1-2T15:4:5.999999999Z07:00"
  [
    { prefix: '', std: 'year4' }, { prefix: '-', std: 'month' }, { prefix: '-', std: 'day' },
    { prefix: 'T', std: 'hour' }, { prefix: ':', std: 'minute' }, { prefix: ':', std: 'second' },
    { prefix: '', std: 'frac9' }, { prefix: '', std: 'tzColon' },
  ],
  // "2006-1-2t15:4:5.999999999Z07:00"
  [
    { prefix: '', std: 'year4' }, { prefix: '-', std: 'month' }, { prefix: '-', std: 'day' },
    { prefix: 't', std: 'hour' }, { prefix: ':', std: 'minute' }, { prefix: ':', std: 'second' },
    { prefix: '', std: 'frac9' }, { prefix: '', std: 'tzColon' },
  ],
  // "2006-1-2 15:4:5.999999999"
  [
    { prefix: '', std: 'year4' }, { prefix: '-', std: 'month' }, { prefix: '-', std: 'day' },
    { prefix: ' ', std: 'hour' }, { prefix: ':', std: 'minute' }, { prefix: ':', std: 'second' },
    { prefix: '', std: 'frac9' },
  ],
  // "2006-1-2"
  [{ prefix: '', std: 'year4' }, { prefix: '-', std: 'month' }, { prefix: '-', std: 'day' }],
];

/** time.Parse(layout, value) for one of the four layouts; null = Parse failed. */
function parseLayout(layout: Layout, value: string): GoTime | null {
  let year = 0;
  let month = -1;
  let day = -1;
  let hour = 0;
  let min = 0;
  let sec = 0;
  let nsec = 0;
  let utc = false;
  let zoneOffset = -1;
  for (const chunk of layout) {
    const v = skip(value, chunk.prefix);
    if (v === null) return null;
    value = v;
    let ok = true;
    let rangeErr = false;
    switch (chunk.std) {
      case 'year4':
        if (value.length < 4 || !isDigitAt(value, 0)) {
          ok = false;
          break;
        }
        if (!/^[0-9]{4}$/.test(value.slice(0, 4))) {
          ok = false; // atoi of e.g. "20x1"
          break;
        }
        year = Number(value.slice(0, 4));
        value = value.slice(4);
        break;
      case 'month': {
        const g = getnum(value, false);
        month = g.n;
        value = g.rest;
        ok = g.ok;
        if (ok && (month <= 0 || month > 12)) rangeErr = true;
        break;
      }
      case 'day': {
        const g = getnum(value, false);
        day = g.n;
        value = g.rest;
        ok = g.ok;
        break;
      }
      case 'hour': {
        const g = getnum(value, false);
        hour = g.n;
        value = g.rest;
        ok = g.ok;
        if (hour < 0 || hour >= 24) rangeErr = true;
        break;
      }
      case 'minute': {
        const g = getnum(value, false);
        min = g.n;
        value = g.rest;
        ok = g.ok;
        if (min < 0 || min >= 60) rangeErr = true;
        break;
      }
      case 'second': {
        const g = getnum(value, false);
        sec = g.n;
        value = g.rest;
        ok = g.ok;
        if (!ok) break;
        if (sec < 0 || sec >= 60) rangeErr = true;
        // The layout always has .999999999 next: Parse proceeds normally.
        break;
      }
      case 'frac9': {
        if (value.length < 2 || (value[0] !== '.' && value[0] !== ',') || !isDigitAt(value, 1)) {
          break; // Fractional second omitted.
        }
        let i = 0;
        while (i + 1 < value.length && isDigitAt(value, i + 1)) i++;
        const ns = parseNanoseconds(value, 1 + i);
        if (ns === null) {
          ok = false;
          break;
        }
        nsec = ns;
        value = value.slice(1 + i);
        break;
      }
      case 'tzColon': {
        if (value.length >= 1 && value[0] === 'Z') {
          value = value.slice(1);
          utc = true;
          break;
        }
        if (value.length < 6 || value[3] !== ':') {
          ok = false;
          break;
        }
        const sign = value[0];
        const hh = value.slice(1, 3);
        const mm = value.slice(4, 6);
        value = value.slice(6);
        const h = getnum(hh, true);
        const hr = h.n;
        let m = 0;
        ok = h.ok;
        if (ok) {
          const g = getnum(mm, true);
          m = g.n;
          ok = g.ok;
        }
        // The range test uses > rather than >=: offsets of 24 hours or 60
        // minutes are accepted.
        if (hr > 24 || m > 60) rangeErr = true;
        zoneOffset = (hr * 60 + m) * 60;
        if (sign === '-') zoneOffset = -zoneOffset;
        else if (sign !== '+') ok = false;
        break;
      }
    }
    if (rangeErr) return null;
    if (!ok) return null;
  }
  if (value.length !== 0) return null; // extra text
  if (month < 0) month = 1;
  if (day < 0) day = 1;
  // Validate the day of the month.
  if (day < 1 || day > daysIn(month, year)) return null;
  if (utc) return new GoTime(year, month, day, hour, min, sec, nsec, 0, 'UTC', '');
  if (zoneOffset !== -1) {
    // Local is taken to be UTC (see the header): it matches offset 0 only.
    if (zoneOffset === 0) return new GoTime(year, month, day, hour, min, sec, nsec, 0, 'Local', '');
    return new GoTime(year, month, day, hour, min, sec, nsec, zoneOffset, 'Fixed', '');
  }
  return new GoTime(year, month, day, hour, min, sec, nsec, 0, 'UTC', '');
}

/** yaml.v3 parseTimestamp: "YYYY-" then time.Parse with each allowed format. */
export function parseTimestamp(s: string): GoTime | null {
  // Quick check: all date formats start with YYYY-.
  let i = 0;
  for (; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x30 || c > 0x39) break;
  }
  if (i !== 4 || i === s.length || s[i] !== '-') return null;
  for (const layout of LAYOUTS) {
    const t = parseLayout(layout, s);
    if (t !== null) return t;
  }
  return null;
}
