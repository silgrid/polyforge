import type { AgentTimer } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';

export const timerIntervals = [1, 2, 3, 4, 6, 8, 12] as const;
export type TimerSchedule = Pick<AgentTimer, 'at' | 'days' | 'every' | 'zone'>;

const hourMs = 3_600_000;
const dayMs = 86_400_000;
const clockPattern = /^([01]\d|2[0-3]):[0-5]\d$/;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterOf(zone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      hourCycle: 'h23',
    });
    formatters.set(zone, formatter);
  }
  return formatter;
}

export function validZone(zone: string): boolean {
  if (!zone) return false;
  try {
    formatterOf(zone);
    return true;
  } catch {
    return false;
  }
}

export function parseClock(at: unknown): string {
  if (typeof at !== 'string' || !clockPattern.test(at)) throw failure(400, '时间要写成 HH:MM，比如 09:00。');
  return at;
}

export function parseWeekdays(days: unknown): number[] | undefined {
  if (days === undefined) return undefined;
  if (!Array.isArray(days) || !days.length) throw failure(400, '星期至少选一天。');
  const numbers = days.map(day => typeof day === 'number' && Number.isInteger(day) && day >= 1 && day <= 7 ? day : 0);
  if (numbers.includes(0) || new Set(numbers).size !== numbers.length) throw failure(400, '星期只能选 1 到 7，且不能重复。');
  return numbers.sort((a, b) => a - b);
}

function partsIn(ms: number, zone: string) {
  const values = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 };
  for (const part of formatterOf(zone).formatToParts(ms)) {
    if (part.type in values) values[part.type as keyof typeof values] = Number(part.value);
  }
  return values;
}

function offsetOf(ms: number, zone: string): number {
  const p = partsIn(ms, zone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

function matchesWall(ms: number, zone: string, year: number, month: number, day: number, hour: number, minute: number): boolean {
  const p = partsIn(ms, zone);
  return p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute;
}

export function zonedTime(year: number, month: number, day: number, hour: number, minute: number, zone: string): number {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const mid = wall - offsetOf(wall, zone);
  const before = wall - offsetOf(mid - 3 * hourMs, zone);
  if (matchesWall(before, zone, year, month, day, hour, minute)) return before;
  const after = wall - offsetOf(mid + 3 * hourMs, zone);
  return matchesWall(after, zone, year, month, day, hour, minute) ? after : before;
}

function hoursFor(hour: number, every?: number): number[] {
  if (!every) return [hour];
  return Array.from({ length: 24 / every }, (_, index) => (hour % every) + index * every);
}

export function nextTimerAt(schedule: TimerSchedule, after: number): number {
  const [hour, minute] = schedule.at.split(':').map(Number) as [number, number];
  const start = partsIn(after, schedule.zone);
  const hours = hoursFor(hour, schedule.every);
  for (let offset = 0; offset <= 8; offset++) {
    const date = new Date(Date.UTC(start.year, start.month - 1, start.day + offset));
    const weekday = date.getUTCDay() || 7;
    if (schedule.days && !schedule.days.includes(weekday)) continue;
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    for (const candidateHour of hours) {
      const candidate = zonedTime(year, month, day, candidateHour, minute, schedule.zone);
      if (candidate > after) return candidate;
    }
  }
  throw new Error(`Could not compute next time for ${schedule.at} in ${schedule.zone}`);
}

export function latestDue(schedule: TimerSchedule, start: number, now: number): { due: number; next: number } {
  let due = now - start > 8 * dayMs ? nextTimerAt(schedule, now - 8 * dayMs) : start;
  let next = nextTimerAt(schedule, due);
  while (next <= now) {
    due = next;
    next = nextTimerAt(schedule, due);
  }
  return { due, next };
}
