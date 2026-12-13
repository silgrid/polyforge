// YAML timestamps retain the written zone for rendering and map keys.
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
    const date = new Date(0);
    date.setUTCFullYear(this.year, this.month - 1, this.day);
    date.setUTCHours(this.hour, this.minute, this.second);
    return date.getTime() / 1000 - this.offset;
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

const timestamp = /^(\d{4})-(\d\d?)-(\d\d?)(?:([Tt]| +)(\d\d?):(\d\d?):(\d\d?)(?:[.,](\d+))?(Z|[+-]\d\d:\d\d)?)?$/;

export function parseTimestamp(s: string): GoTime | null {
  const m = timestamp.exec(s);
  if (!m) return null;
  const [, year, month, day, separator, hour = '0', minute = '0', second = '0', fraction = '', zone] = m;
  if (Boolean(zone) !== (separator === 'T' || separator === 't')) return null;
  const date = new Date(0);
  date.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  if (date.getUTCMonth() + 1 !== Number(month) || date.getUTCDate() !== Number(day)) return null;
  if (+hour > 23 || +minute > 59 || +second > 59) return null;
  const nanos = Number(fraction.slice(0, 9).padEnd(9, '0'));
  let offset = 0;
  const numeric = zone && zone !== 'Z';
  if (zone && numeric) {
    const h = Number(zone.slice(1, 3)), min = Number(zone.slice(4));
    if (h > 24 || min > 60) return null;
    offset = (zone[0] === '-' ? -60 : 60) * (h * 60 + min);
  }
  return new GoTime(Number(year), Number(month), Number(day), +hour, +minute, +second, nanos, offset,
    offset ? 'Fixed' : numeric ? 'Local' : 'UTC', '');
}
