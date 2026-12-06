// The 调试 panel's 主机资源 card (polyforge#315; client README「调试面板」), a desktop's only: what this host's container
// may use and uses — CPU against its limit, memory used and cached, the network, each disk and the container's reads
// and writes — from GET /api/workstation/resources every 5 s while it shows and the page is visible (owner 12-06). It
// keeps the last 60 points (5 minutes) while it is mounted, writes nothing, and says that this is not the machine under
// the host: the Mac app goes to 设置 › 此主机 › 资源与安装, a browser gets the docker update command for the server.
import { useState } from 'react';
import type { ReactNode } from 'react';
import type { HostDisk, HostResources as Resources } from '@polyforge/shared';
import { CopyButton } from '../CopyButton.tsx';
import { formatBytes } from '../format.ts';
import { usePoll } from '../poll.ts';
import { Button } from '../ui/index.ts';
import {
  addReading, emptySeries, formatCores, formatRate, limitNote, parseHostResources, readFailed, resourcesCopy as copy, resourcesPollMs,
  resourcesPollTimeoutMs, seriesPoints, updateCommand,
} from './resources-state.ts';
import type { ResourcePoint, ResourceSeries } from './resources-state.ts';

export type HostResourcesProps = {
  /** Whether it shows: reads only then. */
  active: boolean;
  /** The Mac's own host (its limit without a cgroup one is the virtual machine's). */
  local: boolean;
  /** The Mac app: opens 设置 › 此主机 › 资源与安装; undefined in a browser, which shows the command instead. */
  onAdjust?: () => void;
};

export function HostResources({ active, local, onAdjust }: HostResourcesProps) {
  const [series, setSeries] = useState<ResourceSeries>(emptySeries);
  // Like the snapshot's poll (DebugPanel.tsx): a plain fetch, so neither the connection bar nor the login prompt hears it.
  usePoll(async signal => {
    const timeout = AbortSignal.timeout(resourcesPollTimeoutMs);
    try {
      const response = await fetch('/api/workstation/resources', { credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        signal: AbortSignal.any([signal, timeout]) });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (!signal.aborted) setSeries(current => readFailed(current, response.status, 'http'));
        return;
      }
      const read = parseHostResources(await response.json().catch(() => undefined));
      if (signal.aborted) return;
      setSeries(current => read ? addReading(current, read) : readFailed(current, null, timeout.aborted ? 'network' : 'invalid'));
    } catch {
      if (!signal.aborted) setSeries(current => readFailed(current, null, 'network'));
    }
  }, active ? resourcesPollMs : undefined, [active], active);

  const read = series.last;
  const point = series.points.at(-1);
  return <section className="debug-resources" aria-label={copy.title}>
    <h3>{copy.title}</h3>
    {series.failure ? <p className="debug-resources-note" data-tone="warning" role="status">{copy.failure[series.failure]}</p>
      : !read && <p className="debug-resources-note" role="status">{copy.waiting}</p>}
    {read && <div className="debug-resources-grid">
      <Cpu read={read} points={series.points} point={point} local={local} />
      <Memory read={read} local={local} />
      {read.network && <Tile title={copy.network}
        value={`${copy.receive} ${formatRate(point?.rxPerSec ?? null)} · ${copy.send} ${formatRate(point?.txPerSec ?? null)}`}
        sub={read.network.interfaces.join('、') || undefined}>
        <Lines label={copy.network} points={series.points} lines={[{ key: 'rxPerSec', name: copy.receive }, { key: 'txPerSec', name: copy.send }]} />
      </Tile>}
      <Disks disks={read.disks} />
      {read.io && <Tile title="读写" value={`${copy.read} ${formatRate(point?.readPerSec ?? null)} · ${copy.write} ${formatRate(point?.writePerSec ?? null)}`}
        sub="整个容器合计">
        <Lines label="读写" points={series.points} lines={[{ key: 'readPerSec', name: copy.read }, { key: 'writePerSec', name: copy.write }]} />
      </Tile>}
    </div>}
    <Hint read={read} onAdjust={onAdjust} />
  </section>;
}

function Tile({ title, value, sub, tone, children }: { title: string; value: string; sub?: string; tone?: 'warning'; children?: ReactNode }) {
  return <section className="debug-tile" aria-label={title}>
    <div className="debug-tile-head"><h4>{title}</h4><span data-tone={tone}>{value}</span></div>
    {sub && <small>{sub}</small>}
    {children}
  </section>;
}

function Cpu({ read, points, point, local }: { read: Resources; points: ResourcePoint[]; point?: ResourcePoint; local: boolean }) {
  const { limitCores, limitSource, throttledPeriods } = read.cpu;
  const used = point?.cpuCores ?? null;
  const value = used === null ? '—' : formatCores(used);
  const note = limitNote(limitSource, local);
  const sub = [limitCores === null ? copy.noCpuLimit : `上限 ${formatCores(limitCores)}${note ? `（${note}）` : ''}`,
    throttledPeriods ? `被限流 ${throttledPeriods} 次` : ''].filter(Boolean).join(' · ');
  if (read.cpu.usageUsec === null) return <Tile title={copy.cpu} value={value} sub={sub} />;
  return <Tile title={copy.cpu} value={value} sub={sub}>
    <Lines label={copy.cpu} points={points} lines={[{ key: 'cpuCores', name: '已用' }]} max={limitCores ?? undefined} format={formatCores} />
  </Tile>;
}

function Memory({ read, local }: { read: Resources; local: boolean }) {
  const { limitBytes, limitSource, currentBytes, anonBytes, kernelBytes, fileBytes, oomKills } = read.memory;
  const note = limitNote(limitSource, local);
  const limitText = limitBytes === null ? copy.noMemoryLimit : `上限 ${formatBytes(limitBytes)}${note ? `（${note}）` : ''}`;
  const used = anonBytes !== null || kernelBytes !== null ? (anonBytes ?? 0) + (kernelBytes ?? 0) : null;
  const sub = [limitText, oomKills ? `内存不足结束过 ${oomKills} 次进程` : ''].filter(Boolean).join(' · ');
  const value = currentBytes === null ? '—' : formatBytes(currentBytes);
  if (limitBytes === null || used === null) return <Tile title={copy.memory} value={value} sub={sub} tone={oomKills ? 'warning' : undefined} />;
  const cache = Math.min(fileBytes ?? 0, Math.max(0, limitBytes - used));
  const free = Math.max(0, limitBytes - used - cache);
  const parts = [{ name: copy.used, bytes: used, kind: 'used' }, { name: copy.cache, bytes: cache, kind: 'cache' }, { name: copy.free, bytes: free, kind: 'free' }];
  return <Tile title={copy.memory} value={value} sub={sub} tone={oomKills ? 'warning' : undefined}>
    <div className="debug-ring-row">
      <Ring parts={parts} total={limitBytes} label={`${copy.memory}：${parts.map(part => `${part.name} ${formatBytes(part.bytes)}`).join('，')}`} />
      <ul className="debug-legend">{parts.map(part => <li key={part.kind} data-kind={part.kind}><i aria-hidden="true" />{part.name}
        <span>{formatBytes(part.bytes)}</span></li>)}</ul>
    </div>
  </Tile>;
}

/** A ring of `parts` around `total`, a 2px gap between the parts. */
function Ring({ parts, total, label }: { parts: { kind: string; bytes: number }[]; total: number; label: string }) {
  const radius = 15;
  const length = 2 * Math.PI * radius;
  const gap = 1.5;
  let offset = 0;
  return <svg className="debug-ring" viewBox="0 0 40 40" role="img" aria-label={label}>
    <title>{label}</title>
    {parts.map(part => {
      const share = total > 0 ? part.bytes / total * length : 0;
      const drawn = Math.max(0, share - (share > gap ? gap : 0));
      const arc = <circle key={part.kind} data-kind={part.kind} cx="20" cy="20" r={radius} pathLength={length}
        strokeDasharray={`${drawn} ${length - drawn}`} strokeDashoffset={-offset} transform="rotate(-90 20 20)" />;
      offset += share;
      return arc;
    })}
  </svg>;
}

type LineKey = keyof ResourcePoint;

/**
 * The last points as lines on one axis from 0 to `max` (or the highest point), right-aligned so the newest is at the
 * right edge; a gap where a point is unknown. Two lines: a legend with each one's latest value (solid and dashed).
 */
function Lines({ label, points, lines, max, format = formatRate }: { label: string; points: ResourcePoint[];
  lines: { key: LineKey; name: string }[]; max?: number; format?: (value: number) => string }) {
  const width = 240;
  const height = 44;
  const values = lines.flatMap(line => points.map(point => point[line.key])).filter((value): value is number => value !== null);
  const top = Math.max(max ?? 0, ...values, 1e-9);
  const x = (index: number) => (seriesPoints - points.length + index) / (seriesPoints - 1) * width;
  const y = (value: number) => height - 1 - Math.min(value, top) / top * (height - 2);
  const path = (key: LineKey) => {
    let d = '';
    let pen = false;
    points.forEach((point, index) => {
      const value = point[key];
      if (value === null) { pen = false; return; }
      d += `${pen ? 'L' : 'M'}${x(index).toFixed(1)} ${y(value).toFixed(1)}`;
      pen = true;
    });
    return d;
  };
  const latest = (key: LineKey) => points.at(-1)?.[key] ?? null;
  const summary = `${label}，最近 5 分钟，纵轴 0 到 ${format(top)}：` +
    lines.map(line => `${line.name} ${latest(line.key) === null ? '—' : format(latest(line.key)!)}`).join('，');
  return <figure className="debug-chart">
    <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={summary}>
      <title>{summary}</title>
      <line className="debug-chart-base" x1="0" x2={width} y1={height - 0.5} y2={height - 0.5} />
      {max !== undefined && <line className="debug-chart-limit" x1="0" x2={width} y1="1" y2="1" />}
      {lines.map((line, index) => <path key={line.key} d={path(line.key)} data-line={index} />)}
    </svg>
    {lines.length > 1 && <figcaption className="debug-legend">{lines.map((line, index) =>
      <span key={line.key} data-line={index}><i aria-hidden="true" />{line.name}</span>)}</figcaption>}
  </figure>;
}

function Disks({ disks }: { disks: HostDisk[] }) {
  if (!disks.length) return <Tile title={copy.disk} value={copy.unreadable} />;
  return <section className="debug-tile" aria-label={copy.disk}>
    <div className="debug-tile-head"><h4>{copy.disk}</h4><span>{`${disks.length} 个`}</span></div>
    <small>所在磁盘的容量，与这台机器上的其他程序共用</small>
    <ul className="debug-disks">{disks.map(disk => <li key={disk.mount}>
      <div><strong title={disk.mount}>{disk.mount}</strong>{disk.also.length > 0 && <small title={disk.also.join('、')}>{`还有 ${disk.also.join('、')}`}</small>}
        <span>{'unreadable' in disk ? copy.unreadable : `${formatBytes(disk.usedBytes)} / ${formatBytes(disk.totalBytes)}`}</span></div>
      {!('unreadable' in disk) && disk.totalBytes > 0 && <span className="debug-bar" role="img"
        aria-label={`${disk.mount} 已用 ${Math.round(disk.usedBytes / disk.totalBytes * 100)}%`}>
        <span style={{ width: `${Math.min(100, disk.usedBytes / disk.totalBytes * 100)}%` }} /></span>}
    </li>)}</ul>
  </section>;
}

function Hint({ read, onAdjust }: { read: Resources | null; onAdjust?: () => void }) {
  if (onAdjust) {
    return <p className="debug-resources-hint">{copy.notHost}<Button size="small" onClick={onAdjust}>{copy.adjust}</Button></p>;
  }
  const command = updateCommand(read);
  return <div className="debug-resources-hint">
    <p>{copy.notHostBrowser}</p>
    <div className="debug-command"><pre>{command}</pre><CopyButton text={command} title="复制命令" className="debug-command-copy" /></div>
  </div>;
}
