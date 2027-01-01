import { isDeepStrictEqual } from 'node:util';
import {
  automationHourIntervals,
  automationMinuteIntervals,
  object as record,
  type AutomationHourInterval,
  type AutomationMinuteInterval,
  type AutomationSchedule,
} from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import { latestDue, nextTimerAt, validZone, zonedTime } from '@polyforge/session/host';

export const FIRE_WINDOW_MS = 60_000;
export const CONTINUOUS_BACKOFF_BASE_MS = 10_000;
export const CONTINUOUS_BACKOFF_MAX_MS = 600_000;

const clockPattern = /^([01]\d|2[0-3]):[0-5]\d$/;
const oncePattern = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/;

export type ScheduleEvaluation =
  | { action: 'run'; due: number; nextAt?: number }
  | { action: 'advance'; nextAt: number }
  | { action: 'missed'; due: number; nextAt?: number };

function parseDays(days: unknown): number[] | undefined {
  if (days === undefined) return undefined;
  if (!Array.isArray(days) || !days.length) throw failure(400, '星期至少选一天。');
  const numbers = days.map(day => (typeof day === 'number' && Number.isInteger(day) && day >= 1 && day <= 7 ? day : 0));
  if (numbers.includes(0) || new Set(numbers).size !== numbers.length) {
    throw failure(400, '星期只能选 1 到 7，且不能重复。');
  }
  return numbers.sort((a, b) => a - b);
}

function parseEveryHours(everyHours: unknown): AutomationHourInterval | undefined {
  if (everyHours === undefined) return undefined;
  if (typeof everyHours !== 'number' || !(automationHourIntervals as readonly number[]).includes(everyHours)) {
    throw failure(400, '小时间隔只能选 1、2、3、4、6、8 或 12 小时。');
  }
  return everyHours as AutomationHourInterval;
}

function parseEveryMinutes(everyMinutes: unknown): AutomationMinuteInterval {
  if (typeof everyMinutes !== 'number' || !(automationMinuteIntervals as readonly number[]).includes(everyMinutes)) {
    throw failure(400, '分钟间隔只能选 1、5、10、15 或 30 分钟。');
  }
  return everyMinutes as AutomationMinuteInterval;
}

export function parseOnceTime(at: string, zone: string): number {
  const match = oncePattern.exec(at);
  if (!match) throw failure(400, '单次执行的日期时间要写成 YYYY-MM-DD HH:MM 或 YYYY-MM-DDTHH:MM。');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const check = new Date(Date.UTC(year, month - 1, day));
  const validCalendar =
    check.getUTCFullYear() === year &&
    check.getUTCMonth() + 1 === month &&
    check.getUTCDate() === day &&
    hour >= 0 &&
    hour <= 23 &&
    minute >= 0 &&
    minute <= 59;
  if (!validCalendar) throw failure(400, '单次执行的日期时间无效。');
  if (!validZone(zone)) throw failure(400, '时区名不对。');
  return zonedTime(year, month, day, hour, minute, zone);
}

export function parseSchedule(raw: unknown): AutomationSchedule {
  const data = record(raw);
  if (!data) throw failure(400, '执行计划格式不对。');
  if (data.kind === 'continuous') return { kind: 'continuous' };
  if (data.kind === 'once') {
    if (typeof data.at !== 'string' || typeof data.zone !== 'string') {
      throw failure(400, '单次执行要写明日期时间和时区。');
    }
    parseOnceTime(data.at, data.zone);
    return { kind: 'once', at: data.at, zone: data.zone };
  }
  if (data.kind === 'repeat') {
    if (data.everyMinutes !== undefined) {
      if (data.at !== undefined || data.everyHours !== undefined || data.days !== undefined) {
        throw failure(400, '按分钟重复不能同时设时刻、小时间隔或星期。');
      }
      return { kind: 'repeat', everyMinutes: parseEveryMinutes(data.everyMinutes) };
    }
    if (typeof data.at !== 'string' || !clockPattern.test(data.at)) {
      throw failure(400, '时间要写成 HH:MM，比如 09:00。');
    }
    if (typeof data.zone !== 'string' || !validZone(data.zone)) {
      throw failure(400, '时区名不对。');
    }
    const days = parseDays(data.days);
    const everyHours = parseEveryHours(data.everyHours);
    if (days && everyHours !== undefined) {
      throw failure(400, '星期和小时间隔不能同时设。');
    }
    return {
      kind: 'repeat',
      at: data.at,
      zone: data.zone,
      ...(everyHours !== undefined && { everyHours }),
      ...(days && { days }),
    };
  }
  throw failure(400, '执行计划只能是 repeat、once 或 continuous。');
}

export function sameSchedule(a: AutomationSchedule, b: AutomationSchedule): boolean {
  return isDeepStrictEqual(a, b);
}

export function nextAutomationAt(schedule: AutomationSchedule, after: number): number | undefined {
  if (schedule.kind === 'continuous') return undefined;
  if (schedule.kind === 'once') return parseOnceTime(schedule.at, schedule.zone);
  if ('everyMinutes' in schedule) {
    const stepMs = schedule.everyMinutes * 60_000;
    return (Math.floor(after / stepMs) + 1) * stepMs;
  }
  return nextTimerAt(
    { at: schedule.at, zone: schedule.zone, every: schedule.everyHours, days: schedule.days },
    after,
  );
}

export function evaluateSchedule(schedule: AutomationSchedule, nextAt: number, now: number): ScheduleEvaluation {
  if (schedule.kind === 'once') {
    if (now - nextAt > FIRE_WINDOW_MS) return { action: 'missed', due: nextAt };
    return { action: 'run', due: nextAt };
  }
  if (schedule.kind === 'repeat' && 'everyMinutes' in schedule) {
    const next = nextAutomationAt(schedule, now)!;
    if (now - nextAt > FIRE_WINDOW_MS) return { action: 'advance', nextAt: next };
    return { action: 'run', due: nextAt, nextAt: next };
  }
  if (schedule.kind === 'repeat') {
    const { due, next } = latestDue(
      { at: schedule.at, zone: schedule.zone, every: schedule.everyHours, days: schedule.days },
      nextAt,
      now,
    );
    if (now - due > FIRE_WINDOW_MS) return { action: 'missed', due, nextAt: next };
    return { action: 'run', due, nextAt: next };
  }
  return { action: 'run', due: nextAt };
}

export function continuousBackoffMs(
  failures: number,
  baseMs = CONTINUOUS_BACKOFF_BASE_MS,
  maxMs = CONTINUOUS_BACKOFF_MAX_MS,
): number {
  return Math.min(baseMs * 2 ** Math.max(0, failures - 1), maxMs);
}

export function formatScheduleText(schedule: AutomationSchedule): string {
  if (schedule.kind === 'continuous') return 'continuous';
  if (schedule.kind === 'once') return `once ${schedule.at} (${schedule.zone})`;
  if ('everyMinutes' in schedule) return `every ${schedule.everyMinutes}m`;
  const parts = [`repeat ${schedule.at}`, `(${schedule.zone})`];
  if (schedule.everyHours !== undefined) parts.push(`every ${schedule.everyHours}h`);
  if (schedule.days?.length) parts.push(`days ${schedule.days.join(',')}`);
  return parts.join(' ');
}
