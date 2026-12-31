import type { ChartTone } from './colors.ts';

export type ChartRange = 'today' | '7d' | '30d';
export interface TimeBucket { from: number; to: number; label: string; title: string }
export interface TimeRange { days: number; from: number; to: number; before: number; beforeTo: number }
export interface ChartRow { label: string; title?: string; from?: number; to?: number }
export interface ChartSeries { name: string; color: ChartTone; values: readonly (number | null)[]; since?: number }
export interface ChartCell { value: number | null; unkept: boolean; text: string }
export interface TableData { headers: string[]; rows: string[][] }

const HOUR_MS = 3_600_000;
const WEEK_WORDS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;
const pad2 = (n: number) => String(n).padStart(2, '0');

export const dateText = (ms: number) => {
  const d = new Date(ms);
  return `${d.getMonth() + 1}-${pad2(d.getDate())}`;
};

export const dayText = (ms: number) => {
  const d = new Date(ms);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
};

export const clockText = (ms: number) => {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

export const unkeptText = (since: number) => `${dayText(since)}前没记`;

export const isUnkeptBucket = (row: Pick<ChartRow, 'to'>, since?: number) =>
  since !== undefined && row.to !== undefined && row.to <= since;

export function unkeptLeadingCount(rows: readonly Pick<ChartRow, 'to'>[], since?: number): number {
  let count = 0;
  while (count < rows.length && isUnkeptBucket(rows[count]!, since)) count++;
  return count;
}

export function timeRange(range: ChartRange, now: number = Date.now()): TimeRange {
  const days = range === 'today' ? 1 : range === '30d' ? 30 : 7;
  const d = new Date(now);
  const from = new Date(d.getFullYear(), d.getMonth(), d.getDate() - (days - 1), 0, 0, 0, 0).getTime();
  const before = new Date(d.getFullYear(), d.getMonth(), d.getDate() - (days * 2 - 1), 0, 0, 0, 0).getTime();
  return { days, from, to: now, before, beforeTo: before + (now - from) };
}

export function timeBuckets(range: ChartRange, now: number = Date.now()): TimeBucket[] {
  const d = new Date(now);
  const [year, month, day] = [d.getFullYear(), d.getMonth(), d.getDate()];
  const out: TimeBucket[] = [];
  if (range === 'today') {
    const start = new Date(year, month, day, 0, 0, 0, 0).getTime();
    const end = new Date(year, month, day + 1, 0, 0, 0, 0).getTime();
    for (let from = start; from < end; from += HOUR_MS) {
      const to = Math.min(from + HOUR_MS, end);
      const h0 = new Date(from).getHours();
      const h1 = new Date(to).getHours();
      out.push({ from, to, label: `${h0} 点`, title: `${pad2(h0)}:00–${pad2(h1)}:00` });
    }
    return out;
  }
  const days = range === '30d' ? 30 : 7;
  for (let i = 0; i < days; i++) {
    const offset = i - (days - 1);
    const from = new Date(year, month, day + offset, 0, 0, 0, 0).getTime();
    const to = new Date(year, month, day + offset + 1, 0, 0, 0, 0).getTime();
    const weekday = WEEK_WORDS[new Date(from).getDay()]!;
    out.push({ from, to, label: i === days - 1 ? '今天' : dateText(from), title: `${dateText(from)} ${weekday}` });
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
  since?: number,
): (number | null)[] {
  const groups = bucketItems(buckets, items, timeOf);
  return buckets.map((bucket, i) => (isUnkeptBucket(bucket, since) ? null : groups[i]!.length));
}

export function chartCells(
  rows: readonly ChartRow[],
  series: readonly ChartSeries[],
  format: (value: number) => string = String,
  since?: number,
): ChartCell[][] {
  return rows.map((row, rowIndex) =>
    series.map(one => {
      const raw = one.values[rowIndex] ?? null;
      const unkept = raw === null || isUnkeptBucket(row, since) || isUnkeptBucket(row, one.since);
      return unkept ? { value: null, unkept: true, text: '没记' } : { value: raw, unkept: false, text: format(raw) };
    }),
  );
}

export function seriesTable(
  rows: readonly ChartRow[],
  series: readonly ChartSeries[],
  format: (value: number) => string = String,
  since?: number,
): TableData {
  const cells = chartCells(rows, series, format, since);
  return {
    headers: ['时间', ...series.map(one => one.name)],
    rows: rows.map((row, i) => [row.title ?? row.label, ...cells[i]!.map(cell => cell.text)]),
  };
}
