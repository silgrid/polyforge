// carries: packages/host/src/host-resource-history.ts packages/host/src/host-resources.ts packages/contract/src/resources.ts
// The 主机资源 card's history (README「主机资源」): the host samples its counters every 5 s into memory, keeps the last
// hour at that step and 24 hours of 1-minute averages, never more, and answers a window of them.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hostFineSamples, hostMinuteSamples, hostResourceWindowMs } from '@polyforge/contract';
import { createResourceHistory, startResourceSampler } from '../src/host-resource-history.ts';
import type { HostCounters } from '../src/host-resources.ts';

const start = 1_765_000_000_000; // on a minute boundary
const hour = 3_600_000;

/** Samples every 5 s from `start` for `ms`: one core and 1000 B/s received on average, every other sample busy. */
function feed(history: ReturnType<typeof createResourceHistory>, ms: number, from = start) {
  let usage = 0;
  let rx = 0;
  let at = from;
  for (let index = 0; at <= from + ms; index++, at += 5_000) {
    history.add({ at, usageUsec: usage, rxBytes: rx, txBytes: 0, readBytes: null, writeBytes: 0 });
    usage += index % 2 ? 0 : 10_000_000;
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
  // 6 hours: the hour before the last as 60 averages (busy and idle samples average to one core), then the last hour.
  const six = history.window('6h', now).points;
  const minutes = six.filter(point => point.seconds === 60);
  assert.equal(minutes.length, 60);
  assert.equal(six.length, 60 + hostFineSamples);
  assert.ok(minutes.every(point => point.cpuCores === 1 && point.rxPerSec === 1000 && point.readPerSec === null));
  assert.ok(minutes.every(point => point.at % 60_000 === 0));
  for (let index = 1; index < six.length; index++) assert.ok(six[index].at > six[index - 1].at, 'oldest first');
  // The averages stop where the 5 s points start.
  assert.ok(minutes.at(-1)!.at <= six[60].at - 5_000);
  // Nothing before the host started: the 24-hour window holds the same points.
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
  // Another day changes nothing about the size.
  feed(history, 24 * hour, now + 5_000);
  assert.deepEqual(history.size(), { fine: hostFineSamples, minutes: hostMinuteSamples });
});

test('a gap (a stalled host) adds no point; a counter that went back is unknown', { timeout: 5_000 }, () => {
  const history = createResourceHistory(start);
  const sample = (at: number, usageUsec: number | null): HostCounters => ({ at, usageUsec, rxBytes: 0, txBytes: 0, readBytes: 0, writeBytes: 0 });
  history.add(sample(start, 0));
  history.add(sample(start + 5_000, 5_000_000));
  history.add(sample(start + 35_000, 10_000_000));
  history.add(sample(start + 40_000, 1_000));
  history.add(sample(start + 45_000, null));
  history.add(sample(start + 45_000, 0));
  const points = history.window('5m', start + 45_000).points;
  assert.deepEqual(points.map(point => [point.at, point.cpuCores]), [[start + 5_000, 1], [start + 40_000, null], [start + 45_000, null]]);
});

test('the sampler reads every interval until stopped, then leaves no timer behind', { timeout: 10_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'host-resource-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'cgroup'));
  await mkdir(join(root, 'proc', 'net'), { recursive: true });
  let usage = 0;
  await writeFile(join(root, 'cgroup', 'io.stat'), '8:0 rbytes=10 wbytes=20\n');
  await writeFile(join(root, 'proc', 'net', 'dev'), 'h\nh\n  eth0: 100 1 0 0 0 0 0 0 200 2 0 0 0 0 0 0\n');
  // Replaced whole by rename: a sample never reads a half-written file.
  const write = async () => {
    await writeFile(join(root, 'cpu.stat.next'), `usage_usec ${usage}\n`);
    await rename(join(root, 'cpu.stat.next'), join(root, 'cgroup', 'cpu.stat'));
  };
  await write();
  let clock = start;
  const sampler = startResourceSampler({ cgroup: join(root, 'cgroup'), proc: join(root, 'proc') },
    { intervalMs: 20, now: () => (clock += 5_000) });
  // A sample can read the counter just before its update: go on until one has seen it rise.
  const risen = () => sampler.history.window('5m', clock).points.some(point => (point.cpuCores ?? 0) > 0);
  for (let tries = 0; tries < 200 && (sampler.history.size().fine < 3 || !risen()); tries++) {
    const before = sampler.history.size().fine;
    usage += 2_500_000;
    await write();
    // Wait for the next sample to record this counter before the following update.
    for (let poll = 0; poll < 1000 && sampler.history.size().fine === before; poll++) await new Promise(resolve => setTimeout(resolve, 1));
  }
  sampler.stop();
  const count = sampler.history.size().fine;
  assert.ok(count >= 3, `${count} points`);
  const points = sampler.history.window('5m', clock).points;
  assert.ok(points.every(point => point.rxPerSec === 0 && point.readPerSec === 0 && point.seconds === 5));
  assert.ok(risen());
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(sampler.history.size().fine, count, 'no read after stop');
});
