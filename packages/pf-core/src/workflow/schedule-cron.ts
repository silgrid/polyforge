// schedule-cron.ts — the two trigger grammars of a schedule: an interval (`every: 30s|10m|2h`) and a five-field cron
// expression evaluated in UTC, so every host of a team computes the same fire times whatever its local zone.
//
// Cron fields: minute (0-59), hour (0-23), day of month (1-31), month (1-12), day of week (0-7, 0 and 7 are Sunday);
// each field is `*`, a value, a range `a-b`, a list `a,b`, and any of them with a step `/n`. When both day fields are
// restricted a day matches either of them (the classic cron rule); names (JAN, MON) and `@daily` are not taken.

/** The interval bounds: a user schedule fires at most every 30 s, a built-in one every second; at least daily. */
export const MinEveryMs = 30_000;
export const MinBuiltinEveryMs = 1_000;
export const MaxEveryMs = 24 * 3_600_000;

const durationRe = /^([1-9][0-9]{0,6})(s|m|h)$/;

/** parseDuration: `<n>s|m|h` in milliseconds, null when malformed. */
export function parseDuration(v: string): number | null {
  const m = durationRe.exec(v);
  if (m === null) return null;
  const n = Number(m[1]);
  return n * (m[2] === 's' ? 1_000 : m[2] === 'm' ? 60_000 : 3_600_000);
}

/** One parsed cron expression: the allowed values of each field, and whether each day field was restricted. */
export interface Cron {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly days: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly weekdays: ReadonlySet<number>;
  readonly dayRestricted: boolean;
  readonly weekdayRestricted: boolean;
}

function field(text: string, lo: number, hi: number, name: string): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(',')) {
    const [range, stepText] = part.split('/') as [string, string | undefined];
    let step = 1;
    if (stepText !== undefined) {
      if (!/^[1-9][0-9]*$/.test(stepText)) throw new Error(`${name}: step ${JSON.stringify(stepText)} is not a positive integer`);
      step = Number(stepText);
    }
    let a: number;
    let b: number;
    if (range === '*') {
      a = lo;
      b = hi;
    } else {
      const m = /^([0-9]{1,2})(?:-([0-9]{1,2}))?$/.exec(range);
      if (m === null) throw new Error(`${name}: ${JSON.stringify(part)} is not *, a value or a range`);
      a = Number(m[1]);
      b = m[2] === undefined ? (stepText === undefined ? a : hi) : Number(m[2]);
      if (a < lo || b > hi || a > b) throw new Error(`${name}: ${JSON.stringify(part)} is outside ${lo}-${hi}`);
    }
    for (let v = a; v <= b; v += step) out.add(v);
  }
  return out;
}

/** parseCron: the five-field expression, or a thrown Error naming the bad field. */
export function parseCron(expr: string): Cron {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) throw new Error(`want 5 fields (minute hour day-of-month month day-of-week), got ${f.length}`);
  const weekdays = field(f[4]!, 0, 7, 'day of week');
  if (weekdays.delete(7)) weekdays.add(0);
  return {
    minutes: field(f[0]!, 0, 59, 'minute'),
    hours: field(f[1]!, 0, 23, 'hour'),
    days: field(f[2]!, 1, 31, 'day of month'),
    months: field(f[3]!, 1, 12, 'month'),
    weekdays,
    dayRestricted: f[2] !== '*',
    weekdayRestricted: f[4] !== '*',
  };
}

/** cronMatches: whether the UTC minute holding t is one the expression fires at. */
export function cronMatches(c: Cron, t: Date): boolean {
  if (!c.minutes.has(t.getUTCMinutes()) || !c.hours.has(t.getUTCHours()) || !c.months.has(t.getUTCMonth() + 1)) return false;
  const dom = c.days.has(t.getUTCDate());
  const dow = c.weekdays.has(t.getUTCDay());
  if (c.dayRestricted && c.weekdayRestricted) return dom || dow;
  return dom && dow;
}

/** nextCron: the first fire strictly after `after` (minute resolution), or null when none falls within ~4 years. */
export function nextCron(c: Cron, after: Date): Date | null {
  const t = new Date(Math.floor(after.getTime() / 60_000) * 60_000 + 60_000);
  for (let i = 0; i < 4 * 366 * 24 * 60; i++) {
    if (!c.months.has(t.getUTCMonth() + 1)) {
      t.setUTCMonth(t.getUTCMonth() + 1, 1);
      t.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (cronMatches(c, t)) return t;
    t.setTime(t.getTime() + 60_000);
  }
  return null;
}
