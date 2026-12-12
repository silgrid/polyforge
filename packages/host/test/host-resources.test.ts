// carries: packages/host/src/host-resources.ts packages/host/src/host-resource-history.ts apps/workstation/service/station.ts packages/contract/src/resources.ts
// The 调试 panel's 主机资源 (GET /api/workstation/resources, README「主机资源」, polyforge#315): what the host container
// may use and uses, read from cgroup v2, /proc and statfs — a Linux remote host's layout (its own limits), a Mac's
// (Kiri: no limit on the container, so the virtual machine's), one where nothing is readable — and who may read it.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { hostResourcesVersion } from '../../contract/src/index.ts';
import type { HostResources } from '../../contract/src/index.ts';
import { readConfig } from '../../../apps/workstation/service/config.ts';
import { cpusetCount, mountPoints, networkTotals, readHostResources } from '../src/host-resources.ts';
import { createStation } from '../../../apps/workstation/service/station.ts';
import { offlinePf } from '../../../apps/workstation/service/station-pf.ts';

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

/** A mountinfo line: id, parent, device, root, mount point, options, separator, type, source. */
const mount = (device: string, point: string, type: string) =>
  `1 0 ${device} / ${point.replaceAll(' ', '\\040')} rw,relatime - ${type} src rw\n`;

test('a Linux remote host: its own cgroup limits, the used and cached memory, its own interfaces, each disk once', { timeout: 20_000 }, async t => {
  const root = await scratch(t);
  const data = join(root, 'data dir');
  const pi = join(root, 'pi');
  await mkdir(data);
  await mkdir(pi);
  await files(join(root, 'cgroup'), {
    'cpu.max': '280000 100000\n',
    'cpuset.cpus.effective': '0-7\n',
    'cpu.stat': 'usage_usec 123456789\nuser_usec 100\nsystem_usec 200\nnr_periods 40\nnr_throttled 3\nthrottled_usec 4500\n',
    'memory.max': '8589934592\n',
    'memory.current': '3221225472\n',
    'memory.stat': 'anon 1073741824\nfile 2147483648\nkernel 104857600\nslab 1\n',
    'memory.events': 'low 0\nhigh 0\nmax 4\noom 2\noom_kill 2\n',
    'io.stat': '8:0 rbytes=1000 wbytes=2000 rios=1 wios=2 dbytes=0 dios=0\n259:0 rbytes=30 wbytes=40 rios=1 wios=1 dbytes=0 dios=0\n',
  });
  await files(join(root, 'proc'), {
    'net/dev': netDev,
    'meminfo': 'MemTotal:       65000000 kB\n',
    'self/mountinfo': mount('0:51', root, 'overlay') + mount('0:5', '/proc', 'proc') + mount('0:52', join(root, 'shm'), 'tmpfs') +
      mount('8:1', data, 'ext4') + mount('8:1', '/etc/hosts', 'ext4') + mount('8:1', pi, 'ext4') +
      mount('0:30', '/sys/fs/cgroup', 'cgroup2') + mount('8:2', join(root, 'gone'), 'ext4'),
  });
  const read = await readHostResources({ cgroup: join(root, 'cgroup'), proc: join(root, 'proc') }, 1_700_000_000_000);
  assert.equal(read.version, hostResourcesVersion);
  assert.equal(read.now, 1_700_000_000_000);
  assert.deepEqual(read.cpu, { limitCores: 2.8, limitSource: 'cgroup', usageUsec: 123456789, throttledUsec: 4500, throttledPeriods: 3 });
  assert.deepEqual(read.memory, { limitBytes: 8589934592, limitSource: 'cgroup', currentBytes: 3221225472, anonBytes: 1073741824,
    kernelBytes: 104857600, fileBytes: 2147483648, oomKills: 2 });
  // Loopback, veth and the nested engine's bridges are left out: they count the same bytes again.
  assert.deepEqual(read.network, { rxBytes: 1300, txBytes: 2400, interfaces: ['eth0', 'tailscale0'] });
  assert.deepEqual(read.io, { readBytes: 1030, writeBytes: 2040 });
  // The overlay root, then /data with its device's other mount point; no pseudo file system, no /etc file, no tmpfs.
  assert.deepEqual(read.disks.map(disk => [disk.mount, disk.also, disk.fs, 'unreadable' in disk]),
    [[root, [], 'overlay', false], [data, [pi], 'ext4', false], [join(root, 'gone'), [], 'ext4', true]]);
  for (const disk of read.disks) {
    if ('unreadable' in disk) continue;
    assert.ok(disk.totalBytes > 0 && disk.usedBytes >= 0 && disk.availableBytes >= 0 && disk.usedBytes <= disk.totalBytes, disk.mount);
  }
});

test("a Mac's host (Kiri): no limit on the container, so the virtual machine's cores and memory, marked kernel", { timeout: 20_000 }, async t => {
  const root = await scratch(t);
  await files(join(root, 'cgroup'), {
    'cpu.max': 'max 100000\n',
    'cpuset.cpus.effective': '0-3\n',
    'cpu.stat': 'usage_usec 5\n',
    'memory.max': 'max\n',
    'memory.current': '1048576\n',
    'memory.stat': 'anon 524288\nfile 262144\nslab 4096\nkernel_stack 8192\npagetables 4096\n',
    'memory.events': 'oom_kill 0\n',
    'io.stat': '',
  });
  await files(join(root, 'proc'), { 'meminfo': 'MemTotal:        8131468 kB\nMemFree: 1 kB\n', 'net/dev': netDev,
    'self/mountinfo': mount('0:40', root, 'overlay') });
  const read = await readHostResources({ cgroup: join(root, 'cgroup'), proc: join(root, 'proc') });
  assert.deepEqual(read.cpu, { limitCores: 4, limitSource: 'kernel', usageUsec: 5, throttledUsec: null, throttledPeriods: null });
  // An older kernel without memory.stat's `kernel`: its parts summed.
  assert.deepEqual(read.memory, { limitBytes: 8131468 * 1024, limitSource: 'kernel', currentBytes: 1048576, anonBytes: 524288,
    kernelBytes: 16384, fileBytes: 262144, oomKills: 0 });
  // An io.stat with no device yet is zero reads and writes.
  assert.deepEqual(read.io, { readBytes: 0, writeBytes: 0 });

  // Without cpuset.cpus.effective the kernel's processors count.
  await rm(join(root, 'cgroup', 'cpuset.cpus.effective'));
  await files(join(root, 'proc'), { 'cpuinfo': 'processor\t: 0\nmodel name\t: x\n\nprocessor\t: 1\n\nprocessor\t: 2\n' });
  assert.deepEqual((await readHostResources({ cgroup: join(root, 'cgroup'), proc: join(root, 'proc') })).cpu.limitCores, 3);
  // A quota above the cores it may run on is those cores.
  await files(join(root, 'cgroup'), { 'cpu.max': '800000 100000\n', 'cpuset.cpus.effective': '0,2\n' });
  assert.deepEqual((await readHostResources({ cgroup: join(root, 'cgroup'), proc: join(root, 'proc') })).cpu,
    { limitCores: 2, limitSource: 'cgroup', usageUsec: 5, throttledUsec: null, throttledPeriods: null });
});

test('nothing readable (cgroup v1, outside a container): every part null or empty, never an error', { timeout: 20_000 }, async t => {
  const root = await scratch(t);
  const read = await readHostResources({ cgroup: join(root, 'no-cgroup'), proc: join(root, 'no-proc') }, 5);
  assert.deepEqual(read, {
    version: hostResourcesVersion, now: 5,
    cpu: { limitCores: null, limitSource: null, usageUsec: null, throttledUsec: null, throttledPeriods: null },
    memory: { limitBytes: null, limitSource: null, currentBytes: null, anonBytes: null, kernelBytes: null, fileBytes: null, oomKills: null },
    network: null, io: null, disks: [],
  } satisfies HostResources);
  // Unparsable text is unreadable too, never a number.
  await files(join(root, 'cgroup'), { 'cpu.max': 'garbage\n', 'memory.max': '-1\n', 'cpu.stat': 'usage_usec abc\n' });
  const odd = await readHostResources({ cgroup: join(root, 'cgroup'), proc: join(root, 'no-proc') });
  assert.equal(odd.cpu.limitCores, null);
  assert.equal(odd.cpu.usageUsec, null);
  assert.equal(odd.memory.limitBytes, null);
});

test('a statfs that never returns: unreadable after its timeout, and not asked again while it hangs', { timeout: 20_000 }, async t => {
  const root = await scratch(t);
  const stuck = join(root, 'stuck nfs');
  const fine = join(root, 'fine');
  await mkdir(fine);
  await files(join(root, 'proc'), { 'self/mountinfo': mount('0:70', stuck, 'nfs4') + mount('8:3', fine, 'ext4') });
  const asked: string[] = [];
  const statfs = async (path: string) => {
    asked.push(path);
    if (path === stuck) return new Promise<never>(() => undefined);
    return { bsize: 4096, blocks: 100, bfree: 40, bavail: 30 };
  };
  const roots = { proc: join(root, 'proc'), cgroup: join(root, 'no-cgroup'), statfs, statfsTimeoutMs: 100 };
  const started = Date.now();
  const first = await readHostResources(roots);
  assert.ok(Date.now() - started < 2_000, 'the read waits for the timeout only');
  assert.deepEqual(first.disks, [{ mount: stuck, also: [], fs: 'nfs4', unreadable: true },
    { mount: fine, also: [], fs: 'ext4', totalBytes: 409600, usedBytes: 245760, availableBytes: 122880 }]);
  // The next read finds the first statfs still running: unreadable at once, no second call for that mount point.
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

test('only the host login reads it, with GET and no query, from its own origin', { timeout: 30_000 }, async t => {
  const root = await scratch(t);
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const password = 'host-resources-fixture';
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: join(root, 'state'), PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'absent-pf') });
  config.pfCalls = offlinePf();
  const unused = async () => { throw new Error('no harness in this test'); };
  const station = createStation(config, { pi: { available: async () => false, catalog: async () => null, start: unused },
    claude: { available: async () => false, catalog: async () => null, start: unused } } as never);
  await new Promise<void>(resolve => station.server.listen(0, '127.0.0.1', resolve));
  const address = station.server.address();
  assert.ok(address && typeof address === 'object');
  config.origin.port = String(address.port);
  const origin = config.origin.origin;
  t.after(() => station.close());
  const get = (path: string, cookie = '', headers: Record<string, string> = {}) =>
    fetch(origin + path, { headers: { ...(cookie && { cookie }), ...headers } });
  // A step agent holds no host login: 401, like any request without one.
  assert.equal((await get('/api/workstation/resources')).status, 401);
  const login = await fetch(`${origin}/api/web-auth`, { method: 'POST', headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ password }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0];
  assert.equal((await fetch(`${origin}/api/workstation/resources`, { method: 'POST', headers: { cookie, origin } })).status, 405);
  for (const query of ['?x=1', '?stream=1', '?', '?window=2h', '?window=', '?window=5m&x=1', '?window=5m&window=1h']) {
    assert.equal((await get(`/api/workstation/resources${query}`, cookie)).status, query === '?' ? 200 : 400, query);
  }
  // A window adds the sampler's history (from the service's start); without one the answer has none.
  assert.equal('history' in (await (await get('/api/workstation/resources', cookie)).json() as HostResources), false);
  for (const window of ['5m', '10m', '15m', '1h', '6h', '24h']) {
    const answer = await get(`/api/workstation/resources?window=${window}`, cookie);
    assert.equal(answer.status, 200, window);
    const { history, now } = await answer.json() as HostResources;
    assert.ok(history && history.span === window && Array.isArray(history.points), window);
    assert.ok(history.since <= now && history.since > now - 60_000, window);
  }
  assert.equal((await get('/api/workstation/resources', cookie, { origin: 'http://elsewhere.test' })).status, 403);
  assert.equal((await get('/api/workstation/resources', cookie, { 'sec-fetch-site': 'cross-site' })).status, 403);
  const answer = await get('/api/workstation/resources', cookie, { origin, 'sec-fetch-site': 'same-origin' });
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get('cache-control'), 'no-store');
  const body = await answer.json() as HostResources;
  // Whatever this machine has: the shape, not the values.
  assert.equal(body.version, hostResourcesVersion);
  assert.ok(typeof body.now === 'number' && Array.isArray(body.disks) && 'cpu' in body && 'memory' in body);
});
