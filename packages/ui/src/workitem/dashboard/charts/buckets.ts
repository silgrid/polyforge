import { clockText, dateText, dayText } from '../../../kit/format.ts';
import type { ChartTone } from './colors.ts';
import { HOUR_MS } from './scale.ts';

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
}

export interface ChartSeries {
  name: string;
  color: ChartTone;
  values: readonly (number | null)[];
}

export interface ChartCell {
  value: number | null;
  text: string;
}

export interface TableData {
  headers: string[];
  rows: string[][];
}

const WEEK_WORDS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

export const unkeptText = (keptSince: number) => `${dayText(keptSince)}前没记`;

export function leadingNullBuckets(rowCount: number, series: readonly ChartSeries[]): number {
  if (!series.length) return 0;
  let count = 0;
  while (count < rowCount && series.every(one => (one.values[count] ?? null) === null)) {
    count++;
  }
  return count;
}

export function timeRange(range: ChartRange, now: number = Date.now()): TimeRange {
  const days = range === 'today' ? 1 : range === '30d' ? 30 : 7;
  const d = new Date(now);
  const year = d.getFullYear();
  const month = d.getMonth();
  const day = d.getDate();
  const from = new Date(year, month, day - (days - 1), 0, 0, 0, 0).getTime();
  const before = new Date(year, month, day - (days * 2 - 1), 0, 0, 0, 0).getTime();
  return { days, from, to: now, before, beforeTo: before + (now - from) };
}

export function timeBuckets(range: ChartRange, now: number = Date.now()): TimeBucket[] {
  const d = new Date(now);
  const year = d.getFullYear();
  const month = d.getMonth();
  const day = d.getDate();
  const out: TimeBucket[] = [];
  if (range === 'today') {
    const start = new Date(year, month, day, 0, 0, 0, 0).getTime();
    const end = new Date(year, month, day + 1, 0, 0, 0, 0).getTime();
    for (let from = start; from <= now; from += HOUR_MS) {
      const to = Math.min(from + HOUR_MS, end);
      const startHour = new Date(from).getHours();
      out.push({
        from,
        to,
        label: `${startHour} 点`,
        title: `${clockText(from)}–${clockText(to)}`,
      });
    }
    return out;
  }
  const days = range === '30d' ? 30 : 7;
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

export function bucketItems<T>(
  buckets: readonly TimeBucket[],
  items: readonly T[],
  timeOf: (item: T) => number | undefined | null,
): T[][] {
  const groups: T[][] = buckets.map(() => []);
  for (const item of items) {
    const at = timeOf(item);
    if (at === undefined || at === null) continue;
    const index = buckets.findIndex(bucket => at >= bucket.from && at < bucket.to);
    if (index >= 0) groups[index]!.push(item);
  }
  return groups;
}

export function bucketCounts<T>(
  buckets: readonly TimeBucket[],
  items: readonly T[],
  timeOf: (item: T) => number | undefined | null,
  keptSince?: number,
): (number | null)[] {
  const groups = bucketItems(buckets, items, timeOf);
  return buckets.map((bucket, i) =>
    keptSince !== undefined && bucket.to <= keptSince ? null : groups[i]!.length,
  );
}

export function chartCells(
  rows: readonly ChartRow[],
  series: readonly ChartSeries[],
  format: (value: number) => string = String,
): ChartCell[][] {
  return rows.map((_, rowIndex) =>
    series.map(one => {
      const value = one.values[rowIndex] ?? null;
      return { value, text: value === null ? '无记录' : format(value) };
    }),
  );
}

export function seriesTable(
  rows: readonly ChartRow[],
  series: readonly ChartSeries[],
  format: (value: number) => string = String,
): TableData {
  const cells = chartCells(rows, series, format);
  return {
    headers: ['时间', ...series.map(one => one.name)],
    rows: rows.map((row, i) => [row.title ?? row.label, ...cells[i]!.map(cell => cell.text)]),
  };
}
