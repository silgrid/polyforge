import type { ChartTone } from './colors.ts';

export type ChartRange = 'today' | '7d' | '30d';

export interface TimeBucket {
  from: number;
  to: number;
  label: string;
  title: string;
}

export interface TimeRange {
  days: number;
  from: number;
  to: number;
  before: number;
  beforeTo: number;
}

export interface ChartRow {
  label: string;
  title?: string;
  from?: number;
  to?: number;
}

export interface ChartSeries {
  name: string;
  color: ChartTone;
  values: readonly (number | null)[];
  since?: number;
}

export interface ChartCell {
  value: number | null;
  unkept: boolean;
  text: string;
}

export interface TableData {
  headers: string[];
  rows: string[][];
}

export interface SeriesFormatOptions {
  header?: string;
  format?: (value: number) => string;
  unkeptWord?: string;
  unkeptCount?: number;
}

const HOUR_MS = 3_600_000;
const WEEK_WORDS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export function startOfLocalDay(ms: number): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0).getTime();
}

export function dateText(ms: number): string {
  const date = new Date(ms);
  return `${date.getMonth() + 1}-${pad2(date.getDate())}`;
}

export function dayText(ms: number): string {
  const date = new Date(ms);
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

export function clockText(ms: number): string {
  const date = new Date(ms);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function unkeptText(since: number): string {
  return `${dayText(since)}前没记`;
}

export function timeRange(range: ChartRange, now: number = Date.now()): TimeRange {
  const days = range === 'today' ? 1 : range === '30d' ? 30 : 7;
  const date = new Date(now);
  const year = date.getFullYear();
  const month = date.getMonth();
  const day = date.getDate();
  const from = new Date(year, month, day - (days - 1), 0, 0, 0, 0).getTime();
  const before = new Date(year, month, day - (days * 2 - 1), 0, 0, 0, 0).getTime();
  return { days, from, to: now, before, beforeTo: before + (now - from) };
}

export function timeBuckets(
  range: ChartRange,
  now: number = Date.now(),
  options?: { upToNow?: boolean },
): TimeBucket[] {
  const date = new Date(now);
  const year = date.getFullYear();
  const month = date.getMonth();
  const day = date.getDate();
  if (range === 'today') {
    const start = new Date(year, month, day, 0, 0, 0, 0).getTime();
    const end = new Date(year, month, day + 1, 0, 0, 0, 0).getTime();
    const limit = options?.upToNow ? Math.min(end, now + 1) : end;
    const out: TimeBucket[] = [];
    for (let from = start; from < limit; from += HOUR_MS) {
      const to = Math.min(from + HOUR_MS, end);
      const startHour = new Date(from).getHours();
      const endHour = new Date(to).getHours();
      out.push({
        from,
        to,
        label: `${startHour} 点`,
        title: `${pad2(startHour)}:00–${pad2(endHour)}:00`,
      });
    }
    return out;
  }
  const days = range === '30d' ? 30 : 7;
  const out: TimeBucket[] = [];
  for (let i = 0; i < days; i++) {
    const offset = i - (days - 1);
    const from = new Date(year, month, day + offset, 0, 0, 0, 0).getTime();
    const to = new Date(year, month, day + offset + 1, 0, 0, 0, 0).getTime();
    const weekday = WEEK_WORDS[new Date(from).getDay()]!;
    out.push({
      from,
      to,
      label: i === days - 1 ? '今天' : dateText(from),
      title: `${dateText(from)} ${weekday}`,
    });
  }
  return out;
}

export function isUnkeptBucket(bucket: Pick<TimeBucket, 'from' | 'to'>, since?: number): boolean {
  return since !== undefined && bucket.to <= since;
}

export function unkeptLeadingCount(
  buckets: readonly Pick<TimeBucket, 'from' | 'to'>[],
  since?: number,
): number {
  if (since === undefined) return 0;
  let count = 0;
  while (count < buckets.length && isUnkeptBucket(buckets[count]!, since)) count++;
  return count;
}

export function resolveUnkeptCount(
  rows: readonly ChartRow[],
  unkeptCount?: number,
  unkeptBefore?: number,
): number {
  if (unkeptCount !== undefined) return Math.max(0, Math.min(unkeptCount, rows.length));
  if (unkeptBefore === undefined) return 0;
  let count = 0;
  while (count < rows.length && rows[count]!.to !== undefined && rows[count]!.to! <= unkeptBefore) {
    count++;
  }
  return count;
}

export function bucketCounts<T>(
  buckets: readonly TimeBucket[],
  items: readonly T[],
  timeOf: (item: T) => number | undefined | null,
  since?: number,
): (number | null)[] {
  const counts = new Array<number>(buckets.length).fill(0);
  for (const item of items) {
    const at = timeOf(item);
    if (at === undefined || at === null) continue;
    for (let i = 0; i < buckets.length; i++) {
      const bucket = buckets[i]!;
      if (at >= bucket.from && at < bucket.to) {
        counts[i] = counts[i]! + 1;
        break;
      }
    }
  }
  return buckets.map((bucket, i) => (isUnkeptBucket(bucket, since) ? null : counts[i]!));
}

export function bucketItems<T>(
  buckets: readonly TimeBucket[],
  items: readonly T[],
  timeOf: (item: T) => number | undefined | null,
): T[][] {
  const groups: T[][] = buckets.map(() => []);
  for (const item of items) {
    const at = timeOf(item);
    if (at === undefined || at === null) continue;
    for (let i = 0; i < buckets.length; i++) {
      const bucket = buckets[i]!;
      if (at >= bucket.from && at < bucket.to) {
        groups[i]!.push(item);
        break;
      }
    }
  }
  return groups;
}

export function chartCells(
  rows: readonly ChartRow[],
  series: readonly ChartSeries[],
  options?: SeriesFormatOptions,
): ChartCell[][] {
  const format = options?.format ?? String;
  const unkeptWord = options?.unkeptWord ?? '没记';
  const gap = options?.unkeptCount ?? 0;
  return rows.map((_, rowIndex) =>
    series.map(one => {
      const raw = one.values[rowIndex] ?? null;
      const unkept = raw === null || rowIndex < gap || (one.since !== undefined && rowIndex < one.since);
      if (unkept) return { value: null, unkept: true, text: unkeptWord };
      return { value: raw, unkept: false, text: format(raw) };
    }),
  );
}

export function seriesTable(
  rows: readonly ChartRow[],
  series: readonly ChartSeries[],
  options?: SeriesFormatOptions,
): TableData {
  const headers = [options?.header ?? '时间', ...series.map(one => one.name)];
  const cells = chartCells(rows, series, options);
  const body = rows.map((row, i) => [row.title ?? row.label, ...cells[i]!.map(cell => cell.text)]);
  return { headers, rows: body };
}
