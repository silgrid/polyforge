// The 调试 panel's 主机资源 card, its pure part (polyforge#315; client README「调试面板」): the host's answer to
// GET /api/workstation/resources read field by field, the host's history for the chosen window, the rates two reads
// make after it, and the words. No DOM, no clock of its own: the card (HostResources.tsx) passes what it read. Times and
// rates are on the host's clock (its `now`).
import { hostDisksMax, hostFineSamples, hostMinuteSamples, hostResourcesVersion, hostResourceWindowMs, hostResourceWindows } from '@polyforge/shared';
import type {
  HostCpu, HostDisk, HostIo, HostLimitSource, HostMemory, HostNetwork, HostResourceHistory, HostResourcePoint, HostResources, HostResourceWindow,
} from '@polyforge/shared';
import { epochMs, isCount, isRecord } from '../../shared/wire.ts';
import { formatBytes } from '../format.ts';

/** Owner 12-06: one read every 5 s while the panel shows on a desktop and the page is visible. */
export const resourcesPollMs = 5_000;
export const resourcesPollTimeoutMs = 4_000;
/** The most points a series holds: what the host keeps (its 24-hour answer) and a margin for the reads after it. */
export const seriesPointsMax = hostFineSamples + hostMinuteSamples + 60;
export const defaultWindow: HostResourceWindow = '5m';

// ---- The host's answer ----

const countOrNull = (value: unknown): value is number | null => value === null || isCount(value);
const source = (value: unknown): value is HostLimitSource | null => value === null || value === 'cgroup' || value === 'kernel';
const cores = (value: unknown): value is number | null => value === null || (typeof value === 'number' && Number.isFinite(value) && value > 0);
const mountPath = (value: unknown): value is string => typeof value === 'string' && value.startsWith('/') && value.length <= 4096;
const fsName = (value: unknown): value is string => typeof value === 'string' && /^[\w.+-]{1,40}$/.test(value);

function cpu(value: unknown): HostCpu | undefined {
  if (!isRecord(value)) return;
  const { limitCores, limitSource, usageUsec, throttledUsec, throttledPeriods } = value;
  if (!cores(limitCores) || !source(limitSource) || !countOrNull(usageUsec) || !countOrNull(throttledUsec) || !countOrNull(throttledPeriods)) return;
  return { limitCores, limitSource, usageUsec, throttledUsec, throttledPeriods };
}

function memory(value: unknown): HostMemory | undefined {
  if (!isRecord(value)) return;
  const { limitBytes, limitSource, currentBytes, anonBytes, kernelBytes, fileBytes, oomKills } = value;
  if (![limitBytes, currentBytes, anonBytes, kernelBytes, fileBytes, oomKills].every(countOrNull) || !source(limitSource)) return;
  return { limitBytes, limitSource, currentBytes, anonBytes, kernelBytes, fileBytes, oomKills } as HostMemory;
}

function network(value: unknown): HostNetwork | null | undefined {
  if (value === null) return null;
  if (!isRecord(value) || !isCount(value.rxBytes) || !isCount(value.txBytes) || !Array.isArray(value.interfaces) ||
    !value.interfaces.every(name => typeof name === 'string' && /^[\w.@-]{1,32}$/.test(name))) return;
  return { rxBytes: value.rxBytes, txBytes: value.txBytes, interfaces: [...value.interfaces] as string[] };
}

function io(value: unknown): HostIo | null | undefined {
  if (value === null) return null;
  if (!isRecord(value) || !isCount(value.readBytes) || !isCount(value.writeBytes)) return;
  return { readBytes: value.readBytes, writeBytes: value.writeBytes };
}

function disk(value: unknown): HostDisk | undefined {
  if (!isRecord(value) || !mountPath(value.mount) || !Array.isArray(value.also) || !value.also.every(mountPath) || !fsName(value.fs)) return;
  const base = { mount: value.mount, also: [...value.also] as string[], fs: value.fs };
  if (value.unreadable === true) return { ...base, unreadable: true };
  const { totalBytes, usedBytes, availableBytes } = value;
  if (!isCount(totalBytes) || !isCount(usedBytes) || !isCount(availableBytes)) return;
  return { ...base, totalBytes, usedBytes, availableBytes };
}

const rateOrNull = (value: unknown): value is number | null => value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
export const isWindow = (value: unknown): value is HostResourceWindow => hostResourceWindows.includes(value as HostResourceWindow);

function point(value: unknown): HostResourcePoint | undefined {
  if (!isRecord(value) || !epochMs(value.at) || typeof value.seconds !== 'number' || !(value.seconds > 0 && value.seconds <= 3600)) return;
  const { at, seconds, cpuCores, rxPerSec, txPerSec, readPerSec, writePerSec } = value;
  if (![cpuCores, rxPerSec, txPerSec, readPerSec, writePerSec].every(rateOrNull)) return;
  return { at, seconds, cpuCores, rxPerSec, txPerSec, readPerSec, writePerSec } as HostResourcePoint;
}

function history(value: unknown): HostResourceHistory | null | undefined {
  if (value === undefined) return null;
  if (!isRecord(value) || !isWindow(value.window) || !epochMs(value.since) || !Array.isArray(value.points) ||
    value.points.length > seriesPointsMax) return;
  const points = value.points.map(point);
  if (points.some(item => !item)) return;
  return { window: value.window, since: value.since, points: points as HostResourcePoint[] };
}

/** The host's answer as the read it should be, rebuilt field by field; null for anything else. */
export function parseHostResources(value: unknown): HostResources | null {
  if (!isRecord(value) || value.version !== hostResourcesVersion || !epochMs(value.now)) return null;
  const parts = { cpu: cpu(value.cpu), memory: memory(value.memory), network: network(value.network), io: io(value.io), history: history(value.history) };
  const disks = Array.isArray(value.disks) && value.disks.length <= hostDisksMax ? value.disks.map(disk) : undefined;
  if (!parts.cpu || !parts.memory || parts.network === undefined || parts.io === undefined || parts.history === undefined || !disks ||
    disks.some(item => !item)) return null;
  return { version: hostResourcesVersion, now: value.now, cpu: parts.cpu, memory: parts.memory, network: parts.network, io: parts.io,
    disks: disks as HostDisk[], ...(parts.history && { history: parts.history }) };
}

// ---- The rates ----

/** One point of the curves, the host's history's or two reads' (shared HostResourcePoint). */
export type ResourcePoint = HostResourcePoint;

export type ReadFailure = 'login' | 'missing' | 'http' | 'network' | 'invalid';

/**
 * What the card's reads learnt: the last good one, the curves' points (oldest first), the newest failure, and the window
 * whose history the points start from with the host's `since` (null before a history arrived).
 */
export type ResourceSeries = { last: HostResources | null; points: ResourcePoint[]; failure: ReadFailure | null;
  window: HostResourceWindow | null; since: number | null };

export const emptySeries: ResourceSeries = { last: null, points: [], failure: null, window: null, since: null };

function rate(now: number | null | undefined, before: number | null | undefined, seconds: number): number | null {
  if (now == null || before == null || now < before) return null;
  return (now - before) / seconds;
}

/** Reads further apart than this (a hidden page, a lost connection): a break in the curves, not one averaged point. */
export const resourcesGapSeconds = 2.5 * resourcesPollMs / 1000;

/** The points within the window that ends at `now` (the series' own window, else the default one). */
function kept(points: ResourcePoint[], window: HostResourceWindow | null, now: number): ResourcePoint[] {
  const from = now - hostResourceWindowMs[window ?? defaultWindow];
  const start = points.findIndex(item => item.at > from);
  return (start < 0 ? [] : points.slice(start)).slice(-seriesPointsMax);
}

/** A read that carries a window's history: its points replace the curves. */
export function addHistory(series: ResourceSeries, read: HostResources & { history: HostResourceHistory }): ResourceSeries {
  const { window, since, points } = read.history;
  const { history: _history, ...plain } = read;
  return { last: plain, points: kept(points, window, read.now), failure: null, window, since };
}

/**
 * A new read: a point against the last read (none for the first, nor when the host's clock did not move on, nor across a
 * gap longer than resourcesGapSeconds: the time between is a break in the curves, not one point averaged over it).
 */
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

/** Whether two neighbouring points join: no more time between them than half again the longer one's span. */
function joined(before: ResourcePoint, after: ResourcePoint): boolean {
  return after.at - after.seconds * 1000 - before.at <= 1.5 * Math.max(before.seconds, after.seconds) * 1000;
}

/**
 * One curve's SVG path over time: a line through the known values, broken at each null and where time is missing
 * between two points; a value with no neighbour gets a short stroke (round caps make it a dot), so a lone point shows.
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

/** A failed read keeps the curves; a 404 (a host from before this read) says so. */
export function readFailed(series: ResourceSeries, status: number | null, kind: 'network' | 'invalid' | 'http'): ResourceSeries {
  const failure: ReadFailure = kind !== 'http' ? kind : status === 401 ? 'login' : status === 404 ? 'missing' : 'http';
  return { ...series, failure };
}

// ---- The words ----

export const resourcesCopy = {
  title: '主机资源',
  window: '时间范围',
  windows: {
    '5m': '最近 5 分钟', '10m': '最近 10 分钟', '15m': '最近 15 分钟', '1h': '最近 60 分钟', '6h': '最近 6 小时', '24h': '最近 24 小时',
  } satisfies Record<HostResourceWindow, string>,
  /** Owner 12-06: the card shows what the host's container may use, not the machine under it. */
  notHost: '不代表宿主机的资源，如要调整可去设置里调整',
  notHostBrowser: '不代表宿主机的资源，如要调整可在 Mac 应用的设置里调整，或在服务器上执行：',
  adjust: '去设置',
  waiting: '等待主机…',
  failure: {
    login: '主机登录已失效', missing: '此主机版本不提供资源数据', http: '无法读取主机资源', network: '无法读取主机资源',
    invalid: '主机的应答不是资源数据',
  } satisfies Record<ReadFailure, string>,
  cpu: 'CPU', memory: '内存', network: '网络', disk: '磁盘',
  noCpuLimit: '读不到 CPU 上限', noMemoryLimit: '读不到内存上限', unreadable: '读不到',
  used: '已用', cache: '缓存', free: '可用', withCache: '（含缓存）',
  receive: '接收', send: '发送', read: '读取', write: '写入',
} as const;

/** A time on the axis: hours and minutes, with the day when it is not `today`'s. */
export function formatClock(ms: number, today: number): string {
  const date = new Date(ms);
  const clock = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  return date.toDateString() === new Date(today).toDateString() ? clock : `${date.getMonth() + 1}月${date.getDate()}日 ${clock}`;
}

/** The note when the window reaches back before the host service started: the curves begin there, earlier is empty. */
export function sinceNote(series: ResourceSeries, window: HostResourceWindow): string | undefined {
  const now = series.last?.now;
  if (series.since === null || now === undefined || series.since <= now - hostResourceWindowMs[window]) return;
  return `自主机启动起记录（${formatClock(series.since, now)}），更早的部分留空`;
}

/** What a limit is: the container's own, the Mac's virtual machine's, or (no limit, a Linux host) the whole server's. */
export function limitNote(limitSource: HostLimitSource | null, local: boolean): string | undefined {
  if (limitSource !== 'kernel') return;
  return local ? '虚拟机上限' : '未设上限，按整台服务器';
}

const fixed = (value: number) => Number(value.toFixed(value >= 10 ? 0 : value >= 1 ? 1 : 2));
export const formatCores = (value: number) => `${fixed(value)} 核`;
export const formatRate = (value: number | null) => value === null ? '—' : `${formatBytes(value)}/s`;

/**
 * The browser's command: docker update on the server, the limits it shows now (or an example) to edit, the project
 * name from the install's output (workstation README「资源上限」).
 */
export function updateCommand(read: HostResources | null): string {
  const cpus = read?.cpu.limitSource === 'cgroup' && read.cpu.limitCores ? fixed(read.cpu.limitCores) : 4;
  const mib = read?.memory.limitSource === 'cgroup' && read.memory.limitBytes ? Math.floor(read.memory.limitBytes / 1024 / 1024) : 8192;
  return ['project=pf-station-替换为安装输出的项目名',
    'station=$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=station)',
    `docker update --cpus ${cpus} --memory ${mib}m --memory-swap ${mib}m "$station"`].join('\n');
}
