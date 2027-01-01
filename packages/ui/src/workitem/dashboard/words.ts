import type { DashTicket, StartedBy } from '@polyforge/contract';
import type { DashboardRange } from '@polyforge/ui/kit/state';
import { dayText, formatDuration, zonedDayMinute } from '../../kit/format.ts';
import { relativeTime } from '../../kit/session-time.ts';

export const HOUR_MS = 60 * 60_000;
export const DAY_MS = 24 * HOUR_MS;
const MIN_RECORDED_SPAN_MS = 10_000;

const rangeWords: Readonly<Record<DashboardRange, string>> = { today: '今天', '7d': '这 7 天', '30d': '这 30 天' };
const beforeWords: Readonly<Record<DashboardRange, string>> = { today: '比昨天这时', '7d': '比前 7 天', '30d': '比前 30 天' };
const thenWords: Readonly<Record<DashboardRange, string>> = { today: '比今天零点', '7d': '比这 7 天开始时', '30d': '比这 30 天开始时' };

export const rangeWord = (range: DashboardRange): string => rangeWords[range];
export const beforeWord = (range: DashboardRange): string => beforeWords[range];
export const thenWord = (range: DashboardRange): string => thenWords[range];
export const everyWord = (range: DashboardRange): string => (range === 'today' ? '每小时' : '每天');

export function starterLabel(by: StartedBy): string {
  if (by.kind === 'session') return by.title;
  if (by.kind === 'timer') return '定时器';
  if (by.kind === 'event') return '事件';
  return '你';
}

export function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

export function idleDays(movedAt: number, at: DashTicket['at'], now: number): number {
  return at === 'doing' && now - movedAt > DAY_MS ? Math.floor((now - movedAt) / DAY_MS) : 0;
}

export function idleText(movedAt: number, at: DashTicket['at'], now: number): string | undefined {
  const days = idleDays(movedAt, at, now);
  return days > 0 ? `${days} 天没动` : undefined;
}

export function sinceText(since: number | undefined, from: number, prefix = ''): string | undefined {
  return since !== undefined && from < since ? `${prefix}从 ${dayText(since)}起记` : undefined;
}

export function unprojectedText(count: number): string | undefined {
  return count > 0 ? `另有 ${count} 次没有项目` : undefined;
}

export function closedTicketSpanMs(ticket: Pick<DashTicket, 'started' | 'closed'>): number | undefined {
  if (ticket.started === undefined || ticket.closed === undefined) return undefined;
  const span = ticket.closed - ticket.started;
  return span >= MIN_RECORDED_SPAN_MS ? span : undefined;
}

export function ticketSpanText(ticket: Pick<DashTicket, 'started' | 'closed'>, now: number): string {
  if (ticket.closed !== undefined) {
    const span = closedTicketSpanMs(ticket);
    return span === undefined ? '没记开工' : formatDuration(span, true);
  }
  if (ticket.started === undefined) return '还没开工';
  return formatDuration(Math.max(0, now - ticket.started), true);
}

export function whenText(at: number, now: number): string {
  return Math.abs(now - at) < HOUR_MS ? relativeTime(at, now, 'page') : zonedDayMinute(at, undefined, now);
}
