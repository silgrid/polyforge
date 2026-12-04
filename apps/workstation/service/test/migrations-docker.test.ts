// carries: apps/workstation/service/migrations.ts apps/workstation/service/migration-ssh.ts apps/workstation/service/migration-samehost.ts apps/workstation/service/migration-scripts/*
// 数据迁移 against real sshd in throwaway containers (lanes/D29/MIGX-DESIGN/design.md §4, §5): the one-time password
// login, the stream resumed after a kill -9 of B and after the source dropped off the network for 15 s, cancel, the
// one-line command and needs-auth; on a Docker-in-Docker machine, the same-machine direct write (owner, redo after a
// kill -9 of B, cancel) and the named-volume fallback. Skipped unless PF_MIGX_DOCKER_PREFIX (the name prefix of every
// container, network and volume it makes) and PF_MIGX_SSHD_IMAGE (an Ubuntu image whose command runs sshd) are set;
// the machine part also needs PF_MIGX_DIND_IMAGE (sshd and dockerd as its command). Everything made is removed by name.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { sha, writePackage } from './migrations-fixture.ts';

type Body = Record<string, any>;
const P = process.env.PF_MIGX_DOCKER_PREFIX;
const SSHD = process.env.PF_MIGX_SSHD_IMAGE;
const DIND = process.env.PF_MIGX_DIND_IMAGE;
const skip = !P || !SSHD ? 'needs PF_MIGX_DOCKER_PREFIX and PF_MIGX_SSHD_IMAGE' : false;
const service = join(import.meta.dirname, '..');
const scripts = join(service, 'migration-scripts');
const driverPath = join(import.meta.dirname, 'migrations-e2e-driver.ts');
const docker = (args: string[], input?: string | Buffer) => execFileSync('docker', args, { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
const quiet = (args: string[]) => { try { docker(args); } catch { /* already gone */ } };

/** B: the migrations route behind migrations-e2e-driver.ts, one JSON line per request. */
class Driver {
  private waiting: ((line: string) => void)[] = [];
  readonly ready: Promise<void>;
  readonly child: ChildProcessWithoutNullStreams;
  constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    const lines = createInterface({ input: child.stdout });
    let first: () => void;
    this.ready = new Promise(resolve => { first = resolve; });
    lines.on('line', line => {
      if (line.startsWith('{"ready"')) return first();
      this.waiting.shift()?.(line);
    });
    child.stderr.on('data', chunk => process.stderr.write(chunk));
  }
  async call(method: string, path: string, body?: unknown): Promise<{ status: number; body: Body }> {
    const answer = new Promise<string>(resolve => this.waiting.push(resolve));
    this.child.stdin.write(`${JSON.stringify({ method, path, body })}\n`);
    return JSON.parse(await answer);
  }
  async ok(method: string, path: string, body?: unknown): Promise<Body> {
    const answer = await this.call(method, path, body);
    assert.equal(answer.status, 200, `${method} ${path}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  }
  async until(id: string, done: (job: Body) => boolean, ms = 120_000): Promise<Body> {
    let job: Body = {};
    for (const end = Date.now() + ms; Date.now() < end;) {
      job = (await this.ok('GET', `/api/migrations/${id}`)).job;
      if (done(job)) return job;
      await delay(50);
    }
    assert.fail(`job ${id} never reached the expected state: ${JSON.stringify(job)}`);
  }
  async stop() {
    this.child.stdin.end();
    if (this.child.exitCode === null && this.child.signalCode === null) await new Promise(resolve => this.child.on('exit', resolve));
  }
}

async function start(command: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  const driver = new Driver(spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] }));
  await driver.ready;
  return driver;
}

test('across machines: password login, the stream through kill -9 of B and a 15 s network drop, cancel, the one-line command', { skip, timeout: 600_000 }, async t => {
  const net = `${P}net`;
  const src = `${P}src`;
  const ip = '10.213.31.10';
  const work = mkdtempSync(join(tmpdir(), 'pf-migx-docker-'));
  t.after(() => {
    quiet(['rm', '-f', src]);
    quiet(['network', 'rm', net]);
    rmSync(work, { recursive: true, force: true });
  });
  docker(['network', 'create', '--subnet', '10.213.31.0/24', net]);
  docker(['run', '-d', '--name', src, '--hostname', 'oldbox', '--network', net, '--ip', ip, SSHD!]);
  docker(['exec', '-i', src, 'chpasswd'], 'root:pw-migx-test\n');
  // A throttle in front of tail on the source (/etc/pf-migx-throttle: ms per MiB), so a transfer lasts long enough to break.
  docker(['exec', '-i', src, 'sh', '-c', 'cat > /usr/local/bin/tail && chmod 755 /usr/local/bin/tail'], [
    '#!/bin/sh', 'ms=$(cat /etc/pf-migx-throttle 2>/dev/null)', '[ -n "$ms" ] || exec /usr/bin/tail "$@"',
    `/usr/bin/tail "$@" | perl -e 'my $ms = shift; $| = 1; while (read(STDIN, my $b, 1048576)) { print $b; select(undef, undef, undef, $ms / 1000) }' "$ms"`, ''].join('\n'));
  const throttle = (ms: number | undefined) => docker(['exec', src, 'sh', '-c', ms ? `echo ${ms} > /etc/pf-migx-throttle` : 'rm -f /etc/pf-migx-throttle']);
  const pkg = writePackage(join(work, 'pkg'), { size: 96 * 1024 * 1024 });
  const remoteDir = '/root/scratch/raw/20261204T010203Z-v02-export-1a2b3c4d';
  docker(['exec', src, 'mkdir', '-p', remoteDir]);
  docker(['cp', pkg.path, `${src}:${remoteDir}/`]);
  docker(['cp', `${pkg.path}.sha256`, `${src}:${remoteDir}/`]);
  const remote = `${remoteDir}/${pkg.name}`;
  const ws = join(work, 'ws');
  const state = join(work, 'state');
  mkdirSync(ws, { recursive: true });
  const env = { ...process.env, PF_MIGX_STATE: state, PF_MIGX_WORKSPACE: ws, PF_MIGX_HOSTNAME: 'newhost' };
  const boot = () => start(process.execPath, ['--disable-warning=ExperimentalWarning', driverPath], env);
  let b = await boot();
  t.after(() => b.stop());
  const placed = (digest: string) => join(ws, 'v02-import', digest.slice(0, 8), 'package', pkg.name);
  const part = (id: string) => join(ws, 'v02-import', `.part-${id}`);
  const size = (path: string) => { try { return statSync(path).size; } catch { return -1; } };
  const keys = () => docker(['exec', src, 'sh', '-c', 'cat /root/.ssh/authorized_keys 2>/dev/null || true']);
  const source = { kind: 'ssh', host: ip, port: 22, user: 'root', label: 'oldbox' };
  const login = async () => {
    const { job } = await b.ok('POST', '/api/migrations', { workspace: ws, source });
    assert.match(job.hostKey.fingerprint, /^SHA256:/);
    return (await b.ok('POST', `/api/migrations/${job.id}/login`, { method: 'password', password: 'pw-migx-test', confirmHostKey: true })).job;
  };

  await t.test('password login, packages, kill -9 of B mid-transfer, resumed by the next B from the .part', async () => {
    const { job } = await b.ok('POST', '/api/migrations', { workspace: ws, source });
    const wrong = await b.call('POST', `/api/migrations/${job.id}/login`, { method: 'password', password: 'nope', confirmHostKey: true });
    assert.deepEqual([wrong.status, wrong.body.code], [401, 'auth-failed']);
    const ready = (await b.ok('POST', `/api/migrations/${job.id}/login`, { method: 'password', password: 'pw-migx-test', confirmHostKey: true })).job;
    assert.deepEqual([ready.status, ready.docker], ['ready', 'absent']);
    assert.match(keys(), new RegExp(`^restrict,expiry-time="\\d{12}" ssh-ed25519 \\S+ pf-migx:${job.id}:newhost$`, 'm'));
    const found = (await b.ok('GET', `/api/migrations/${job.id}/packages`)).packages;
    assert.deepEqual(found.map((row: Body) => [row.path, row.size, row.sha256, row.manifest?.environment]), [[remote, pkg.bytes.length, pkg.digest, 'v0.2-workstation']]);
    throttle(100);
    const started = await b.ok('POST', `/api/migrations/${job.id}/start`, { path: remote });
    assert.equal(started.job.transport, 'stream');
    await b.until(job.id, row => row.progress?.received > 20 * 1024 * 1024);
    b.child.kill('SIGKILL');
    await new Promise(resolve => b.child.on('exit', resolve));
    const kept = size(part(job.id));
    assert.ok(kept > 20 * 1024 * 1024 && kept < pkg.bytes.length, `kept ${kept}`);
    throttle(undefined);
    b = await boot();
    const resumed = await b.ok('GET', `/api/migrations/${job.id}`);
    assert.ok(resumed.job.progress.received >= kept);
    await b.until(job.id, row => row.status === 'importable' && row.keyRemoved === true);
    assert.equal(sha(readFileSync(placed(pkg.digest))), pkg.digest);
    assert.doesNotMatch(keys(), new RegExp(`pf-migx:${job.id}:`));
    rmSync(join(ws, 'v02-import', pkg.digest.slice(0, 8)), { recursive: true });
  });

  await t.test('the source drops off the network for 15 s: reconnecting, then resumed and verified', async () => {
    const job = await login();
    throttle(100);
    await b.ok('POST', `/api/migrations/${job.id}/start`, { path: remote });
    await b.until(job.id, row => row.progress?.received > 10 * 1024 * 1024);
    docker(['network', 'disconnect', net, src]);
    try {
      const down = await b.until(job.id, row => row.status === 'reconnecting', 60_000);
      assert.equal(down.error.code, 'disconnected');
      await delay(15_000);
    } finally { docker(['network', 'connect', '--ip', ip, net, src]); }
    throttle(undefined);
    await b.until(job.id, row => row.status === 'importable');
    assert.equal(sha(readFileSync(placed(pkg.digest))), pkg.digest);
    rmSync(join(ws, 'v02-import', pkg.digest.slice(0, 8)), { recursive: true });
  });

  await t.test('cancel: the .part and the key on the source go', async () => {
    const job = await login();
    throttle(100);
    await b.ok('POST', `/api/migrations/${job.id}/start`, { path: remote });
    await b.until(job.id, row => row.progress?.received > 5 * 1024 * 1024);
    const canceled = await b.ok('POST', `/api/migrations/${job.id}/cancel`);
    assert.deepEqual([canceled.job.status, canceled.job.keyRemoved], ['canceled', true]);
    assert.equal(size(part(job.id)), -1);
    assert.doesNotMatch(keys(), new RegExp(`pf-migx:${job.id}:`));
    throttle(undefined);
  });

  await t.test('the one-line command installs the key; a key removed on the source stops the transfer as needs-auth', async () => {
    const { job } = await b.ok('POST', '/api/migrations', { workspace: ws, source });
    docker(['exec', src, 'sh', '-c', job.oneLiner]);
    assert.match(keys(), new RegExp(`^restrict,expiry-time="\\d{12}Z" ssh-ed25519 \\S+ pf-migx:${job.id}:newhost$`, 'm'));
    assert.equal((await b.ok('POST', `/api/migrations/${job.id}/login`, { method: 'installed', confirmHostKey: true })).job.status, 'ready');
    throttle(200);
    await b.ok('POST', `/api/migrations/${job.id}/start`, { path: remote });
    await b.until(job.id, row => row.progress?.received > 2 * 1024 * 1024);
    docker(['exec', src, 'sed', '-i', `/pf-migx:${job.id}:/d`, '/root/.ssh/authorized_keys']);
    // The running session outlives the key; dropping the link makes B log in again, and the key is refused.
    docker(['network', 'disconnect', net, src]);
    await b.until(job.id, row => row.status === 'reconnecting', 60_000);
    docker(['network', 'connect', '--ip', ip, net, src]);
    const stuck = await b.until(job.id, row => row.status === 'needs-auth', 90_000);
    assert.equal(stuck.error.code, 'auth-failed');
    assert.ok(size(part(job.id)) > 0);
    throttle(undefined);
    assert.equal((await b.ok('DELETE', `/api/migrations/${job.id}`)).ok, true);
    assert.equal(size(part(job.id)), -1);
  });
});

test('one machine (Docker in Docker): direct write with the owner fixed, redo after kill -9 of B, cancel; a named volume falls back', { skip: skip || (!DIND && 'needs PF_MIGX_DIND_IMAGE'), timeout: 900_000 }, async t => {
  const M = `${P}m`;
  const volume = `${P}m-docker`;
  t.after(() => {
    quiet(['rm', '-f', M]);
    quiet(['volume', 'rm', volume]);
  });
  docker(['run', '-d', '--name', M, '--hostname', 'machine', '--privileged', '-v', `${volume}:/var/lib/docker`, DIND!]);
  for (let i = 0; ; i++) {
    try { docker(['exec', M, 'docker', 'info', '--format', '{{.ID}}']); break; } catch { if (i > 60) throw new Error('dockerd in the machine never came up'); }
    await delay(1000);
  }
  execFileSync('bash', ['-o', 'pipefail', '-c', `docker save ${SSHD} | docker exec -i ${M} docker load`], { stdio: 'ignore' });
  const mx = (...args: string[]) => docker(['exec', M, ...args]);
  mx('sh', '-c', 'mkdir -p /srv/ws/w1/v02-import /srv/b && chown -R 1000:1000 /srv/ws');
  docker(['cp', service, `${M}:/srv/b/service`]);
  docker(['cp', process.execPath, `${M}:/srv/b/node`]);
  const name = 'pf-v02-export-20261204T020304Z-5e6f7a8b.tar.gz';
  mx('docker', 'run', '-d', '--name', 'v02', SSHD!, 'sleep', 'infinity');
  const v02 = mx('docker', 'inspect', '-f', '{{.Id}}', 'v02');
  const pack = (mib: number, file: string) => mx('docker', 'exec', 'v02', 'sh', '-c',
    `mkdir -p /root/exports && head -c ${mib}M /dev/urandom > /root/exports/${file} && cd /root/exports && sha256sum ${file} > ${file}.sha256 && cut -d' ' -f1 ${file}.sha256`);
  const digest = pack(3072, name);
  mx('docker', 'run', '-d', '--name', 'hostB', '--user', '1000:1000', '-e', 'PF_STATION_USER=1000:1000', '-e', 'HOME=/tmp/h',
    '-v', '/srv/ws:/workspace', '-v', '/srv/b:/srv/b:ro', SSHD!, 'sh', '-c', 'mkdir -p /tmp/h && exec sleep infinity');
  mx('docker', 'run', '-d', '--name', 'hostV', '--user', '0:0', '-e', 'PF_STATION_USER=1000:1000', '-e', 'HOME=/tmp/h',
    '-v', `${P}wsvol:/workspace`, '-v', '/srv/b:/srv/b:ro', SSHD!, 'sh', '-c', 'mkdir -p /tmp/h /workspace/w1 && exec sleep infinity');
  const gateway = mx('docker', 'network', 'inspect', 'bridge', '-f', '{{(index .IPAM.Config 0).Gateway}}');
  const installKey = readFileSync(join(scripts, 'install-key.sh'), 'utf8');
  const boot = (container: string) => start('docker', ['exec', '-i', M, 'docker', 'exec', '-i', '-e', 'PF_MIGX_STATE=/tmp/h/state',
    '-e', 'PF_MIGX_WORKSPACE=/workspace/w1', '-e', 'PF_MIGX_PIDFILE=/tmp/h/driver.pid', '-e', 'PF_MIGX_HOSTNAME=newhost', container,
    '/srv/b/node', '--disable-warning=ExperimentalWarning', '/srv/b/service/test/migrations-e2e-driver.ts']);
  /** A job logged in to the machine as root, its key installed the way the Mac app does (an existing root channel). */
  const loggedIn = async (b: Driver) => {
    const { job } = await b.ok('POST', '/api/migrations', { workspace: '/workspace/w1', source: { kind: 'ssh', host: gateway, port: 22, user: 'root', label: 'machine' } });
    docker(['exec', '-i', '-e', `PUB=${job.publicKey}`, M, 'sh', '-s'], installKey);
    return (await b.ok('POST', `/api/migrations/${job.id}/login`, { method: 'installed', confirmHostKey: true })).job;
  };
  const final = (sum: string, file = name) => `/srv/ws/w1/v02-import/${sum.slice(0, 8)}/package/${file}`;
  const copies = () => mx('sh', '-c', 'for p in /proc/[0-9]*; do tr "\\0" " " < $p/cmdline 2>/dev/null; echo; done | grep -c "^docker cp " || true');
  let b = await boot('hostB');
  t.after(() => b.stop());

  await t.test('all conditions hold: docker cp into /srv/ws, moved, checked, owned by 1000:1000', async () => {
    const job = await loggedIn(b);
    assert.deepEqual([job.sameMachine, job.docker], [true, 'direct']);
    const listed = (await b.ok('GET', `/api/migrations/${job.id}/containers`)).containers;
    const hostB = mx('docker', 'inspect', '-f', '{{.Id}}', 'hostB');
    assert.ok(listed.some((row: Body) => row.id === v02));
    assert.ok(!listed.some((row: Body) => row.id === hostB));
    const started = await b.ok('POST', `/api/migrations/${job.id}/start`, { container: v02, path: `/root/exports/${name}` });
    assert.deepEqual([started.job.transport, started.job.fallbackReason], ['samehost', undefined]);
    await b.until(job.id, row => row.status === 'importable');
    assert.equal(mx('stat', '-c', '%u:%g', final(digest), final(digest).replace(`/package/${name}`, '/package'), final(digest).replace(`/package/${name}`, '')), '1000:1000\n1000:1000\n1000:1000');
    assert.equal(mx('sha256sum', final(digest)).split(' ')[0], digest);
    assert.equal(mx('sh', '-c', `test -e /tmp/pf-migx-${job.id}.pid && echo left || echo none`), 'none');
    mx('rm', '-rf', `/srv/ws/w1/v02-import/${digest.slice(0, 8)}`);
  });


  /** Waits on the machine until the copy of job `id` has written something, then runs `then` there (as fast as the machine can). */
  const whenCopying = (id: string, then = 'true') => new Promise<void>((resolve, reject) => {
    const waiter = spawn('docker', ['exec', M, 'sh', '-c',
      `i=0; while [ ! -s /srv/ws/w1/v02-import/.part-${id} ]; do i=$((i+1)); [ $i -gt 6000 ] && exit 9; sleep 0.005; done; ${then}`], { stdio: 'ignore' });
    waiter.on('exit', code => code === 0 ? resolve() : reject(new Error(`the copy of ${id} never started (${code})`)));
  });
  const clean = () => mx('rm', '-rf', `/srv/ws/w1/v02-import/${digest.slice(0, 8)}`);

  await t.test('kill -9 of B mid-copy: the next B kills the old copy through its pidfile and redoes it', async () => {
    try {
      const job = await loggedIn(b);
      const killed = whenCopying(job.id, 'docker exec hostB sh -c "kill -9 \\$(cat /tmp/h/driver.pid)"');
      await b.ok('POST', `/api/migrations/${job.id}/start`, { container: v02, path: `/root/exports/${name}` });
      await killed;
      await new Promise(resolve => b.child.exitCode !== null || b.child.signalCode !== null ? resolve(undefined) : b.child.on('exit', resolve));
      b = await boot('hostB');
      await b.until(job.id, row => row.status === 'importable');
      assert.equal(mx('sha256sum', final(digest)).split(' ')[0], digest);
      assert.equal(mx('stat', '-c', '%u:%g', final(digest)), '1000:1000');
      assert.equal(copies(), '0');
      assert.equal(mx('sh', '-c', `test -e /tmp/pf-migx-${job.id}.pid && echo left || echo none`), 'none');
    } finally { clean(); }
  });

  await t.test('cancel mid-copy: the copy is killed and its .part removed', async () => {
    try {
      const job = await loggedIn(b);
      const copying = whenCopying(job.id);
      await b.ok('POST', `/api/migrations/${job.id}/start`, { container: v02, path: `/root/exports/${name}` });
      await copying;
      assert.equal((await b.ok('POST', `/api/migrations/${job.id}/cancel`)).job.status, 'canceled');
      assert.equal(copies(), '0');
      await delay(1500);
      assert.equal(mx('sh', '-c', `ls -A /srv/ws/w1/v02-import | grep -c '^\\.part-' || true`), '0');
      assert.equal(mx('sh', '-c', `test -e /srv/ws/w1/v02-import/${digest.slice(0, 8)} && echo left || echo none`), 'none');
      assert.equal(mx('sh', '-c', `test -e /tmp/pf-migx-${job.id}.pid && echo left || echo none`), 'none');
    } finally { clean(); }
  });

  await t.test('a target host on a named volume falls back to the stream and still lands the package', async () => {
    const v = await boot('hostV');
    t.after(() => v.stop());
    const job = await loggedIn(v);
    const started = await v.ok('POST', `/api/migrations/${job.id}/start`, { container: v02, path: `/root/exports/${name}` });
    assert.deepEqual([started.job.transport, started.job.fallbackReason], ['stream', '目标工作空间是命名卷']);
    await v.until(job.id, row => row.status === 'importable', 300_000);
    assert.equal(mx('docker', 'exec', 'hostV', 'sha256sum', `/workspace/w1/v02-import/${digest.slice(0, 8)}/package/${name}`).split(' ')[0], digest);
    await v.stop();
  });
});
