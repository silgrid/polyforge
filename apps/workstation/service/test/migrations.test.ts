// carries: apps/workstation/service/migrations.ts apps/workstation/service/migration-ssh.ts apps/workstation/service/migration-scripts.ts
// 数据迁移 on the target host (lanes/D29/MIGX-SVC/interface.md): the one-time key and its login, probing, listing and
// peeking on the source, the resumable ssh stream with its reconnects, watchdog, needs-auth, sha check and placement,
// cancel and cleanup, the one-transfer slot, the space check, recovery after a restart, mac-local, the kit, 「导入」.
// The source machine is this machine behind a fake ssh (migrations-fixture.ts).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { setup, sha, writePackage } from './migrations-fixture.ts';
import { readManifest } from '../migration-ssh.ts';

const keyLine = /^ssh-ed25519 [A-Za-z0-9+/]+=* pf-migx:[0-9a-f]{16}:[A-Za-z0-9._-]{1,64}$/;

test('a new ssh job: a one-time key only B holds, the one-line command, the host key to confirm; nothing secret in job.json', async t => {
  const b = await setup(t);
  const { job } = await b.ok('POST', '/api/migrations', { workspace: b.ws, source: b.sshSource() });
  assert.match(job.id, /^[0-9a-f]{16}$/);
  assert.equal(job.status, 'login');
  assert.match(job.publicKey, keyLine);
  assert.ok(job.publicKey.endsWith(`pf-migx:${job.id}:newhost`));
  assert.match(job.oneLiner, /^umask 077; mkdir -p ~\/\.ssh && printf '%s\\n' 'restrict,expiry-time="\d{12}Z" ssh-ed25519 /);
  assert.match(job.hostKey.fingerprint, /^SHA256:/);
  assert.match(job.hostKey.line, /^oldbox ssh-ed25519 /);
  assert.deepEqual([job.keyRemoved, job.host, job.workspace], [false, 'newhost', { path: b.ws, name: 'alpha' }]);
  const dir = join(b.state, 'migrations', job.id);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, 'job.json')).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, 'id_ed25519')).mode & 0o777, 0o600);
  // The one-line command, run by the owner on the source, installs the key with restrict and an expiry.
  const shell = spawn('sh', ['-c', job.oneLiner], { env: { ...process.env, HOME: b.home }, stdio: 'ignore' });
  await new Promise(resolve => shell.on('close', resolve));
  assert.match(b.authorized(), new RegExp(`^restrict,expiry-time="\\d{12}Z" ${job.publicKey.replaceAll('+', '\\+')}\\n$`));
  const logged = await b.ok('POST', `/api/migrations/${job.id}/login`, { method: 'installed', confirmHostKey: true });
  assert.equal(logged.job.status, 'ready');
  assert.equal(logged.job.publicKey, undefined);
  assert.equal(readFileSync(join(dir, 'known_hosts'), 'utf8'), `${job.hostKey.line}\n`);
});

test('the password login: tried once, a wrong one leaves the job waiting; the right one installs the key and probes', async t => {
  const b = await setup(t, { bootId: () => 'boot-b' });
  const { job } = await b.ok('POST', '/api/migrations', { workspace: b.ws, source: b.sshSource() });
  const login = (body: object) => b.call('POST', `/api/migrations/${job.id}/login`, body);
  assert.equal((await login({ method: 'password', password: 'right horse' })).body.code, 'invalid');
  assert.equal((await login({ method: 'installed', confirmHostKey: true })).body.code, 'auth-failed');
  const wrong = await login({ method: 'password', password: 'wrong', confirmHostKey: true });
  assert.deepEqual([wrong.status, wrong.body.code, wrong.body.ok], [401, 'auth-failed', false]);
  assert.match(wrong.body.error, /密码不对/);
  assert.equal((await b.ok('GET', `/api/migrations/${job.id}`)).job.status, 'login');
  const right = await login({ method: 'password', password: 'right horse', confirmHostKey: true });
  assert.equal(right.status, 200, JSON.stringify(right.body));
  assert.deepEqual([right.body.job.status, right.body.job.docker, right.body.job.sameMachine], ['ready', 'direct', false]);
  assert.match(b.authorized(), /^restrict,expiry-time="\d{12}" ssh-ed25519 \S+ pf-migx:[0-9a-f]{16}:newhost\n$/);
  const stored = readFileSync(join(b.state, 'migrations', job.id, 'job.json'), 'utf8');
  assert.ok(!stored.includes('right horse') && !stored.includes('wrong'));
  // The askpass script was there for the one ssh only.
  assert.deepEqual(readdirSync(join(b.state, 'migrations', job.id)).sort(), ['id_ed25519', 'id_ed25519.pub', 'job.json', 'known_hosts']);
  assert.equal((await login({ method: 'installed', confirmHostKey: true })).body.code, 'state');
});

test('login: an unreachable machine is 502; boot_id equal marks the same machine; a refused key never was installed', async t => {
  const b = await setup(t, { bootId: () => 'shared-boot' });
  b.flag('down');
  const refused = await b.call('POST', '/api/migrations', { workspace: b.ws, source: b.sshSource() });
  assert.deepEqual([refused.status, refused.body.code], [502, 'unreachable']);
  assert.deepEqual(readdirSync(join(b.state, 'migrations')), []);
  await b.flag('down', false);
  // The machine's boot_id, as the probe reads it, is this one's: the fake id names it through the control directory.
  const { job } = await b.ok('POST', '/api/migrations', { workspace: b.ws, source: b.sshSource({ knownHost: 'oldbox ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMq' }) });
  assert.equal(job.hostKey, undefined);
  b.flag('down');
  assert.equal((await b.call('POST', `/api/migrations/${job.id}/login`, { method: 'password', password: 'right horse', confirmHostKey: true })).body.code, 'unreachable');
  await b.flag('down', false);
  const bootFile = '/proc/sys/kernel/random/boot_id';
  const machineBoot = readFileSync(bootFile, 'utf8').trim();
  await b.restart({ bootId: () => machineBoot });
  const same = await b.ok('POST', `/api/migrations/${job.id}/login`, { method: 'password', password: 'right horse', confirmHostKey: true });
  assert.equal(same.job.sameMachine, true);
});

test('containers: the source docker lists, B itself left out, workstation-like ones marked, another v0.3 host named; denied and absent docker refused', async t => {
  const self = 'b'.repeat(64);
  const machineBoot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const b = await setup(t, { bootId: () => machineBoot, selfContainer: () => self });
  writeFileSync(join(b.ctl, 'ps.txt'), [
    ['a'.repeat(64), 'pf-workstation-1', 'ghcr.io/x/polyforge-workstation:0.2.4', 'running', 'com.docker.compose.project=pf,com.docker.compose.service=workstation'],
    [self, 'polyforge-station', 'polyforge-host:0.3', 'running', ''],
    ['c'.repeat(64), 'redis', 'redis:7', 'exited', 'com.docker.compose.service=cache'],
    ['d'.repeat(64), 'pf-station-1', 'polyforge-base:0.3.0-dev.31', 'running', 'com.docker.compose.project=pf,com.docker.compose.service=station'],
  ].map(row => row.join('\t')).join('\n'));
  const job = await b.ready();
  assert.equal(job.sameMachine, true);
  const listed = await b.ok('GET', `/api/migrations/${job.id}/containers`);
  // polyforge#319 b: a v0.3 host is no source to install into (its own 「⋯ → 导出」 exports); the page says so.
  assert.deepEqual(listed.containers.map((row: any) => [row.name, row.state, row.candidate, row.host]),
    [['pf-workstation-1', 'running', true, undefined], ['redis', 'exited', false, undefined], ['pf-station-1', 'running', false, true]]);
  assert.doesNotMatch(b.log(), /json \./);
  b.flag('docker-denied');
  const denied = await b.ready();
  assert.equal(denied.docker, 'denied');
  assert.deepEqual([(await b.call('GET', `/api/migrations/${denied.id}/containers`)).status, (await b.call('GET', `/api/migrations/${denied.id}/containers`)).body.code], [403, 'docker-denied']);
});

test('docker only in the login\'s ~/.local/bin (where a v0.3 host\'s container engine puts it): found, and every docker command names it', async t => {
  const b = await setup(t);
  b.flag('docker-off-path');
  mkdirSync(join(b.home, '.local', 'bin'), { recursive: true });
  const docker = join(b.home, '.local', 'bin', 'docker');
  renameSync(join(b.bin, 'docker'), docker);
  writeFileSync(join(b.ctl, 'ps.txt'), ['a'.repeat(64), 'pf-workstation-1', 'ghcr.io/x/polyforge-workstation:0.2.4', 'running',
    'com.docker.compose.project=pf,com.docker.compose.service=workstation'].join('\t'));
  const job = await b.ready();
  assert.equal(job.docker, 'direct');
  const listed = await b.ok('GET', `/api/migrations/${job.id}/containers`);
  assert.deepEqual(listed.containers.map((row: any) => [row.name, row.candidate]), [['pf-workstation-1', true]]);
  assert.ok(b.log().split('\n').some(line => line.startsWith(`'${docker}' ps `)), b.log());
  // Neither on PATH nor there: absent, as before.
  rmSync(docker);
  assert.equal((await b.ready()).docker, 'absent');
});

test('readManifest: both package formats (pf-v02-export/1 and /2) are packages; another format is not', { timeout: 10_000 }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-manifest-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [format, ok] of [['pf-v02-export/1', true], ['pf-v02-export/2', true], ['pf-v02-export/3', false]] as const) {
    const { bytes } = writePackage(join(dir, format.replace('/', '-')), { size: 1024, format });
    const read = readManifest(bytes, true);
    if (ok) assert.equal(typeof read === 'object' && read.summary.exportId, 'e1', format);
    else assert.equal(read, 'not-package', format);
  }
});

test('readManifest: a test package\'s label is in the summary; a label of another shape is not', { timeout: 10_000 }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-manifest-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const summary = (test: unknown, name: string) => {
    const read = readManifest(writePackage(join(dir, name), { size: 1024, test }).bytes, true);
    assert.ok(typeof read === 'object', name);
    return read.summary;
  };
  assert.equal(summary('migrate-e2e', 'marked').test, 'migrate-e2e');
  assert.equal(summary(undefined, 'plain').test, undefined);
  assert.equal('test' in summary(undefined, 'plain2'), false);
  for (const [i, odd] of [true, 'Has Space', '-x', 'a'.repeat(33), 7].entries()) assert.equal(summary(odd, `odd${i}`).test, undefined, String(odd));
});

test('packages: candidates under HOME with size, .sha256 and the manifest summary; a manual path; a stopped container', async t => {
  const b = await setup(t);
  const pkg = writePackage(join(b.home, 'scratch', 'raw', 'batch'));
  writeFileSync(join(b.home, 'scratch', 'raw', 'batch', 'pf-v02-export-20261203T000000Z-00000000.tar.gz'), 'not a package');
  const job = await b.ready();
  const listed = (await b.ok('GET', `/api/migrations/${job.id}/packages`)).packages;
  assert.equal(listed.length, 1);
  assert.deepEqual([listed[0].path, listed[0].size, listed[0].sha256], [pkg.path, pkg.bytes.length, pkg.digest]);
  assert.deepEqual(listed[0].manifest, { exportId: 'e1', createdAt: '2026-12-04T01:02:03Z', environment: 'v0.2-workstation', workspace: '/workspace/demo', entries: 1, bytes: 512 * 1024 });
  assert.ok(listed[0].mtime > Date.now() - 600_000);
  const manual = await b.call('GET', `/api/migrations/${job.id}/packages?path=${encodeURIComponent(join(b.home, 'scratch', 'raw', 'batch', 'pf-v02-export-20261203T000000Z-00000000.tar.gz'))}`);
  assert.deepEqual([manual.status, manual.body.code], [422, 'not-package']);
  assert.equal((await b.call('GET', `/api/migrations/${job.id}/packages?path=/nowhere/x.tar.gz`)).body.code, 'not-package');
  b.container('old', { running: false });
  const stopped = await b.call('GET', `/api/migrations/${job.id}/packages?container=old`);
  assert.deepEqual([stopped.status, stopped.body.code], [409, 'container-stopped']);
  const inStopped = (await b.ok('GET', `/api/migrations/${job.id}/packages?container=old&path=${encodeURIComponent(pkg.path)}`)).packages;
  assert.deepEqual([inStopped[0].size, inStopped[0].sha256, inStopped[0].manifest.environment], [pkg.bytes.length, pkg.digest, 'v0.2-workstation']);
  assert.equal((await b.call('GET', `/api/migrations/${job.id}/packages?container=gone`)).body.code, 'container-missing');
  assert.equal((await b.call('GET', `/api/migrations/${job.id}/packages?other=1`)).body.code, 'invalid');
});

test('the stream: tail -c +N into .part, verified against .sha256, placed under <pkg8>/package, key and private key removed; 导入', async t => {
  const b = await setup(t);
  const pkg = writePackage(join(b.home, 'exports'), { size: 3 * 1024 * 1024 });
  const job = await b.ready();
  const started = await b.ok('POST', `/api/migrations/${job.id}/start`, { path: pkg.path });
  assert.deepEqual([started.job.status, started.job.transport, started.job.package], ['transferring', 'stream', { name: pkg.name, size: pkg.bytes.length, sha256: pkg.digest }]);
  const done = await b.until(job.id, row => row.status === 'importable');
  const placed = join(b.ws, 'v02-import', pkg.digest.slice(0, 8), 'package', pkg.name);
  assert.equal(sha(readFileSync(placed)), pkg.digest);
  assert.equal(existsSync(b.part(job.id)), false);
  // The key goes right after the package is in place.
  assert.equal(done.status, 'importable');
  await b.until(job.id, row => row.keyRemoved === true);
  assert.equal(b.authorized(), '');
  for (let i = 0; i < 40 && existsSync(join(b.state, 'migrations', job.id, 'id_ed25519')); i++) await delay(25);
  assert.equal(existsSync(join(b.state, 'migrations', job.id, 'id_ed25519')), false);
  assert.match(b.log(), /sh -c 'tail -c \+1 -- '\\''/);
  const imported = await b.ok('POST', `/api/migrations/${job.id}/import`);
  assert.equal(imported.job.status, 'imported');
  assert.deepEqual(imported.session, { id: 's1', title: `导入 v0.2 数据 · ${pkg.digest.slice(0, 8)}`, harness: 'pi' });
  assert.deepEqual(imported.job.import, { importId: pkg.digest, dir: `v02-import/${pkg.digest.slice(0, 8)}`, sessionId: 's1', title: `导入 v0.2 数据 · ${pkg.digest.slice(0, 8)}` });
  assert.equal(JSON.parse(readFileSync(join(b.ws, 'v02-import', pkg.digest.slice(0, 8), 'import.json'), 'utf8')).package.path, `v02-import/${pkg.digest.slice(0, 8)}/package/${pkg.name}`);
  assert.equal((await b.ok('POST', `/api/migrations/${job.id}/import`)).session.id, 's2');
  const list = await b.ok('GET', `/api/migrations?workspace=${encodeURIComponent(b.ws)}`);
  assert.deepEqual([list.jobs.length, list.kit, typeof list.free], [1, null, 'number']);
  assert.equal((await b.call('DELETE', `/api/migrations/${job.id}`)).status, 200);
  assert.equal(existsSync(placed), true);
  assert.equal((await b.call('GET', `/api/migrations/${job.id}`)).body.code, 'not-found');
});

test('the stream resumes where the .part ends: a dropped link, a refused reconnect with backoff, a stalled one (watchdog)', async t => {
  const b = await setup(t);
  const pkg = writePackage(join(b.home, 'exports'), { size: 4 * 1024 * 1024 });
  b.flag('throttle', true, '15');
  const job = await b.ready();
  await b.ok('POST', `/api/migrations/${job.id}/start`, { path: pkg.path });
  await b.until(job.id, row => row.progress?.received > 512 * 1024);
  b.flag('down');
  b.flag('cut');
  const reconnecting = await b.until(job.id, row => row.status === 'reconnecting' && row.progress.attempt >= 2);
  assert.equal(reconnecting.error.code, 'disconnected');
  assert.ok(reconnecting.progress.retryIn >= 0);
  const kept = b.size(b.part(job.id));
  assert.ok(kept > 0 && kept < pkg.bytes.length);
  await b.flag('cut', false);
  await b.flag('down', false);
  await b.until(job.id, row => row.status === 'transferring' && row.progress.received > kept + 64 * 1024);
  assert.match(b.log(), new RegExp(`tail -c \\+${kept + 1} --`));
  b.flag('stall');
  await b.until(job.id, row => row.progress?.stalledFor >= 1);
  await b.until(job.id, row => row.status === 'reconnecting', 5000);
  await b.flag('stall', false);
  await b.flag('throttle', false);
  await b.until(job.id, row => row.status === 'importable');
  assert.equal(sha(readFileSync(join(b.ws, 'v02-import', pkg.digest.slice(0, 8), 'package', pkg.name))), pkg.digest);
});

test('a source changed mid-transfer starts over from 0; a .sha256 that disagrees fails and deletes; retry starts over', async t => {
  const b = await setup(t);
  const dir = join(b.home, 'exports');
  const pkg = writePackage(dir, { size: 2 * 1024 * 1024 });
  b.flag('throttle', true, '20');
  const job = await b.ready();
  await b.ok('POST', `/api/migrations/${job.id}/start`, { path: pkg.path });
  await b.until(job.id, row => row.progress?.received > 256 * 1024);
  b.flag('cut');
  await b.until(job.id, row => row.status === 'reconnecting');
  const next = writePackage(dir, { size: 2 * 1024 * 1024 + 7 });
  await b.flag('cut', false);
  await b.flag('throttle', false);
  const done = await b.until(job.id, row => row.status === 'importable');
  assert.equal(done.package.sha256, next.digest);
  const bad = writePackage(join(b.home, 'bad'), { size: 300 * 1024, name: 'pf-v02-export-20261204T020202Z-bbbbbbbb.tar.gz', sidecar: 'f'.repeat(64) });
  const second = await b.ready();
  await b.ok('POST', `/api/migrations/${second.id}/start`, { path: bad.path });
  const failed = await b.until(second.id, row => row.status === 'failed');
  assert.equal(failed.error.code, 'sha-mismatch');
  assert.equal(existsSync(b.part(second.id)), false);
  writeFileSync(`${bad.path}.sha256`, `${bad.digest}  ${bad.name}\n`);
  // A retry starts over from 0 and reads the .sha256 again.
  const retried = await b.ok('POST', `/api/migrations/${second.id}/retry`);
  assert.deepEqual([retried.job.status, retried.job.progress.received], ['transferring', 0]);
  assert.equal((await b.until(second.id, row => row.status === 'importable')).package.sha256, bad.digest);
});

test('needs-auth: a key refused mid-transfer stops it with the .part kept; retry hands out a new key; the same package resumes', async t => {
  const b = await setup(t);
  const pkg = writePackage(join(b.home, 'exports'), { size: 3 * 1024 * 1024 });
  b.flag('throttle', true, '15');
  const job = await b.ready();
  await b.ok('POST', `/api/migrations/${job.id}/start`, { path: pkg.path });
  await b.until(job.id, row => row.progress?.received > 512 * 1024);
  writeFileSync(join(b.home, '.ssh', 'authorized_keys'), '');
  b.flag('cut');
  const stuck = await b.until(job.id, row => row.status === 'needs-auth');
  assert.equal(stuck.error.code, 'auth-failed');
  await b.flag('cut', false);
  const kept = b.size(b.part(job.id));
  assert.ok(kept > 0);
  await delay(300);
  assert.equal((await b.ok('GET', `/api/migrations/${job.id}`)).job.status, 'needs-auth');
  const again = await b.ok('POST', `/api/migrations/${job.id}/retry`);
  assert.equal(again.job.status, 'login');
  assert.notEqual(again.job.publicKey, job.publicKey);
  assert.ok(again.job.hostKey);
  await b.ok('POST', `/api/migrations/${job.id}/login`, { method: 'password', password: 'right horse', confirmHostKey: true });
  await b.flag('throttle', false);
  await b.ok('POST', `/api/migrations/${job.id}/start`, { path: pkg.path });
  await b.until(job.id, row => row.status === 'importable');
  assert.match(b.log(), new RegExp(`tail -c \\+${kept + 1} --`));
});

test('cancel: the ssh stops, the .part and the key go; a finished job cannot be canceled; delete only finished jobs', async t => {
  const b = await setup(t);
  const pkg = writePackage(join(b.home, 'exports'), { size: 3 * 1024 * 1024 });
  b.flag('throttle', true, '20');
  const job = await b.ready();
  await b.ok('POST', `/api/migrations/${job.id}/start`, { path: pkg.path });
  await b.until(job.id, row => row.progress?.received > 256 * 1024);
  assert.equal((await b.call('DELETE', `/api/migrations/${job.id}`)).body.code, 'state');
  const canceled = await b.ok('POST', `/api/migrations/${job.id}/cancel`);
  assert.deepEqual([canceled.job.status, canceled.job.keyRemoved], ['canceled', true]);
  assert.equal(existsSync(b.part(job.id)), false);
  assert.equal(b.authorized(), '');
  await delay(200);
  assert.equal(existsSync(b.part(job.id)), false);
  assert.equal((await b.call('POST', `/api/migrations/${job.id}/cancel`)).body.code, 'state');
  assert.equal((await b.call('POST', `/api/migrations/${job.id}/cancel`, { extra: 1 })).body.code, 'invalid');
  // A job waiting for its login can be canceled too; its key was never installed, so nothing is left to remove.
  const { job: waiting } = await b.ok('POST', '/api/migrations', { workspace: b.ws, source: b.sshSource() });
  assert.equal((await b.ok('POST', `/api/migrations/${waiting.id}/cancel`)).job.keyRemoved, true);
  assert.equal((await b.call('DELETE', `/api/migrations/${job.id}`)).status, 200);
  assert.equal(existsSync(join(b.state, 'migrations', job.id)), false);
});

test('one transfer at a time; the space check (no size cap); a <pkg8> holding another package; a package already in place', async t => {
  const b = await setup(t, { freeBytes: async () => 10 * 1024 ** 3 });
  const pkg = writePackage(join(b.home, 'exports'), { size: 2 * 1024 * 1024 });
  b.flag('throttle', true, '30');
  const first = await b.ready();
  const second = await b.ready();
  await b.ok('POST', `/api/migrations/${first.id}/start`, { path: pkg.path });
  const busy = await b.call('POST', `/api/migrations/${second.id}/start`, { path: pkg.path });
  assert.deepEqual([busy.status, busy.body.code, busy.body.busyJob], [409, 'busy', first.id]);
  const mac = await b.call('POST', '/api/migrations', { workspace: b.ws, source: { kind: 'mac-local', engine: '/var/run/docker.sock', container: 'old', path: '/root/x.tar.gz', size: 10, sha256: 'a'.repeat(64) } });
  assert.equal(mac.body.code, 'busy');
  await b.ok('POST', `/api/migrations/${first.id}/cancel`);
  await b.flag('throttle', false);
  await b.restart({ freeBytes: async () => 2 * pkg.bytes.length });
  const full = await b.call('POST', `/api/migrations/${second.id}/start`, { path: pkg.path });
  assert.deepEqual([full.status, full.body.code, full.body.needed], [507, 'no-space', 2 * pkg.bytes.length + 1024 ** 3]);
  await b.restart({ freeBytes: async () => 100 * 1024 ** 4 });
  mkdirSync(join(b.ws, 'v02-import', pkg.digest.slice(0, 8)), { recursive: true });
  writeFileSync(join(b.ws, 'v02-import', pkg.digest.slice(0, 8), 'import.json'), JSON.stringify({ importId: 'f'.repeat(64) }));
  assert.equal((await b.call('POST', `/api/migrations/${second.id}/start`, { path: pkg.path })).body.code, 'conflict');
  writeFileSync(join(b.ws, 'v02-import', pkg.digest.slice(0, 8), 'import.json'), JSON.stringify({ importId: pkg.digest }));
  mkdirSync(join(b.ws, 'v02-import', pkg.digest.slice(0, 8), 'package'));
  writeFileSync(join(b.ws, 'v02-import', pkg.digest.slice(0, 8), 'package', pkg.name), pkg.bytes);
  const present = await b.ok('POST', `/api/migrations/${second.id}/start`, { path: pkg.path });
  assert.deepEqual([present.job.status, present.job.keyRemoved, present.job.transport], ['importable', true, undefined]);
});

test('a restart resumes a transfer from the .part; a stale lock is taken over; a live foreign holder keeps the job', async t => {
  const b = await setup(t);
  const pkg = writePackage(join(b.home, 'exports'), { size: 3 * 1024 * 1024 });
  b.flag('throttle', true, '20');
  const job = await b.ready();
  await b.ok('POST', `/api/migrations/${job.id}/start`, { path: pkg.path });
  await b.until(job.id, row => row.progress?.received > 256 * 1024);
  // A live process that is not this one holds the lock: the restarted service leaves the job to it.
  const holder = spawn('sleep', ['30'], { stdio: 'ignore' });
  t.after(() => holder.kill());
  const lock = join(b.state, 'migrations', job.id, 'lock');
  await b.restart({}, () => {
    const start = readFileSync(`/proc/${holder.pid}/stat`, 'utf8');
    writeFileSync(lock, JSON.stringify({ pid: holder.pid, start: start.slice(start.lastIndexOf(')') + 2).split(' ')[19] }));
  });
  const kept = b.size(b.part(job.id));
  await delay(400);
  assert.equal(b.size(b.part(job.id)), kept);
  holder.kill();
  await once(holder);
  await b.flag('throttle', false);
  await b.restart();
  await b.until(job.id, row => row.status === 'importable');
  assert.match(b.log(), new RegExp(`tail -c \\+${kept + 1} --`));
  for (let i = 0; i < 80 && existsSync(lock); i++) await delay(25);
  assert.equal(existsSync(lock), false);
});

async function once(child: ReturnType<typeof spawn>) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise(resolve => child.on('exit', resolve));
}

test('mac-local: B hands out the .part, watches it grow, waits for the Mac app, checks the pumped bytes and places them', async t => {
  const b = await setup(t);
  const pkg = writePackage(join(b.root, 'mac'), { size: 600 * 1024 });
  const source = { kind: 'mac-local', engine: '/Users/me/.docker/run/docker.sock', container: 'workstation-1', path: '/root/exports/x.tar.gz', size: pkg.bytes.length, sha256: pkg.digest };
  const { job } = await b.ok('POST', '/api/migrations', { workspace: b.ws, source });
  assert.deepEqual([job.status, job.transport, job.partPath, job.received, job.keyRemoved], ['transferring', 'mac-local', b.part(job.id), 0, true]);
  assert.deepEqual(job.source, { kind: 'mac-local', label: 'workstation-1', container: 'workstation-1', path: '/root/exports/x.tar.gz' });
  appendFileSync(job.partPath, pkg.bytes.subarray(0, 200 * 1024));
  // The count the Mac app resumes from is the .part's size right now, in the job and in the list.
  const now = await b.ok('GET', `/api/migrations/${job.id}`);
  assert.deepEqual([now.job.received, now.job.progress.received, now.job.package.size, now.job.partPath], [200 * 1024, 200 * 1024, pkg.bytes.length, b.part(job.id)]);
  const row = (await b.ok('GET', '/api/migrations')).jobs[0];
  assert.deepEqual([row.progress.received, row.package.size, row.partPath], [200 * 1024, pkg.bytes.length, b.part(job.id)]);
  await b.until(job.id, row => row.status === 'waiting-pump');
  appendFileSync(job.partPath, pkg.bytes.subarray(200 * 1024, 400 * 1024));
  await b.until(job.id, row => row.status === 'transferring' && row.received === 400 * 1024);
  const early = await b.call('POST', `/api/migrations/${job.id}/pumped`, { size: pkg.bytes.length });
  assert.deepEqual([early.status, early.body.code, early.body.received], [409, 'incomplete', 400 * 1024]);
  // The Mac app quits; B restarts; the Mac app comes back and asks where to go on.
  await b.restart();
  assert.equal((await b.ok('GET', `/api/migrations/${job.id}`)).job.received, 400 * 1024);
  appendFileSync(job.partPath, pkg.bytes.subarray(400 * 1024));
  await b.ok('POST', `/api/migrations/${job.id}/pumped`, { size: pkg.bytes.length });
  const done = await b.until(job.id, row => row.status === 'importable');
  assert.equal(done.package.sha256, pkg.digest);
  assert.equal(sha(readFileSync(join(b.ws, 'v02-import', pkg.digest.slice(0, 8), 'package', 'x.tar.gz'))), pkg.digest);
  const wrong = await b.ok('POST', '/api/migrations', { workspace: b.ws, source: { ...source, sha256: 'e'.repeat(64) } });
  appendFileSync(wrong.job.partPath, pkg.bytes);
  await b.ok('POST', `/api/migrations/${wrong.job.id}/pumped`, { size: pkg.bytes.length });
  assert.equal((await b.until(wrong.job.id, row => row.status === 'failed')).error.code, 'sha-mismatch');
  const retried = await b.ok('POST', `/api/migrations/${wrong.job.id}/retry`);
  assert.deepEqual([retried.job.status, b.size(b.part(wrong.job.id))], ['transferring', 0]);
  await b.ok('POST', `/api/migrations/${wrong.job.id}/cancel`);
  // A file on the Mac itself: no container.
  const own = await b.ok('POST', '/api/migrations', { workspace: b.ws, source: { kind: 'mac-local', engine: 'mac', path: '/Users/me/Downloads/x.tar.gz', size: pkg.bytes.length, sha256: pkg.digest } });
  assert.deepEqual([own.job.status, own.job.source], ['importable', { kind: 'mac-local', label: '/Users/me/Downloads/x.tar.gz', path: '/Users/me/Downloads/x.tar.gz' }]);
  assert.equal((await b.call('POST', `/api/migrations/${job.id}/pumped`, { size: 1 })).body.code, 'state');
});

test('the kit: 404 kit-missing without the Bundle files; the same gzip as the export kit with its sha256 otherwise', async t => {
  const b = await setup(t);
  assert.deepEqual([(await b.call('GET', '/api/migrations/kit')).status, (await b.call('GET', '/api/migrations/kit')).body.code], [404, 'kit-missing']);
  const kit = join(b.root, 'migrate-v02');
  mkdirSync(join(kit, 'skills', 'export-v02'), { recursive: true });
  writeFileSync(join(kit, 'export-v02.mjs'), 'console.log("export");\n');
  writeFileSync(join(kit, 'skills', 'export-v02', 'SKILL.md'), '---\nname: export-v02\n---\n');
  writeFileSync(join(kit, 'export-guide.json'), readFileSync(new URL('../../migrate-v02/export-guide.json', import.meta.url)));
  await b.restart({ kit });
  const got = await b.call('GET', '/api/migrations/kit');
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'application/gzip');
  assert.equal(got.headers.get('x-kit-sha256'), sha(got.body.bytes));
  assert.match(got.headers.get('content-disposition')!, /filename="export-v02-kit.tar.gz"/);
  const list = await b.ok('GET', '/api/migrations');
  assert.deepEqual(list.kit, { file: 'export-v02-kit.tar.gz', size: got.body.bytes.length, sha256: sha(got.body.bytes) });
});

test('the kit into a running container (POST <id>/kit): both skills directories, the old copy replaced whole, a failure keeps it', { timeout: 60_000 }, async t => {
  const b = await setup(t);
  const job = await b.ready();
  b.container('old');
  const kitPath = `/api/migrations/${job.id}/kit`;
  // No export kit on this host: nothing to install.
  assert.deepEqual([(await b.call('POST', kitPath, { container: 'old' })).status, (await b.call('POST', kitPath, { container: 'old' })).body.code], [404, 'kit-missing']);
  const kit = join(b.root, 'migrate-v02');
  mkdirSync(join(kit, 'skills', 'export-v02'), { recursive: true });
  writeFileSync(join(kit, 'export-v02.mjs'), 'console.log("export");\n');
  writeFileSync(join(kit, 'skills', 'export-v02', 'SKILL.md'), '---\nname: export-v02\n---\n');
  writeFileSync(join(kit, 'export-guide.json'), readFileSync(new URL('../../migrate-v02/export-guide.json', import.meta.url)));
  await b.restart({ kit });
  const pi = join(b.home, '.pi', 'agent', 'skills');
  const claude = join(b.home, '.claude', 'skills');
  // An older copy in Pi's directory, with a file the kit does not have: replaced whole.
  mkdirSync(join(pi, 'export-v02'), { recursive: true });
  writeFileSync(join(pi, 'export-v02', 'SKILL.md'), 'old');
  writeFileSync(join(pi, 'export-v02', 'stale.txt'), 'old');
  const installed = await b.ok('POST', kitPath, { container: 'old' });
  assert.deepEqual(installed, { installed: [join(pi, 'export-v02'), join(claude, 'export-v02')] });
  for (const dir of [pi, claude]) {
    assert.deepEqual(readdirSync(join(dir, 'export-v02')).sort(), ['SKILL.md', 'export-v02.mjs', '使用说明.txt'], dir);
    assert.equal(readFileSync(join(dir, 'export-v02', 'export-v02.mjs'), 'utf8'), 'console.log("export");\n');
    assert.deepEqual(readdirSync(dir), ['export-v02'], `${dir}: no temporary directory left`);
  }
  assert.match(b.log(), /docker exec -i 'old' sh -c /);
  // The job did not move: still choosing its package.
  assert.equal((await b.ok('GET', `/api/migrations/${job.id}`)).job.status, 'ready');

  // The second rename fails (a stand-in mv refuses Claude Code's copy once): both old copies come back, no temporary directory stays.
  writeFileSync(join(pi, 'export-v02', 'SKILL.md'), 'pi kept');
  writeFileSync(join(claude, 'export-v02', 'SKILL.md'), 'claude kept');
  const realMv = execFileSync('sh', ['-c', 'command -v mv'], { encoding: 'utf8' }).trim();
  writeFileSync(join(b.bin, 'mv'), `#!/bin/sh\nfor a; do last=$a; done\ncase "$last" in */.claude/skills/export-v02) [ -e "$CTL/mvfail" ] && { rm -f "$CTL/mvfail"; echo "mv: cannot move: Read-only file system" >&2; exit 1; };; esac\nexec ${realMv} "$@"\n`, { mode: 0o755 });
  b.flag('mvfail');
  const refused = await b.call('POST', kitPath, { container: 'old' });
  assert.deepEqual([refused.status, refused.body.code], [502, 'install-failed']);
  assert.equal(refused.body.error, '装不进这个容器：mv: cannot move: Read-only file system');
  assert.equal(existsSync(join(b.ctl, 'mvfail')), false, 'the stand-in mv refused once');
  assert.deepEqual([readFileSync(join(pi, 'export-v02', 'SKILL.md'), 'utf8'), readFileSync(join(claude, 'export-v02', 'SKILL.md'), 'utf8')], ['pi kept', 'claude kept']);
  assert.deepEqual([readdirSync(pi), readdirSync(claude)], [['export-v02'], ['export-v02']]);
  // No tar in the container: the old copies stay as they were, nothing half-written.
  writeFileSync(join(b.bin, 'tar'), '#!/bin/sh\necho "sh: tar: not found" >&2\nexit 127\n', { mode: 0o755 });
  const noTar = await b.call('POST', kitPath, { container: 'old' });
  assert.deepEqual([noTar.status, noTar.body.code], [502, 'install-failed']);
  assert.match(noTar.body.error, /tar/);
  assert.deepEqual([readFileSync(join(pi, 'export-v02', 'SKILL.md'), 'utf8'), readFileSync(join(claude, 'export-v02', 'SKILL.md'), 'utf8')], ['pi kept', 'claude kept']);
  assert.deepEqual([readdirSync(pi), readdirSync(claude)], [['export-v02'], ['export-v02']]);

  // Refusals: a stopped or missing container, a job not logged in, docker denied, a bad body, a wrong method.
  b.container('stopped', { running: false });
  const stopped = await b.call('POST', kitPath, { container: 'stopped' });
  assert.deepEqual([stopped.status, stopped.body.code], [409, 'container-stopped']);
  assert.equal((await b.call('POST', kitPath, { container: 'gone' })).body.code, 'container-missing');
  for (const body of [{ container: '' }, { container: '-rf' }, { container: 'old', extra: 1 }]) assert.equal((await b.call('POST', kitPath, body)).body.code, 'invalid');
  assert.equal((await b.call('GET', kitPath)).status, 405);
  const { job: fresh } = await b.ok('POST', '/api/migrations', { workspace: b.ws, source: b.sshSource() });
  assert.equal((await b.call('POST', `/api/migrations/${fresh.id}/kit`, { container: 'old' })).body.code, 'state');
  b.flag('docker-denied');
  const denied = await b.ready();
  assert.equal((await b.call('POST', `/api/migrations/${denied.id}/kit`, { container: 'old' })).body.code, 'docker-denied');
});

test('the list names the packages this host imported: an import that finished, not one undone, under way or unreadable', async t => {
  const b = await setup(t);
  assert.deepEqual((await b.ok('GET', '/api/migrations')).imported, []);
  const digest = (n: number) => String(n).repeat(64);
  const put = (dir: string, body: string) => {
    mkdirSync(join(b.state, 'imports', dir), { recursive: true });
    writeFileSync(join(b.state, 'imports', dir, 'import-state.json'), body);
  };
  put(digest(1), JSON.stringify({ importId: digest(1), status: 'done' }));
  put(digest(2), JSON.stringify({ importId: digest(2), status: 'undone' }));
  put(digest(3), JSON.stringify({ importId: digest(3), status: 'applying' }));
  put(digest(4), '{not json');
  put('not-a-digest', JSON.stringify({ status: 'done' }));
  mkdirSync(join(b.state, 'imports', digest(5)), { recursive: true });
  put(digest(6), JSON.stringify({ importId: digest(6), status: 'done' }));
  assert.deepEqual((await b.ok('GET', '/api/migrations')).imported, [digest(1), digest(6)]);
});

test('the list names the workspaces a package can go to: the page on another host reads them only through this route', async t => {
  const b = await setup(t);
  const other = join(b.work, 'beta');
  const off = join(b.work, 'gamma');
  await b.restart({ workspaces: { ...b.options.workspaces, registered: () => [{ path: b.ws, name: 'alpha' }, { path: other, name: 'beta' }, { path: off, name: 'gamma' }],
    disabledAt: path => path === off } });
  // beta's directory was never made: listed, marked missing (polyforge#319 e).
  assert.deepEqual((await b.ok('GET', '/api/migrations')).workspaces, [{ path: b.ws, name: 'alpha' }, { path: other, name: 'beta', missing: true }]);
  await b.restart({ workspaces: { ...b.options.workspaces, registered: () => undefined } });
  assert.deepEqual((await b.ok('GET', '/api/migrations')).workspaces, []);
});

test('a key refused on a read or on start: 409 auth-failed (401 stays the host login\'s), the job needs a new login', async t => {
  const b = await setup(t);
  const pkg = writePackage(join(b.home, 'exports'));
  const refused = async (call: (id: string) => Promise<{ status: number; body: Record<string, any> }>) => {
    const job = await b.ready();
    writeFileSync(join(b.home, '.ssh', 'authorized_keys'), '');
    const answer = await call(job.id);
    assert.deepEqual([answer.status, answer.body.code, answer.body.ok], [409, 'auth-failed', false]);
    assert.match(answer.body.error, /拒绝了临时钥匙/);
    assert.equal((await b.ok('GET', `/api/migrations/${job.id}`)).job.status, 'needs-auth');
  };
  await refused(id => b.call('GET', `/api/migrations/${id}/containers`));
  await refused(id => b.call('GET', `/api/migrations/${id}/packages`));
  await refused(id => b.call('GET', `/api/migrations/${id}/packages?path=${encodeURIComponent(pkg.path)}`));
  await refused(id => b.call('POST', `/api/migrations/${id}/start`, { path: pkg.path }));
  // The label is only shown: a long user@host fits.
  const long = `root@${'a'.repeat(200)}.example`;
  assert.equal((await b.ok('POST', '/api/migrations', { workspace: b.ws, source: b.sshSource({ label: long }) })).job.source.label, long);
  assert.equal((await b.call('POST', '/api/migrations', { workspace: b.ws, source: b.sshSource({ label: 'x'.repeat(256) }) })).body.code, 'invalid');
});

test('requests: unknown fields and parameters 400, a wrong method 405, an unknown job 404, unregistered workspace 404', async t => {
  const b = await setup(t);
  const cases: [string, string, unknown, number, string][] = [
    ['POST', '/api/migrations', { workspace: b.ws, source: b.sshSource(), extra: 1 }, 400, 'invalid'],
    ['POST', '/api/migrations', { workspace: b.ws, source: b.sshSource({ port: 70000 }) }, 400, 'invalid'],
    ['POST', '/api/migrations', { workspace: b.ws, source: b.sshSource({ host: '-oProxyCommand=x' }) }, 400, 'invalid'],
    ['POST', '/api/migrations', { workspace: b.ws, source: { kind: 'ftp' } }, 400, 'invalid'],
    ['POST', '/api/migrations', { workspace: '/elsewhere', source: b.sshSource() }, 404, 'workspace-missing'],
    ['GET', '/api/migrations?workspace=/elsewhere', undefined, 404, 'workspace-missing'],
    ['PUT', '/api/migrations', {}, 405, 'method'],
    ['GET', '/api/migrations/0123456789abcdef', undefined, 404, 'not-found'],
    ['POST', '/api/migrations/kit', {}, 405, 'method'],
  ];
  for (const [method, path, body, status, code] of cases) {
    const answer = await b.call(method, path, body);
    assert.deepEqual([answer.status, answer.body.code, answer.body.ok], [status, code, false], `${method} ${path}`);
  }
  assert.equal((await b.call('GET', '/api/migrations/xyz')).status, 404);
  const { job } = await b.ok('POST', '/api/migrations', { workspace: b.ws, source: b.sshSource() });
  assert.equal((await b.call('POST', `/api/migrations/${job.id}/start`, { path: '/x' })).body.code, 'state');
  assert.equal((await b.call('GET', `/api/migrations/${job.id}/containers`)).body.code, 'state');
  assert.equal((await b.call('POST', `/api/migrations/${job.id}/import`)).body.code, 'state');
  assert.equal((await b.call('POST', `/api/migrations/${job.id}/pumped`, { size: 1 })).body.code, 'state');
  assert.equal((await b.call('POST', `/api/migrations/${job.id}/retry`)).body.code, 'state');
});

/** This Bundle's export kit in a migrate-v02 directory under the bench's root, the service restarted with it. */
async function withKit(b: Awaited<ReturnType<typeof setup>>) {
  const kit = join(b.root, 'migrate-v02');
  mkdirSync(join(kit, 'skills', 'export-v02'), { recursive: true });
  writeFileSync(join(kit, 'export-v02.mjs'), 'console.log("export");\n');
  writeFileSync(join(kit, 'skills', 'export-v02', 'SKILL.md'), '---\nname: export-v02\n---\n');
  writeFileSync(join(kit, 'export-guide.json'), readFileSync(new URL('../../migrate-v02/export-guide.json', import.meta.url)));
  await b.restart({ kit });
}

test('the kit into the machine itself (POST <id>/kit without a container, polyforge#319 a): the login user\'s skills directories; a HOME it cannot write says so', { timeout: 60_000 }, async t => {
  const b = await setup(t);
  await withKit(b);
  const job = await b.ready();
  const kitPath = `/api/migrations/${job.id}/kit`;
  const before = b.log().length;
  const installed = await b.ok('POST', kitPath, {});
  const pi = join(b.home, '.pi', 'agent', 'skills');
  const claude = join(b.home, '.claude', 'skills');
  assert.deepEqual(installed, { installed: [join(pi, 'export-v02'), join(claude, 'export-v02')] });
  for (const dir of [pi, claude]) assert.deepEqual(readdirSync(join(dir, 'export-v02')).sort(), ['SKILL.md', 'export-v02.mjs', '使用说明.txt'], dir);
  // Straight into the login's own shell: no docker involved.
  assert.doesNotMatch(b.log().slice(before), /docker/);
  assert.equal((await b.ok('GET', `/api/migrations/${job.id}`)).job.status, 'ready');
  // The login user cannot write its own HOME (the script's exit 33): the reason in words, the old copies untouched.
  const realMkdir = execFileSync('sh', ['-c', 'command -v mkdir'], { encoding: 'utf8' }).trim();
  writeFileSync(join(b.bin, 'mkdir'), `#!/bin/sh\ncase "$*" in *.claude/skills*) echo "mkdir: cannot create directory '$HOME/.claude/skills': Permission denied" >&2; exit 1;; esac\nexec ${realMkdir} "$@"\n`, { mode: 0o755 });
  const refused = await b.call('POST', kitPath, {});
  assert.deepEqual([refused.status, refused.body.code], [502, 'install-failed']);
  assert.equal(refused.body.error, `装不进这台机器：登录用户写不了自己的家目录（mkdir: cannot create directory '${claude}': Permission denied）`);
  // The same in a container names its default user.
  b.container('old');
  const inContainer = await b.call('POST', kitPath, { container: 'old' });
  assert.equal(inContainer.body.error, `装不进这个容器：容器的默认用户写不了自己的家目录（mkdir: cannot create directory '${claude}': Permission denied）`);
});

test('packages: the search reaches a bare-metal pf\'s workspace seven levels down in a container and on the machine (its HOME, /workspace, /root, /home), past no node_modules (polyforge#319 d)', { timeout: 60_000 }, async t => {
  const b = await setup(t);
  // The bench's find (migrations-fixture.ts): /workspace, /root and /home are directories of the bench.
  const fs = join(b.ctl, 'fs');
  const deep = writePackage(join(fs, 'root', 'code', 'team', 'ws', 'scratch', 'raw', '20261206T000000Z-v02-export-1a2b3c4d'));
  writePackage(join(fs, 'workspace', 'app', 'node_modules', 'x'), { name: 'pf-v02-export-20261206T000000Z-ffffffff.tar.gz' });
  mkdirSync(join(fs, 'home'), { recursive: true });
  b.container('old');
  const job = await b.ready();
  const inContainer = (await b.ok('GET', `/api/migrations/${job.id}/packages?container=old`)).packages;
  assert.deepEqual(inContainer.map((row: { path: string }) => row.path), [deep.path]);
  assert.match(readFileSync(join(b.ctl, 'find.log'), 'utf8'), /^\/workspace \/root \/home /m);
  const home = writePackage(join(b.home, 'a', 'b', 'c', 'd', 'ws', 'scratch', 'raw', '20261206T000000Z-v02-export-2b3c4d5e'),
    { name: 'pf-v02-export-20261206T000000Z-2b3c4d5e.tar.gz' });
  // The machine itself: its HOME nine levels down, and like a container /workspace, /root and /home (a bare-metal pf's
  // workspaces are often outside the login's HOME).
  const onMachine = (await b.ok('GET', `/api/migrations/${job.id}/packages`)).packages;
  assert.deepEqual(onMachine.map((row: { path: string }) => row.path), [home.path, deep.path]);
  assert.match(readFileSync(join(b.ctl, 'find.log'), 'utf8'), new RegExp(`^${b.home} /workspace /root /home `, 'm'));
});

test('a workspace whose directory is gone (polyforge#319 e): the list marks it; a new job and a start are refused 409 workspace-dir-missing with the fix, not a 500', { timeout: 60_000 }, async t => {
  const b = await setup(t);
  const job = await b.ready();
  const pkg = writePackage(join(b.home, 'scratch', 'raw', 'batch'));
  rmSync(b.ws, { recursive: true, force: true });
  const listed = await b.ok('GET', `/api/migrations?workspace=${encodeURIComponent(b.ws)}`);
  assert.deepEqual(listed.workspaces, [{ path: b.ws, name: 'alpha', missing: true }]);
  assert.equal(listed.free, undefined);
  const fix = `工作空间 alpha 的目录 ${b.ws} 不在了。请在这台主机的终端执行 mkdir -p '${b.ws}' 重新建好它，或在「设置 → 工作空间」移除这个工作空间后重新添加。`;
  const started = await b.call('POST', `/api/migrations/${job.id}/start`, { path: pkg.path });
  assert.deepEqual([started.status, started.body.code, started.body.error], [409, 'workspace-dir-missing', fix]);
  const created = await b.call('POST', '/api/migrations', { workspace: b.ws, source: b.sshSource() });
  assert.deepEqual([created.status, created.body.code], [409, 'workspace-dir-missing']);
  mkdirSync(b.ws);
  assert.deepEqual((await b.ok('GET', '/api/migrations')).workspaces, [{ path: b.ws, name: 'alpha' }]);
});
