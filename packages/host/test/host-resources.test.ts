// carries: packages/host/src/host-resources.ts packages/host/src/host-resource-history.ts apps/station/src/station.ts packages/contract/src/resources.ts packages/kernel/src/container.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { hostResourcesVersion } from '@polyforge/contract';
import type { HostResources } from '@polyforge/contract';
import { cpusetCount, mountPoints, networkTotals, readHostResources } from '../src/host-resources.ts';

async function scratch(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'host-resources-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function files(dir: string, contents: Record<string, string>) {
  for (const [name, text] of Object.entries(contents)) {
    await mkdir(join(dir, name, '..'), { recursive: true });
    await writeFile(join(dir, name), text);
  }
}

const netDev = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 9000 10 0 0 0 0 0 0 9000 10 0 0 0 0 0 0
  eth0: 1000 10 0 0 0 0 0 0 2000 20 0 0 0 0 0 0
tailscale0: 300 3 0 0 0 0 0 0 400 4 0 0 0 0 0 0
veth1a2b: 5000 5 0 0 0 0 0 0 5000 5 0 0 0 0 0 0
docker0: 7000 7 0 0 0 0 0 0 7000 7 0 0 0 0 0 0
br-0f1e2d: 7000 7 0 0 0 0 0 0 7000 7 0 0 0 0 0 0
`;

const mount = (device: string, point: string, type: string) =>
  `1 0 ${device} / ${point.replaceAll(' ', '\\040')} rw,relatime - ${type} src rw\n`;

const procStat = (cores: number, ticks: [number, number, number, number, number, number, number]) => [
  `cpu  ${ticks.join(' ')} 99 0 0`,
  ...Array.from({ length: cores }, (_, i) => `cpu${i} 10 0 5 100 0 0 0 0 0 0`),
  'intr 123',
].join('\n') + '\n';

const diskLine = (major: number, minor: number, name: string, readSectors: number, writeSectors: number) =>
  ` ${major} ${minor} ${name} 1 0 ${readSectors} 2 3 0 ${writeSectors} 4 0 5 6\n`;

test('whole-machine CPU, memory and disk I/O ignore cgroup counters; partitions, loop, dm and md are excluded; missing sys gives null I/O', { timeout: 20_000 }, async t => {
  const dir = await scratch(t);
  const data = join(dir, 'data dir');
  const pi = join(dir, 'pi');
  await mkdir(data);
  await mkdir(pi);
  await files(join(dir, 'root'), { '.dockerenv': '' });
  await files(join(dir, 'cgroup'), {
    'cpu.max': '400000 100000\n',
    'cpuset.cpus.effective': '0-7\n',
    'cpu.stat': 'usage_usec 999999999\n',
    'memory.max': '6442450944\n',
    'memory.current': '111111111\n',
    'memory.events': 'oom_kill 99\n',
    'io.stat': '8:0 rbytes=99999 wbytes=88888\n',
  });
  await files(join(dir, 'proc'), {
    'self/cgroup': '0::/\n',
    'stat': procStat(8, [1000, 20, 300, 50000, 400, 5, 15]),
    'meminfo': 'MemTotal:       16777216 kB\nMemFree:         2097152 kB\nMemAvailable:    6291456 kB\n',
    'vmstat': 'pgfault 123\noom_kill 3\n',
    'net/dev': netDev,
    'diskstats': diskLine(259, 0, 'nvme0n1', 100, 200) +
      diskLine(259, 1, 'nvme0n1p1', 90, 190) +
      diskLine(8, 0, 'sda', 30, 40) +
      diskLine(8, 1, 'sda1', 25, 35) +
      diskLine(7, 0, 'loop0', 500, 600) +
      diskLine(253, 0, 'dm-0', 700, 800) +
      diskLine(9, 0, 'md0', 900, 1000),
    'self/mountinfo': mount('0:51', dir, 'overlay') + mount('0:5', '/proc', 'proc') + mount('0:52', join(dir, 'shm'), 'tmpfs') +
      mount('8:1', data, 'ext4') + mount('8:1', '/etc/hosts', 'ext4') + mount('8:1', pi, 'ext4') +
      mount('0:30', '/sys/fs/cgroup', 'cgroup2') + mount('8:2', join(dir, 'gone'), 'ext4'),
  });
  await mkdir(join(dir, 'sys/block/nvme0n1/device'), { recursive: true });
  await mkdir(join(dir, 'sys/block/sda/device'), { recursive: true });
  await mkdir(join(dir, 'sys/block/loop0'), { recursive: true });
  await mkdir(join(dir, 'sys/block/dm-0'), { recursive: true });
  await mkdir(join(dir, 'sys/block/md0'), { recursive: true });

  const roots = { cgroup: join(dir, 'cgroup'), proc: join(dir, 'proc'), sys: join(dir, 'sys'), root: join(dir, 'root') };
  const read = await readHostResources(roots, 1_700_000_000_000);
  const gib = 2 ** 30;
  assert.equal(read.version, hostResourcesVersion);
  assert.equal(read.now, 1_700_000_000_000);
  assert.equal(read.inContainer, true);
  assert.deepEqual(read.cpu, { totalCores: 8, limitCores: 4, usageMs: 13_400 });
  assert.deepEqual(read.memory, { totalBytes: 16 * gib, limitBytes: 6 * gib, usedBytes: 10 * gib, reclaimableBytes: 4 * gib,
    freeBytes: 2 * gib, oomKills: 3 });
  assert.deepEqual(read.network, { rxBytes: 1300, txBytes: 2400, interfaces: ['eth0', 'tailscale0'] });
  assert.deepEqual(read.io, { readBytes: 130 * 512, writeBytes: 240 * 512 });
  assert.deepEqual(read.disks.map(disk => [disk.mount, disk.also, disk.fs, 'unreadable' in disk]),
    [[dir, [], 'overlay', false], [data, [pi], 'ext4', false], [join(dir, 'gone'), [], 'ext4', true]]);

  const noSys = await readHostResources({ ...roots, sys: join(dir, 'no-sys') });
  assert.equal(noSys.io, null);

  await files(join(dir, 'proc'), {
    'diskstats': diskLine(7, 0, 'loop0', 500, 600) + diskLine(253, 0, 'dm-0', 700, 800),
    'meminfo': 'MemTotal: 1000 kB\nMemFree: 250 kB\nMemAvailable: 200 kB\n',
  });
  const clamped = await readHostResources(roots);
  assert.equal(clamped.io, null);
  assert.deepEqual(clamped.memory, { totalBytes: 1000 * 1024, limitBytes: null, usedBytes: 800 * 1024,
    reclaimableBytes: 0, freeBytes: 200 * 1024, oomKills: 3 });
});

test('limits come from the host own cgroup, only when smaller than the whole machine; container detection holds with or without limits', { timeout: 20_000 }, async t => {
  const dir = await scratch(t);
  const gib = 2 ** 30;
  await files(join(dir, 'proc'), {
    'self/cgroup': '0::/system.slice/polyforge.service\n',
    'stat': procStat(8, [100, 0, 50, 1000, 0, 0, 0]),
    'meminfo': 'MemTotal:       16777216 kB\nMemFree:         4194304 kB\nMemAvailable:    8388608 kB\n',
  });
  await files(join(dir, 'cgroup'), {
    'cpu.max': '100000 100000\n',
    'memory.max': '1073741824\n',
    'system.slice/polyforge.service/cpu.max': '280000 100000\n',
    'system.slice/polyforge.service/cpuset.cpus.effective': '0-7\n',
    'system.slice/polyforge.service/memory.max': String(6 * gib) + '\n',
  });
  const bareRoot = join(dir, 'bare-root');
  const containerRoot = join(dir, 'container-root');
  await mkdir(bareRoot);
  await files(containerRoot, { '.dockerenv': '' });
  const base = { cgroup: join(dir, 'cgroup'), proc: join(dir, 'proc'), sys: join(dir, 'no-sys') };

  const sub = await readHostResources({ ...base, root: bareRoot });
  assert.equal(sub.inContainer, false);
  assert.equal(sub.cpu.limitCores, 2.8);
  assert.equal(sub.memory.limitBytes, 6 * gib);

  await files(join(dir, 'cgroup/system.slice/polyforge.service'), {
    'cpu.max': 'max 100000\n',
    'cpuset.cpus.effective': '0,2\n',
    'memory.max': 'max\n',
  });
  const cpusetOnly = await readHostResources({ ...base, root: bareRoot });
  assert.equal(cpusetOnly.cpu.limitCores, 2);
  assert.equal(cpusetOnly.memory.limitBytes, null);

  await files(join(dir, 'cgroup/system.slice/polyforge.service'), {
    'cpu.max': '600000 100000\n',
    'cpuset.cpus.effective': '0-3\n',
  });
  assert.equal((await readHostResources({ ...base, root: bareRoot })).cpu.limitCores, 4);

  await files(join(dir, 'cgroup/system.slice/polyforge.service'), {
    'cpu.max': 'max 100000\n',
    'cpuset.cpus.effective': '0-7\n',
    'memory.max': String(4 * gib) + '\n',
  });
  const memOnly = await readHostResources({ ...base, root: bareRoot });
  assert.equal(memOnly.cpu.limitCores, null);
  assert.equal(memOnly.memory.limitBytes, 4 * gib);

  await files(join(dir, 'cgroup/system.slice/polyforge.service'), {
    'cpu.max': '800000 100000\n',
    'memory.max': String(16 * gib) + '\n',
  });
  const equal = await readHostResources({ ...base, root: containerRoot });
  assert.equal(equal.inContainer, true);
  assert.equal(equal.cpu.limitCores, null);
  assert.equal(equal.memory.limitBytes, null);

  await files(join(dir, 'cgroup/system.slice/polyforge.service'), {
    'cpu.max': 'max 100000\n',
    'memory.max': 'max\n',
  });
  const unlimitedContainer = await readHostResources({ ...base, root: containerRoot });
  assert.equal(unlimitedContainer.inContainer, true);
  assert.equal(unlimitedContainer.cpu.limitCores, null);
  assert.equal(unlimitedContainer.memory.limitBytes, null);
});

test('nothing readable: every part null or empty, never an error', { timeout: 20_000 }, async t => {
  const dir = await scratch(t);
  const read = await readHostResources({ cgroup: join(dir, 'no-cgroup'), proc: join(dir, 'no-proc'), sys: join(dir, 'no-sys'), root: join(dir, 'no-root') }, 5);
  assert.deepEqual(read, {
    version: hostResourcesVersion, now: 5, inContainer: false,
    cpu: { totalCores: null, limitCores: null, usageMs: null },
    memory: { totalBytes: null, limitBytes: null, usedBytes: null, reclaimableBytes: null, freeBytes: null, oomKills: null },
    network: null, io: null, disks: [],
  } satisfies HostResources);
  await files(join(dir, 'proc'), { 'self/cgroup': '0::/\n', 'stat': 'cpu bad\n', 'meminfo': 'MemTotal: abc kB\n' });
  await files(join(dir, 'cgroup'), { 'cpu.max': 'garbage\n', 'memory.max': '-1\n' });
  const odd = await readHostResources({ cgroup: join(dir, 'cgroup'), proc: join(dir, 'proc'), sys: join(dir, 'no-sys'), root: join(dir, 'no-root') });
  assert.equal(odd.cpu.totalCores, null);
  assert.equal(odd.cpu.limitCores, null);
  assert.equal(odd.cpu.usageMs, null);
  assert.equal(odd.memory.totalBytes, null);
  assert.equal(odd.memory.limitBytes, null);
});

test('a statfs that never returns: unreadable after its timeout, and not asked again while it hangs', { timeout: 20_000 }, async t => {
  const dir = await scratch(t);
  const stuck = join(dir, 'stuck nfs');
  const fine = join(dir, 'fine');
  await mkdir(fine);
  await files(join(dir, 'proc'), { 'self/mountinfo': mount('0:70', stuck, 'nfs4') + mount('8:3', fine, 'ext4') });
  const asked: string[] = [];
  const statfs = async (path: string) => {
    asked.push(path);
    if (path === stuck) return new Promise<never>(() => undefined);
    return { bsize: 4096, blocks: 100, bfree: 40, bavail: 30 };
  };
  const roots = { proc: join(dir, 'proc'), cgroup: join(dir, 'no-cgroup'), sys: join(dir, 'no-sys'), root: join(dir, 'no-root'), statfs, statfsTimeoutMs: 100 };
  const started = Date.now();
  const first = await readHostResources(roots);
  assert.ok(Date.now() - started < 2_000, 'the read waits for the timeout only');
  assert.deepEqual(first.disks, [{ mount: stuck, also: [], fs: 'nfs4', unreadable: true },
    { mount: fine, also: [], fs: 'ext4', totalBytes: 409600, usedBytes: 245760, availableBytes: 122880 }]);
  const again = Date.now();
  const second = await readHostResources(roots);
  assert.ok(Date.now() - again < 90, 'no new wait for a mount point whose statfs still runs');
  assert.deepEqual(second.disks.map(disk => 'unreadable' in disk), [true, false]);
  assert.deepEqual(asked.filter(path => path === stuck), [stuck]);
  assert.equal(asked.filter(path => path === fine).length, 2);
});

test('the parsers: cpuset lists, mountinfo escapes, interface names', { timeout: 10_000 }, () => {
  assert.equal(cpusetCount('0-3,8,10-11\n'), 7);
  assert.equal(cpusetCount('\n'), undefined);
  assert.equal(cpusetCount('3-1'), undefined);
  assert.deepEqual(mountPoints(mount('8:1', '/a b', 'ext4')), [{ device: '8:1', point: '/a b', fs: 'ext4' }]);
  assert.deepEqual(mountPoints('broken line\n'), []);
  assert.equal(networkTotals('nothing\n'), undefined);
});
