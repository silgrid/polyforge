// The 主机资源 card's pure part: no DOM, no clock of its own. Times and rates are on the host's clock (its `now`).
import { hostFineSamples, hostMinuteSamples, hostResourceWindowMs, hostResourceWindows } from '@polyforge/contract';
import type { HostLimitSource, HostResourceHistory, HostResourcePoint, HostResources, HostResourceWindow } from '@polyforge/contract';
import { formatBytes } from '@polyforge/ui/kit/browser';

export const resourcesPollMs = 5_000;
export const resourcesPollTimeoutMs = 4_000;
/** What the host keeps (its 24-hour answer) and a margin for the reads after it. */
export const seriesPointsMax = hostFineSamples + hostMinuteSamples + 60;
export const defaultWindow: HostResourceWindow = '5m';

export const isWindow = (value: unknown): value is HostResourceWindow => hostResourceWindows.includes(value as HostResourceWindow);

export type ResourcePoint = HostResourcePoint;

export type ReadFailure = 'login' | 'http' | 'network' | 'invalid';

/** `points` oldest first; `window`: the one whose history they start from, with the host's `since` (null before a history arrived). */
export type ResourceSeries = { last: HostResources | null; points: ResourcePoint[]; failure: ReadFailure | null;
  window: HostResourceWindow | null; since: number | null };

export const emptySeries: ResourceSeries = { last: null, points: [], failure: null, window: null, since: null };

function rate(now: number | null | undefined, before: number | null | undefined, seconds: number): number | null {
  if (now == null || before == null || now < before) return null;
  return (now - before) / seconds;
}

/** Reads further apart than this (a hidden page, a lost connection): a break in the curves, not one averaged point. */
export const resourcesGapSeconds = 2.5 * resourcesPollMs / 1000;

function kept(points: ResourcePoint[], window: HostResourceWindow | null, now: number): ResourcePoint[] {
  const from = now - hostResourceWindowMs[window ?? defaultWindow];
  const start = points.findIndex(item => item.at > from);
  return (start < 0 ? [] : points.slice(start)).slice(-seriesPointsMax);
}

export function addHistory(series: ResourceSeries, read: HostResources & { history: HostResourceHistory }): ResourceSeries {
  const { span: window, since, points } = read.history;
  const { history: _history, ...plain } = read;
  return { last: plain, points: kept(points, window, read.now), failure: null, window, since };
}

/** No point for the first read, nor when the host's clock did not move on, nor across a gap longer than resourcesGapSeconds. */
export function addReading(series: ResourceSeries, read: HostResources): ResourceSeries {
  const last = series.last;
  const seconds = last ? (read.now - last.now) / 1000 : 0;
  if (!last || seconds <= 0 || seconds > resourcesGapSeconds) return { ...series, last: read, points: kept(series.points, series.window, read.now), failure: null };
  const usage = rate(read.cpu.usageUsec, last.cpu.usageUsec, seconds);
  const point: ResourcePoint = {
    at: read.now, seconds,
    cpuCores: usage === null ? null : usage / 1e6,
    rxPerSec: rate(read.network?.rxBytes, last.network?.rxBytes, seconds),
    txPerSec: rate(read.network?.txBytes, last.network?.txBytes, seconds),
    readPerSec: rate(read.io?.readBytes, last.io?.readBytes, seconds),
    writePerSec: rate(read.io?.writeBytes, last.io?.writeBytes, seconds),
  };
  return { ...series, last: read, points: kept([...series.points, point], series.window, read.now), failure: null };
}

/** No more time between them than half again the longer one's span. */
function joined(before: ResourcePoint, after: ResourcePoint): boolean {
  return after.at - after.seconds * 1000 - before.at <= 1.5 * Math.max(before.seconds, after.seconds) * 1000;
}

/**
 * Broken at each null and where time is missing between two points; a value with no neighbour gets a short stroke (round
 * caps make it a dot), so a lone point shows.
 */
export function linePath(points: readonly ResourcePoint[], key: keyof Omit<ResourcePoint, 'at' | 'seconds'>, x: (at: number) => number,
  level: (value: number) => number): string {
  let path = '';
  points.forEach((item, index) => {
    const value = item[key];
    if (value === null) return;
    const before = points[index - 1];
    const after = points[index + 1];
    const start = !before || before[key] === null || !joined(before, item);
    path += `${start ? 'M' : 'L'}${x(item.at).toFixed(1)} ${level(value).toFixed(1)}`;
    const end = !after || after[key] === null || !joined(item, after);
    if (start && end) path += 'h0.01';
  });
  return path;
}

/** The curves stay. */
export function readFailed(series: ResourceSeries, status: number | null, kind: 'network' | 'invalid' | 'http'): ResourceSeries {
  const failure: ReadFailure = kind !== 'http' ? kind : status === 401 ? 'login' : 'http';
  return { ...series, failure };
}

export const resourcesCopy = {
  title: '主机资源',
  window: '时间范围',
  windows: {
    '5m': '最近 5 分钟', '10m': '最近 10 分钟', '15m': '最近 15 分钟', '1h': '最近 60 分钟', '6h': '最近 6 小时', '24h': '最近 24 小时',
  } satisfies Record<HostResourceWindow, string>,
  waiting: '等待主机…',
  failure: {
    login: '主机登录已失效', http: '无法读取主机资源', network: '无法读取主机资源',
    invalid: '主机的应答不是资源数据',
  } satisfies Record<ReadFailure, string>,
  cpu: 'CPU', memory: '内存', network: '网络', disk: '磁盘',
  noCpuLimit: '读不到 CPU 上限', noMemoryLimit: '读不到内存上限', unreadable: '读不到',
  used: '已用', cache: '缓存', free: '可用', withCache: '（含缓存）',
  receive: '接收', send: '发送', read: '读取', write: '写入',
} as const;

export function formatClock(ms: number, today: number): string {
  const date = new Date(ms);
  const clock = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  return date.toDateString() === new Date(today).toDateString() ? clock : `${date.getMonth() + 1}月${date.getDate()}日 ${clock}`;
}

export function sinceNote(series: ResourceSeries, window: HostResourceWindow): string | undefined {
  const now = series.last?.now;
  if (series.since === null || now === undefined || series.since <= now - hostResourceWindowMs[window]) return;
  return `自主机启动起记录（${formatClock(series.since, now)}），更早的部分留空`;
}

/** `kernel`: no limit of its own, so the whole machine's. */
export function limitNote(limitSource: HostLimitSource | null): string | undefined {
  return limitSource === 'kernel' ? '未设上限，按整台服务器' : undefined;
}

const fixed = (value: number) => Number(value.toFixed(value >= 10 ? 0 : value >= 1 ? 1 : 2));
export const formatCores = (value: number) => `${fixed(value)} 核`;
export const formatRate = (value: number | null) => value === null ? '—' : `${formatBytes(value)}/s`;
