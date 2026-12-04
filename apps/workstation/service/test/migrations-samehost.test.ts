// carries: apps/workstation/service/migration-samehost.ts apps/workstation/service/migration-scripts/samehost.sh apps/workstation/service/migrations.ts
// The same-machine direct write (lanes/D29/MIGX-DESIGN/design.md §4): the seven conditions, each one missing falling
// back to the stream with its reason; the machine-side docker cp → mv → sha256 → chown; a run whose ssh dropped killed
// through its pidfile and redone once from 0, a second drop failing; a restart that kills the old run and redoes it.
// The machine is this one (migrations-fixture.ts): B's container and the old one are fake docker containers, and the
// machine's path of B's workspace is a symbolic link to it.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { setup, sha, writePackage } from './migrations-fixture.ts';

const self = 'b'.repeat(64);
const machineBoot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const me = `${process.getuid!()}:${process.getgid!()}`;

/** B in container `self` with its workspace root bind-mounted from <root>/machine/work; the old container `v02` holds the package. */
type Machine = { boot?: string; inContainer?: boolean; mounts?: (work: string, hostWork: string) => string; env?: string; uid?: string; sidecar?: boolean | string; size?: number };
async function machine(t: TestContext, { boot = machineBoot, inContainer = true, mounts = (work, hostWork) => `mount=bind\t${work}\t${hostWork}\n`,
  env = `env=PF_STATION_USER=${me}\n`, uid = '0', sidecar = true, size = 2 * 1024 * 1024 }: Machine = {}) {
  const b = await setup(t, { bootId: () => boot, selfContainer: () => inContainer ? self : undefined });
  const hostWork = join(b.root, 'machine', 'work');
  mkdirSync(join(b.root, 'machine'));
  symlinkSync(b.work, hostWork);
  b.container(self, { mounts: mounts(b.work, hostWork), env });
  b.container('v02');
  writeFileSync(join(b.ctl, 'uid'), uid);
  const pkg = writePackage(join(b.root, 'v02', 'root', 'exports'), { size, sidecar });
  const job = await b.ready();
  return { b, pkg, job, hostWork };
}

const pidfile = (id: string) => `/tmp/pf-migx-${id}.pid`;

test('all seven conditions hold: docker cp into the machine path, moved into place, sha256 checked, handed to the host user', async t => {
  const { b, pkg, job, hostWork } = await machine(t);
  assert.equal(job.sameMachine, true);
  const started = await b.ok('POST', `/api/migrations/${job.id}/start`, { container: 'v02', path: pkg.path });
  assert.deepEqual([started.job.transport, started.job.fallbackReason], ['samehost', undefined]);
  const done = await b.until(job.id, row => row.status === 'importable');
  const placed = join(b.ws, 'v02-import', pkg.digest.slice(0, 8), 'package', pkg.name);
  assert.equal(sha(readFileSync(placed)), pkg.digest);
  assert.equal(`${statSync(placed).uid}:${statSync(placed).gid}`, me);
  assert.equal(done.package.sha256, pkg.digest);
  assert.equal(existsSync(pidfile(job.id)), false);
  assert.equal(existsSync(join(b.ws, 'v02-import', `.nonce-${job.id}`)), false);
  assert.match(readFileSync(join(b.ctl, 'docker.log'), 'utf8'), new RegExp(`^cp v02:${pkg.path} ${hostWork}/alpha/v02-import/\\.part-${job.id}$`, 'm'));
  await b.until(job.id, row => row.keyRemoved === true);
  assert.equal((await b.ok('POST', `/api/migrations/${job.id}/import`)).job.status, 'imported');
});

test('any condition missing falls back to the stream with its reason, and the stream brings the package', async t => {
  const cases: [string, Machine, string | undefined][] = [
    ['another kernel (boot_id)', { boot: 'other-boot' }, undefined],
    ['not in a container', { inContainer: false }, '目标主机不在 Docker 容器里'],
    ['no mount covers the workspace', { mounts: () => '' }, '工作空间不在目标主机容器的挂载里'],
    ['a named volume', { mounts: work => `mount=volume\t${work}\t/var/lib/docker/volumes/ws/_data\n` }, '目标工作空间是命名卷'],
    ['the nonce does not come back', { mounts: work => `mount=bind\t${work}\t/srv/elsewhere\n` }, '机器上的挂载目录与工作空间对不上'],
    ['another uid', { env: 'env=PF_STATION_USER=4242:4242\n' }, '工作空间在机器上的属主与目标主机的用户不一致'],
    ['no PF_STATION_USER', { env: '' }, '目标主机容器没有 PF_STATION_USER'],
    ['neither root nor sudo', { uid: '1000' }, '登录账号不能修改文件属主，需要 root 或免密 sudo'],
    ['no .sha256', { sidecar: false }, '数据包旁边没有 .sha256 文件'],
  ];
  for (const [name, options, reason] of cases) {
    await t.test(name, async t => {
      const { b, pkg, job } = await machine(t, options);
      const started = await b.ok('POST', `/api/migrations/${job.id}/start`, { container: 'v02', path: pkg.path });
      assert.deepEqual([started.job.transport, started.job.fallbackReason], ['stream', reason]);
      const done = await b.until(job.id, row => row.status === 'importable');
      assert.equal(done.package.sha256, pkg.digest);
      assert.equal(existsSync(join(b.ws, 'v02-import', `.nonce-${job.id}`)), false);
    });
  }
  await t.test('a docker in userns or rootless mode', async t => {
    const { b, pkg, job } = await machine(t);
    writeFileSync(join(b.ctl, 'secopt'), '["name=seccomp,profile=builtin","name=userns"]\n');
    const started = await b.ok('POST', `/api/migrations/${job.id}/start`, { container: 'v02', path: pkg.path });
    assert.deepEqual([started.job.transport, started.job.fallbackReason], ['stream', '机器上的 Docker 开了 userns 或 rootless']);
    await b.until(job.id, row => row.status === 'importable');
  });
  await t.test('B itself not on the machine docker', async t => {
    const { b, pkg, job } = await machine(t);
    rmSync(join(b.ctl, 'containers', self), { recursive: true });
    const started = await b.ok('POST', `/api/migrations/${job.id}/start`, { container: 'v02', path: pkg.path });
    assert.deepEqual([started.job.transport, started.job.fallbackReason], ['stream', '机器上的 Docker 里找不到目标主机的容器']);
    await b.until(job.id, row => row.status === 'importable');
  });
});

/** Waits until the machine-side copy has written something and answers the run's process group (its pidfile). */
async function copying(b: Awaited<ReturnType<typeof setup>>, id: string): Promise<number> {
  for (let i = 0; i < 400; i++) {
    const group = existsSync(pidfile(id)) ? Number(readFileSync(pidfile(id), 'utf8')) : 0;
    if (group && b.size(b.part(id)) > 0) return group;
    await delay(25);
  }
  assert.fail('the copy never started');
}

const alive = (group: number) => { try { process.kill(-group, 0); return true; } catch { return false; } };

test('a dropped ssh: the machine-side copy is killed through its pidfile, the .part removed, the copy redone once from 0', async t => {
  const { b, pkg, job } = await machine(t, { size: 3 * 1024 * 1024 });
  b.flag('slowcp');
  b.flag('throttle', true, '15');
  await b.ok('POST', `/api/migrations/${job.id}/start`, { container: 'v02', path: pkg.path });
  const group = await copying(b, job.id);
  // Only the script's shell dies (the ssh, as B sees it); its docker cp keeps writing, as one on a real machine does.
  process.kill(group, 'SIGKILL');
  const redo = await b.until(job.id, row => (row.progress?.attempt ?? 0) >= 1);
  assert.equal(redo.error?.code ?? 'disconnected', 'disconnected');
  await b.flag('throttle', false);
  await b.until(job.id, row => row.status === 'importable');
  assert.equal(alive(group), false);
  assert.equal(sha(readFileSync(join(b.ws, 'v02-import', pkg.digest.slice(0, 8), 'package', pkg.name))), pkg.digest);
  // A second drop in the same transfer fails it, with nothing left behind.
  const second = await machine(t, { size: 3 * 1024 * 1024 });
  second.b.flag('slowcp');
  second.b.flag('throttle', true, '15');
  await second.b.ok('POST', `/api/migrations/${second.job.id}/start`, { container: 'v02', path: second.pkg.path });
  process.kill(await copying(second.b, second.job.id), 'SIGKILL');
  await second.b.until(second.job.id, row => row.progress?.attempt === 1 && row.status === 'transferring' && second.b.size(second.b.part(row.id)) > 0);
  const again = await copying(second.b, second.job.id);
  process.kill(again, 'SIGKILL');
  const failed = await second.b.until(second.job.id, row => row.status === 'failed');
  assert.equal(failed.error.code, 'samehost-failed');
  for (let i = 0; i < 80 && alive(again); i++) await delay(25);
  assert.equal(alive(again), false);
  assert.equal(existsSync(second.b.part(second.job.id)), false);
});

test('a restart mid-copy kills the old run and redoes it; cancel kills a running copy and removes its .part', async t => {
  const { b, pkg, job } = await machine(t, { size: 3 * 1024 * 1024 });
  b.flag('slowcp');
  b.flag('throttle', true, '15');
  await b.ok('POST', `/api/migrations/${job.id}/start`, { container: 'v02', path: pkg.path });
  const group = await copying(b, job.id);
  await b.restart();
  await b.flag('throttle', false);
  await b.until(job.id, row => row.status === 'importable');
  assert.equal(alive(group), false);
  assert.equal(sha(readFileSync(join(b.ws, 'v02-import', pkg.digest.slice(0, 8), 'package', pkg.name))), pkg.digest);
  const other = await machine(t, { size: 3 * 1024 * 1024 });
  other.b.flag('slowcp');
  other.b.flag('throttle', true, '15');
  await other.b.ok('POST', `/api/migrations/${other.job.id}/start`, { container: 'v02', path: other.pkg.path });
  const running = await copying(other.b, other.job.id);
  const canceled = await other.b.ok('POST', `/api/migrations/${other.job.id}/cancel`);
  assert.equal(canceled.job.status, 'canceled');
  assert.equal(alive(running), false);
  await delay(200);
  assert.equal(existsSync(other.b.part(other.job.id)), false);
  assert.equal(existsSync(pidfile(other.job.id)), false);
});

test('a copy whose sha256 differs from the .sha256 (exit 7) is removed and the job fails', async t => {
  const { b, pkg, job } = await machine(t, { sidecar: 'd'.repeat(64) });
  const started = await b.ok('POST', `/api/migrations/${job.id}/start`, { container: 'v02', path: pkg.path });
  assert.equal(started.job.transport, 'samehost');
  const failed = await b.until(job.id, row => row.status === 'failed');
  assert.equal(failed.error.code, 'sha-mismatch');
  assert.equal(existsSync(join(b.ws, 'v02-import', 'dddddddd', 'package', pkg.name)), false);
});
