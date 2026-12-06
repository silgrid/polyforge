import assert from 'node:assert/strict';
import test from 'node:test';
import type { HostResources } from '@polyforge/shared';
import {
  addReading, emptySeries, limitNote, parseHostResources, readFailed, seriesPoints, updateCommand,
} from '../src/renderer/debug/resources-state.ts';

// The 主机资源 card's pure part (renderer/debug/resources-state.ts; client README「调试面板」, polyforge#315): the host's
// answer read field by field, rates from two reads on the host's clock, 60 points kept, a counter that went back is a
// gap, and the words for a limit and the browser's command.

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

test('two reads make a point per second on the host clock; a counter that went back is a gap; 60 points kept', { timeout: 5_000 }, () => {
  let series = addReading(emptySeries, read());
  assert.deepEqual(series.points, []);
  series = addReading(series, read({ now: now + 5_000, cpu: { ...read().cpu, usageUsec: 17_500_000 },
    network: { rxBytes: 6000, txBytes: 2000, interfaces: ['eth0'] }, io: { readBytes: 50_000, writeBytes: 10_000 } }));
  assert.deepEqual(series.points, [{ cpuCores: 1.5, rxPerSec: 1000, txPerSec: 0, readPerSec: 10_000, writePerSec: 2_000 }]);
  // The host restarted its container: the counters start again.
  series = addReading(series, read({ now: now + 10_000, cpu: { ...read().cpu, usageUsec: 5 }, network: null }));
  assert.deepEqual(series.points.at(-1), { cpuCores: null, rxPerSec: null, txPerSec: null, readPerSec: null, writePerSec: null });
  // The same host time again adds no point.
  assert.equal(addReading(series, series.last!).points.length, 2);
  for (let index = 3; index < 80; index++) series = addReading(series, read({ now: now + index * 5_000 }));
  assert.equal(series.points.length, seriesPoints);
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
