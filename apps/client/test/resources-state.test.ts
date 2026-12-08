import assert from 'node:assert/strict';
import test from 'node:test';
import type { HostResourcePoint, HostResources } from '@polyforge/shared';
import {
  addHistory, addReading, emptySeries, formatClock, limitNote, linePath, parseHostResources, readFailed, resourcesCopy, sinceNote, updateCommand,
} from '../src/renderer/debug/resources-state.ts';

// The 主机资源 card's pure part (renderer/debug/resources-state.ts; client README「调试面板」, polyforge#315): the host's
// answer read field by field, rates from two reads on the host's clock, the window's history and the points the window
// keeps, a counter that went back is a gap, and the words for a limit, the time axis and the browser's command.

const now = 1_764_900_000_000;
const read = (change: Partial<HostResources> = {}): HostResources => ({
  version: 1, now,
  cpu: { limitCores: 2.8, limitSource: 'cgroup', usageUsec: 10_000_000, throttledUsec: 0, throttledPeriods: 0 },
  memory: { limitBytes: 8 * 2 ** 30, limitSource: 'cgroup', currentBytes: 3 * 2 ** 30, anonBytes: 2 ** 30, kernelBytes: 2 ** 20,
    fileBytes: 2 * 2 ** 30, oomKills: 0 },
  network: { rxBytes: 1000, txBytes: 2000, interfaces: ['eth0'] },
  io: { readBytes: 0, writeBytes: 0 },
  disks: [{ mount: '/', also: [], fs: 'overlay', totalBytes: 100, usedBytes: 40, availableBytes: 60 },
    { mount: '/data', also: ['/root/.pi'], fs: 'ext4', unreadable: true }],
  ...change,
});

test('the answer is rebuilt field by field; anything off is no answer', { timeout: 5_000 }, () => {
  assert.deepEqual(parseHostResources(read()), read());
  const extra = { ...read(), secret: 'x', cpu: { ...read().cpu, more: 1 } };
  assert.deepEqual(parseHostResources(extra), read());
  const empty = read({ cpu: { limitCores: null, limitSource: null, usageUsec: null, throttledUsec: null, throttledPeriods: null },
    network: null, io: null, disks: [] });
  assert.deepEqual(parseHostResources(empty), empty);
  for (const bad of [null, {}, { ...read(), version: 2 }, { ...read(), now: 0 }, { ...read(), cpu: { ...read().cpu, limitSource: 'vm' } },
    { ...read(), memory: { ...read().memory, currentBytes: -1 } }, { ...read(), disks: [{ mount: 'relative', also: [], fs: 'ext4', unreadable: true }] },
    { ...read(), network: { rxBytes: 1, txBytes: 1, interfaces: ['a b'] } }, { ...read(), disks: Array(13).fill(read().disks[0]) }]) {
    assert.equal(parseHostResources(bad), null, JSON.stringify(bad)?.slice(0, 80));
  }
});

test('two reads make a point per second on the host clock; a counter that went back is a gap; 5 minutes kept', { timeout: 5_000 }, () => {
  let series = addReading(emptySeries, read());
  assert.deepEqual(series.points, []);
  series = addReading(series, read({ now: now + 5_000, cpu: { ...read().cpu, usageUsec: 17_500_000 },
    network: { rxBytes: 6000, txBytes: 2000, interfaces: ['eth0'] }, io: { readBytes: 50_000, writeBytes: 10_000 } }));
  assert.deepEqual(series.points, [{ at: now + 5_000, seconds: 5, cpuCores: 1.5, rxPerSec: 1000, txPerSec: 0, readPerSec: 10_000, writePerSec: 2_000 }]);
  // The host restarted its container: the counters start again.
  series = addReading(series, read({ now: now + 10_000, cpu: { ...read().cpu, usageUsec: 5 }, network: null }));
  assert.deepEqual(series.points.at(-1), { at: now + 10_000, seconds: 5, cpuCores: null, rxPerSec: null, txPerSec: null, readPerSec: null, writePerSec: null });
  // The same host time again adds no point.
  assert.equal(addReading(series, series.last!).points.length, 2);
  // Without a history yet the default window: 5 minutes of points.
  for (let index = 3; index < 80; index++) series = addReading(series, read({ now: now + index * 5_000 }));
  assert.equal(series.points.length, 60);
  assert.equal(series.points[0].at, now + 20 * 5_000);
});

test('a failed read keeps the curves and says why', { timeout: 5_000 }, () => {
  const series = addReading(addReading(emptySeries, read()), read({ now: now + 5_000 }));
  assert.deepEqual(readFailed(series, 404, 'http'), { ...series, failure: 'missing' });
  assert.equal(readFailed(series, 401, 'http').failure, 'login');
  assert.equal(readFailed(series, 500, 'http').failure, 'http');
  assert.equal(readFailed(series, null, 'network').failure, 'network');
  assert.equal(addReading(readFailed(series, null, 'network'), read({ now: now + 10_000 })).failure, null);
});

test('limits and the browser command', { timeout: 5_000 }, () => {
  assert.equal(limitNote('cgroup', true), undefined);
  assert.equal(limitNote('kernel', true), '虚拟机上限');
  assert.equal(limitNote('kernel', false), '未设上限，按整台服务器');
  assert.match(updateCommand(read()), /docker update --cpus 2\.8 --memory 8192m --memory-swap 8192m "\$station"$/);
  assert.match(updateCommand(null), /--cpus 4 --memory 8192m --memory-swap 8192m/);
  assert.match(updateCommand(null), /label=com\.docker\.compose\.service=station/);
});

test('a long gap (a hidden page, a lost connection) is a break in the curves, not one point averaged over it', { timeout: 5_000 }, () => {
  let series = addReading(addReading(emptySeries, read()), read({ now: now + 5_000, cpu: { ...read().cpu, usageUsec: 15_000_000 } }));
  assert.equal(series.points.length, 1);
  // 12 s apart is still a point; 20 s is a gap: no point, and the curve breaks there.
  series = addReading(series, read({ now: now + 17_000, cpu: { ...read().cpu, usageUsec: 27_000_000 } }));
  assert.deepEqual(series.points.at(-1)?.cpuCores, 1);
  series = addReading(series, read({ now: now + 37_000, cpu: { ...read().cpu, usageUsec: 47_000_000 } }));
  assert.equal(series.points.length, 2);
  // The next read after the gap is a point again, not joined to the one before.
  series = addReading(series, read({ now: now + 42_000, cpu: { ...read().cpu, usageUsec: 52_000_000 } }));
  assert.equal(series.points.at(-1)?.cpuCores, 1);
  assert.equal(linePath(series.points, 'cpuCores', at => (at - now) / 1000, value => value).match(/M/g)?.length, 2);
});

const point = (at: number, seconds: number, cpuCores: number | null): HostResourcePoint =>
  ({ at, seconds, cpuCores, rxPerSec: null, txPerSec: null, readPerSec: null, writePerSec: null });

test('a curve over time: a null or missing time breaks the line, minutes join the 5 s points, a point alone makes a mark', { timeout: 5_000 }, () => {
  const x = (at: number) => at / 1000;
  const level = (value: number) => 100 - value;
  assert.equal(linePath([point(5_000, 5, 1), point(10_000, 5, 2), point(15_000, 5, null), point(20_000, 5, 3)], 'cpuCores', x, level),
    'M5.0 99.0L10.0 98.0M20.0 97.0h0.01');
  assert.equal(linePath([point(5_000, 5, 5)], 'cpuCores', x, level), 'M5.0 95.0h0.01');
  assert.equal(linePath([point(5_000, 5, null)], 'cpuCores', x, level), '');
  // 30 s missing between two 5 s points: broken.
  assert.equal(linePath([point(5_000, 5, 1), point(40_000, 5, 1)], 'cpuCores', x, level), 'M5.0 99.0h0.01M40.0 99.0h0.01');
  // A minute's average, then the 5 s points that start within its span: one line.
  assert.equal(linePath([point(60_000, 60, 1), point(120_000, 60, 1), point(150_000, 5, 1)], 'cpuCores', x, level),
    'M60.0 99.0L120.0 99.0L150.0 99.0');
});

const history = (window: '5m' | '24h', since: number, points: HostResourcePoint[]) => ({ ...read(), history: { window, since, points } });

test("a window's history replaces the curves; later reads append and the window's start cuts the oldest", { timeout: 5_000 }, () => {
  const points = Array.from({ length: 60 }, (_, index) => point(now - 295_000 + index * 5_000, 5, 1));
  const answer = parseHostResources(history('5m', now - 3_600_000, points));
  assert.ok(answer?.history);
  let series = addHistory(readFailed(emptySeries, null, 'network'), answer as HostResources & { history: NonNullable<HostResources['history']> });
  assert.equal(series.last?.history, undefined);
  assert.deepEqual([series.window, series.since, series.points.length, series.failure], ['5m', now - 3_600_000, 60, null]);
  series = addReading(series, read({ now: now + 5_000, cpu: { ...read().cpu, usageUsec: 20_000_000 } }));
  assert.equal(series.points.length, 60);
  assert.deepEqual([series.points.at(-1)?.at, series.points.at(-1)?.cpuCores, series.points[0].at], [now + 5_000, 2, now - 290_000]);
  // Each point within the window is kept: 24 hours of minutes and an hour at 5 s.
  const day = [...Array.from({ length: 1380 }, (_, index) => point(now - 86_340_000 + index * 60_000, 60, 1)),
    ...Array.from({ length: 720 }, (_, index) => point(now - 3_595_000 + index * 5_000, 5, 1))];
  const long = addHistory(emptySeries, parseHostResources(history('24h', now - 90_000_000, day)) as HostResources & { history: NonNullable<HostResources['history']> });
  assert.equal(long.points.length, 2100);
});

test('a history that is off makes the answer no answer', { timeout: 5_000 }, () => {
  assert.equal(parseHostResources({ ...read(), history: { window: '2h', since: now, points: [] } }), null);
  assert.equal(parseHostResources({ ...read(), history: { window: '5m', since: 0, points: [] } }), null);
  assert.equal(parseHostResources({ ...read(), history: { window: '5m', since: now, points: [{ ...point(now, 5, 1), cpuCores: -1 }] } }), null);
  assert.equal(parseHostResources({ ...read(), history: { window: '5m', since: now, points: [{ ...point(now, 0, 1) }] } }), null);
  assert.equal(parseHostResources({ ...read(), history: { window: '5m', since: now, points: Array(3000).fill(point(now, 5, 1)) } }), null);
  const extra = parseHostResources({ ...read(), history: { window: '5m', since: now, more: 1, points: [{ ...point(now, 5, 0.5), more: 1 }] } });
  assert.deepEqual(extra?.history, { window: '5m', since: now, points: [point(now, 5, 0.5)] });
});

test('the axis times and the note when the window reaches back before the host started', { timeout: 5_000 }, () => {
  const today = new Date(2026, 11, 8, 14, 30).getTime();
  assert.equal(formatClock(new Date(2026, 11, 8, 9, 5).getTime(), today), '09:05');
  assert.equal(formatClock(new Date(2026, 11, 7, 23, 59).getTime(), today), '12月7日 23:59');
  const series = { ...emptySeries, last: read({ now: today }), since: today - 20 * 60_000 };
  assert.equal(sinceNote(series, '15m'), undefined);
  assert.equal(sinceNote(series, '1h'), '自主机启动起记录（14:10），更早的部分留空');
  assert.equal(sinceNote({ ...series, since: null }, '24h'), undefined);
});

test('the memory limit unread says so, as the CPU one does', { timeout: 5_000 }, () => {
  assert.equal(resourcesCopy.noMemoryLimit, '读不到内存上限');
  assert.equal(resourcesCopy.noCpuLimit, '读不到 CPU 上限');
});
