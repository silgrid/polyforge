// carries: packages/host/src/host-resource-history.ts packages/host/src/host-resources.ts packages/contract/src/resources.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hostFineSamples, hostMinuteSamples, hostResourceWindowMs } from '@polyforge/contract';
import { createResourceHistory, startResourceSampler } from '../src/host-resource-history.ts';
import type { HostCounters } from '../src/host-resources.ts';

const start = 1_765_000_000_000;
const hour = 3_600_000;

function feed(history: ReturnType<typeof createResourceHistory>, ms: number, from = start) {
  let usage = 0;
  let rx = 0;
  let at = from;
  for (let index = 0; at <= from + ms; index++, at += 5_000) {
    history.add({ at, usageMs: usage, rxBytes: rx, txBytes: 0, readBytes: null, writeBytes: 0 });
    usage += index % 2 ? 0 : 10_000;
    rx += 5_000;
  }
  return at - 5_000;
}

test('the last hour at 5 s, older ones as 1-minute averages; each window cut at its start', { timeout: 10_000 }, () => {
  const history = createResourceHistory(start);
  const now = feed(history, 2 * hour);
  const five = history.window('5m', now);
  assert.equal(five.span, '5m');
  assert.equal(five.since, start);
  assert.equal(five.points.length, 60);
  assert.ok(five.points.every(point => point.seconds === 5 && point.at > now - hostResourceWindowMs['5m']));
  assert.deepEqual(five.points.slice(-2).map(point => point.cpuCores).sort(), [0, 2]);
  assert.ok(five.points.every(point => point.rxPerSec === 1000 && point.txPerSec === 0 && point.readPerSec === null));
  assert.equal(history.window('15m', now).points.length, 180);
  assert.equal(history.window('1h', now).points.length, hostFineSamples);
  const six = history.window('6h', now).points;
  const minutes = six.filter(point => point.seconds === 60);
  assert.equal(minutes.length, 60);
  assert.equal(six.length, 60 + hostFineSamples);
  assert.ok(minutes.every(point => point.cpuCores === 1 && point.rxPerSec === 1000 && point.readPerSec === null));
  assert.ok(minutes.every(point => point.at % 60_000 === 0));
  for (let index = 1; index < six.length; index++) assert.ok(six[index].at > six[index - 1].at, 'oldest first');
  assert.ok(minutes.at(-1)!.at <= six[60].at - 5_000);
  assert.deepEqual(history.window('24h', now).points, six);
});

test('24 hours and more: the buffers stay at their bounds, the window at 24 hours', { timeout: 30_000 }, () => {
  const history = createResourceHistory(start);
  const now = feed(history, 26 * hour);
  assert.deepEqual(history.size(), { fine: hostFineSamples, minutes: hostMinuteSamples });
  const day = history.window('24h', now).points;
  assert.ok(day.length <= hostFineSamples + hostMinuteSamples);
  assert.ok(day[0].at > now - 24 * hour);
  assert.ok(day[0].at <= now - 23 * hour, 'about 24 hours back');
  feed(history, 24 * hour, now + 5_000);
  assert.deepEqual(history.size(), { fine: hostFineSamples, minutes: hostMinuteSamples });
});

test('a gap (a stalled host) adds no point; a counter that went back is unknown', { timeout: 5_000 }, () => {
  const history = createResourceHistory(start);
  const sample = (at: number, usageMs: number | null): HostCounters => ({ at, usageMs, rxBytes: 0, txBytes: 0, readBytes: 0, writeBytes: 0 });
  history.add(sample(start, 0));
  history.add(sample(start + 5_000, 5_000));
  history.add(sample(start + 35_000, 10_000));
  history.add(sample(start + 40_000, 1_000));
  history.add(sample(start + 45_000, null));
  history.add(sample(start + 45_000, 0));
  const points = history.window('5m', start + 45_000).points;
  assert.deepEqual(points.map(point => [point.at, point.cpuCores]), [[start + 5_000, 1], [start + 40_000, null], [start + 45_000, null]]);
});

test('the sampler uses whole-machine proc/stat and diskstats, ignoring cgroup increments, and stops cleanly', { timeout: 10_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'host-resource-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'cgroup'));
  await mkdir(join(root, 'proc', 'net'), { recursive: true });
  await mkdir(join(root, 'sys', 'block', 'nvme0n1', 'device'), { recursive: true });
  await mkdir(join(root, 'sys', 'block', 'loop0'), { recursive: true });
  await writeFile(join(root, 'proc', 'net', 'dev'), 'h\nh\n  eth0: 100 1 0 0 0 0 0 0 200 2 0 0 0 0 0 0\n');

  let ticks = 1000;
  let readSectors = 100;
  let writeSectors = 200;
  let cgroupUsage = 0;
  const atomicWrite = async (target: string, text: string) => {
    const tmp = `${target}.next`;
    await writeFile(tmp, text);
    await rename(tmp, target);
  };
  const writeSnapshot = async () => {
    await atomicWrite(join(root, 'proc', 'stat'), `cpu  ${ticks} 0 0 90000 0 0 0 0 0 0\ncpu0 1 0 0 1 0 0 0 0 0 0\n`);
    await new Promise(resolve => setTimeout(resolve, 40));
    await atomicWrite(join(root, 'proc', 'diskstats'),
      ` 259 0 nvme0n1 1 0 ${readSectors} 2 3 0 ${writeSectors} 4 0 5 6\n` +
      ` 259 1 nvme0n1p1 1 0 ${readSectors * 10} 2 3 0 ${writeSectors * 10} 4 0 5 6\n` +
      ` 7 0 loop0 1 0 ${readSectors * 20} 2 3 0 ${writeSectors * 20} 4 0 5 6\n`);
    await atomicWrite(join(root, 'cgroup', 'cpu.stat'), `usage_usec ${cgroupUsage}\n`);
    await atomicWrite(join(root, 'cgroup', 'io.stat'), `8:0 rbytes=${cgroupUsage} wbytes=${cgroupUsage}\n`);
  };
  await writeSnapshot();

  let clock = start;
  const sampler = startResourceSampler(
    { cgroup: join(root, 'cgroup'), proc: join(root, 'proc'), sys: join(root, 'sys') },
    { intervalMs: 25, now: () => (clock += 5_000) },
  );
  const waitStep = async (before: number) => {
    for (let poll = 0; poll < 1000 && sampler.history.size().fine === before; poll++) {
      await new Promise(resolve => setTimeout(resolve, 1));
    }
  };
  await waitStep(0);
  const afterFirst = sampler.history.size().fine;
  ticks += 500;
  readSectors += 100;
  writeSectors += 250;
  cgroupUsage += 99_000_000;
  await writeSnapshot();
  await waitStep(afterFirst);
  await waitStep(sampler.history.size().fine);
  sampler.stop();

  const count = sampler.history.size().fine;
  assert.ok(count >= 2, `${count} points`);
  const points = sampler.history.window('5m', clock).points;
  const matched = points.find(point => point.cpuCores === 1);
  assert.ok(matched, `expected a 1-core whole-machine point in ${JSON.stringify(points)}`);
  assert.equal(matched.readPerSec, 100 * 512 / 5);
  assert.equal(matched.writePerSec, 250 * 512 / 5);
  assert.equal(matched.rxPerSec, 0);
  assert.equal(matched.txPerSec, 0);
  assert.equal(matched.seconds, 5);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(sampler.history.size().fine, count, 'no read after stop');
});
