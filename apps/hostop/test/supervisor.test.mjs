import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { currentOwner, isHostOpOwnerAlive } from '@polyforge/host';
import { buildHostop } from '../build.mjs';
import { linuxPlatform } from '../linux.ts';
import {
  createSupervisedServices, hostStatus, liveSupervisor, logTail, parseEnvFile, probePort, readCurrentVersion,
  readSupervisor, serviceSpecs, startHost, stationIssueFromLog, systemPath,
} from '../supervisor.ts';

const version = '0.3.0-rc.5';
const asLinux = { skip: process.platform !== 'linux' };
const source = name => fileURLToPath(new URL(`../${name}`, import.meta.url));
const marker = /^--- polyforge start \S+ ---$/m;
async function waitUntil(check, timeout = 20_000, interval = 50) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error('timed out waiting for supervisor state');
    await sleep(interval);
  }
}
async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}
const onceExit = child => new Promise(resolve => child.once('exit', (code, signal) => resolve([code, signal])));
const writeRecord = (hostDir, record) => writeFileSync(join(hostDir, 'supervisor.json'), `${JSON.stringify(record)}\n`, { mode: 0o600 });
async function makeHost(t, { crash = false, slowTerm = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hostop-supervisor-'));
  const account = { name: 'fixture', uid: 1000, home: join(root, 'account') };
  const install = join(account.home, '.local/lib/polyforge'), state = join(account.home, '.local/state/polyforge/station');
  const hostDir = join(state, 'host'), logs = join(hostDir, 'logs');
  const paths = { install, state, entry: join(account.home, '.local/bin/pf') };
  const release = join(install, 'releases', version);
  let port = await freePort(), aihubPort = await freePort();
  while (aihubPort === port || aihubPort === port + 1) aihubPort = await freePort();
  for (const dir of ['bin', 'runtime/bin', 'station', 'hostop']) mkdirSync(join(release, dir), { recursive: true });
  mkdirSync(hostDir, { recursive: true, mode: 0o700 });
  copyFileSync(process.execPath, join(release, 'runtime/bin/node'), constants.COPYFILE_FICLONE);
  chmodSync(join(release, 'runtime/bin/node'), 0o755);
  writeFileSync(join(release, 'bin/pf'),
    `#!/bin/sh\nexec "$(dirname "$0")/../runtime/bin/node" "$(dirname "$0")/../fake-aihub.mjs" "$@"\n`, { mode: 0o755 });
  writeFileSync(join(release, 'fake-aihub.mjs'), `import { createServer } from 'node:http';
const args = process.argv.slice(2), at = args.indexOf('--listen'), listen = at < 0 ? '127.0.0.1:8420' : args[at + 1];
const index = listen.lastIndexOf(':');
createServer((req, res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ code: 'AUTH-401' })); })
  .listen(Number(listen.slice(index + 1)), listen.slice(0, index) || '127.0.0.1');
`);
  writeFileSync(join(release, 'station/station.mjs'), `import { createServer } from 'node:net';
const mode = process.env.STATION_MODE;
if (mode === 'crash') { process.stdout.write('station crash\\n'); process.exit(1); }
createServer(socket => socket.end()).listen(Number(process.env.PF_STATION_PORT), '127.0.0.1');
if (mode === 'slow-stop') process.on('SIGTERM', () => { setTimeout(() => process.exit(0), 1500); });
`);
  writeFileSync(join(hostDir, 'host.json'),
    JSON.stringify({ port, aihubPort, origin: `http://127.0.0.1:${port}`, preview: `http://127.0.0.1:${port + 1}` }) + '\n');
  writeFileSync(join(hostDir, 'station.env'),
    `PF_STATION_PORT=${port}\nPF_STATION_AIHUB_PORT=${aihubPort}\nPATH=/usr/bin:/bin\nLANG=C.UTF-8\n` +
    `${crash ? 'STATION_MODE=crash\n' : slowTerm ? 'STATION_MODE=slow-stop\n' : ''}`);
  writeFileSync(join(hostDir, 'aihub.env'), `PF_AIHUB_LISTEN=127.0.0.1:${aihubPort}\n`);
  symlinkSync(`releases/${version}`, join(install, 'current'));
  await buildHostop(join(release, 'hostop/hostop.mjs'), [{ name: 'fixture-paths', setup(builder) {
    builder.onResolve({ filter: /^\.\/linux\.ts$/ }, () => ({ path: 'fixture', namespace: 'fixture' }));
    builder.onLoad({ filter: /./, namespace: 'fixture' }, () => ({ resolveDir: root, contents: `
      export * from ${JSON.stringify(source('linux.ts'))};
      export const nssAccount = async () => (${JSON.stringify(account)});
      export const accountPaths = () => (${JSON.stringify(paths)});
      export const linuxPlatform = () => { throw Error('no lifecycle platform in supervisor fixture'); };
    ` }));
  } }]);
  const argv = () => [join(install, 'current/runtime/bin/node'), join(install, 'current/hostop/hostop.mjs'), 'supervise', '--state', state];
  const start = (stdio = ['ignore', 'pipe', 'pipe']) => {
    const [file, ...args] = argv();
    const child = spawn(file, args, { stdio, env: { HOME: account.home, PATH: '/usr/bin:/bin' } });
    return { child, exit: onceExit(child) };
  };
  const cli = (...args) => spawnSync(argv()[0], [argv()[1], ...args], { encoding: 'utf8',
    env: { HOME: account.home, PATH: '/usr/bin:/bin' }, timeout: 5_000 });
  const f = { root, account, paths, install, state, hostDir, logs, release, port, aihubPort, start, cli }; // fixture
  t.after(async () => {
    const record = readSupervisor(hostDir);
    for (const pid of [record?.pid, ...Object.values(record?.services ?? {}).map(entry => entry.pid)]) {
      if (pid) try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
    await sleep(30);
    rmSync(root, { recursive: true, force: true });
  });
  return f;
}
test('the supervisor starts aihub then station, follows hold and stops cleanly on SIGTERM', { ...asLinux, timeout: 20_000 }, async t => {
  const f = await makeHost(t);
  const { child, exit } = f.start();
  try {
    await waitUntil(() => !!liveSupervisor(f.hostDir));
    await waitUntil(async () => {
      const record = readSupervisor(f.hostDir);
      return record?.services.aihub && record.services.station && await probePort(f.port);
    });
    const record = readSupervisor(f.hostDir);
    assert.equal(record.pid, child.pid);
    assert.equal(record.version, version);
    assert.ok(record.services.aihub.pidStart !== '' && record.services.station.pidStart !== '');
    for (const [file, mode] of [[join(f.hostDir, 'supervisor.json'), 0o600], [join(f.hostDir, 'supervisor.lock'), 0o600],
      [f.logs, 0o700], [join(f.logs, 'station.log'), 0o600]]) assert.equal(statSync(file).mode & 0o777, mode);
    for (const name of ['station', 'aihub']) assert.match(readFileSync(join(f.logs, `${name}.log`), 'utf8'), marker);
    const statusRun = f.cli('status');
    assert.equal(statusRun.status, 0);
    const status = JSON.parse(statusRun.stdout);
    assert.deepEqual([status.supervisor.running, status.services.station.running], [true, true]);
    assert.deepEqual(JSON.parse(f.cli('start-host').stdout), { started: false, reason: 'already-running' });
    const wrongState = f.cli('supervise', '--state', '/tmp/elsewhere');
    assert.deepEqual([wrongState.status, wrongState.stderr], [2, 'hostop-state-invalid\n']);
    writeFileSync(join(f.hostDir, 'hold'), '', { mode: 0o600 });
    await waitUntil(async () => !await probePort(f.port) && !await probePort(f.aihubPort));
    await waitUntil(() => Object.keys(readSupervisor(f.hostDir)?.services ?? {}).length === 0);
    rmSync(join(f.hostDir, 'hold'));
    await waitUntil(async () => {
      const next = readSupervisor(f.hostDir);
      return next?.services.aihub && next.services.station && await probePort(f.port);
    });
    await waitUntil(() => (readFileSync(join(f.logs, 'station.log'), 'utf8').match(/^--- polyforge start /gm) ?? []).length >= 2);
    child.kill('SIGTERM');
    assert.deepEqual(await exit, [0, null]);
    await waitUntil(async () => !await probePort(f.port) && !await probePort(f.aihubPort));
    assert.equal(liveSupervisor(f.hostDir), undefined);
    assert.match(readFileSync(join(f.logs, 'supervisor.log'), 'utf8'), /supervisor stopped/);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
});
test('a crashing station backs off and logs a new start marker on every restart', { ...asLinux, timeout: 20_000 }, async t => {
  const f = await makeHost(t, { crash: true });
  const { child, exit } = f.start();
  try {
    const stationLog = join(f.logs, 'station.log');
    await waitUntil(() => {
      try { return (readFileSync(stationLog, 'utf8').match(/^--- polyforge start \S+ ---$/gm) ?? []).length >= 2; }
      catch { return false; }
    });
    const markers = [...readFileSync(stationLog, 'utf8').matchAll(/^--- polyforge start (\S+) ---$/gm)];
    assert.ok(Date.parse(markers[1][1]) - Date.parse(markers[0][1]) >= 800, 'restart waited for the backoff');
    await waitUntil(() => readFileSync(join(f.logs, 'supervisor.log'), 'utf8').includes('crash loop'));
    child.kill('SIGTERM');
    assert.deepEqual(await exit, [0, null]);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
});
test('a second supervisor exits zero without touching services or startup records', { ...asLinux, timeout: 20_000 }, async t => {
  const f = await makeHost(t);
  const { child, exit } = f.start();
  try {
    await waitUntil(async () => !!liveSupervisor(f.hostDir)?.services.station && await probePort(f.port));
    const record = readFileSync(join(f.hostDir, 'supervisor.json'), 'utf8');
    const stationLog = readFileSync(join(f.logs, 'station.log'), 'utf8');
    const second = f.start(['ignore', 'ignore', 'ignore']);
    const result = await Promise.race([second.exit,
      sleep(3_000).then(() => { second.child.kill('SIGKILL'); throw new Error('second supervisor did not exit'); })]);
    assert.deepEqual(result, [0, null]);
    assert.equal(readFileSync(join(f.hostDir, 'supervisor.json'), 'utf8'), record);
    assert.equal(readFileSync(join(f.logs, 'station.log'), 'utf8'), stationLog);
    child.kill('SIGTERM');
    assert.deepEqual(await exit, [0, null]);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
});
test('concurrent start-host launches leave one supervisor and stop ends it', { ...asLinux, timeout: 20_000 }, async t => {
  const f = await makeHost(t);
  const results = await Promise.all([startHost(f.account, f.paths), startHost(f.account, f.paths)]);
  for (const result of results) assert.ok(result.started || result.reason === 'already-running', JSON.stringify(result));
  assert.ok(results.some(result => result.started));
  await waitUntil(async () => !!liveSupervisor(f.hostDir)?.services.station && await probePort(f.port));
  const record = liveSupervisor(f.hostDir);
  await waitUntil(() => (readFileSync(join(f.logs, 'supervisor.log'), 'utf8').match(/^supervisor started /gm) ?? []).length === 1);
  const services = createSupervisedServices(f.account, f.paths);
  assert.equal(await services.isActive(f.port), true);
  assert.match(await services.restartIdentity(), new RegExp(`^${record.services.station.pid}:\\d+/${record.services.aihub.pid}:\\d+$`));
  await services.stop(f.port);
  assert.equal(await probePort(f.port), false);
  assert.equal(await probePort(f.aihubPort), false);
  assert.equal(liveSupervisor(f.hostDir), undefined);
  assert.equal(existsSync(join(f.hostDir, 'hold')), true);
  assert.match(readFileSync(join(f.logs, 'supervisor.log'), 'utf8'), /supervisor stopped/);
});
test('stop clears services left behind when the supervisor was killed', { ...asLinux, timeout: 20_000 }, async t => {
  const f = await makeHost(t);
  const { child, exit } = f.start();
  await waitUntil(async () => !!liveSupervisor(f.hostDir)?.services.station && await probePort(f.port));
  child.kill('SIGKILL');
  assert.deepEqual(await exit, [null, 'SIGKILL']);
  assert.equal(liveSupervisor(f.hostDir), undefined);
  assert.equal(await probePort(f.port), true);
  await createSupervisedServices(f.account, f.paths).stop(f.port);
  assert.equal(await probePort(f.port), false);
  assert.equal(await probePort(f.aihubPort), false);
});
test('startHost takes over services left by a killed supervisor before starting fresh ones', { ...asLinux, timeout: 20_000 }, async t => {
  const f = await makeHost(t, { slowTerm: true });
  const { child, exit } = f.start();
  await waitUntil(async () => !!liveSupervisor(f.hostDir)?.services.station && await probePort(f.port));
  const old = readSupervisor(f.hostDir);
  const oldStation = { ...old.services.station, bootId: old.bootId }, oldAihub = { ...old.services.aihub, bootId: old.bootId };
  child.kill('SIGKILL');
  assert.deepEqual(await exit, [null, 'SIGKILL']);
  assert.equal(liveSupervisor(f.hostDir), undefined);
  assert.equal(await probePort(f.port), true);
  assert.deepEqual(await startHost(f.account, f.paths), { started: true });
  const takeover = readSupervisor(f.hostDir);
  assert.notEqual(takeover.pid, old.pid);
  assert.equal(liveSupervisor(f.hostDir)?.pid, takeover.pid);
  assert.equal(takeover.services.station?.pid, oldStation.pid);
  assert.equal(takeover.services.aihub?.pid, oldAihub.pid);
  await waitUntil(() => {
    const next = readSupervisor(f.hostDir);
    return next?.services.station?.pid !== oldStation.pid && next?.services.aihub?.pid !== oldAihub.pid &&
      !isHostOpOwnerAlive(oldStation) && !isHostOpOwnerAlive(oldAihub);
  });
  await waitUntil(async () => !!readSupervisor(f.hostDir)?.services.station && await probePort(f.port) && await probePort(f.aihubPort));
  const fresh = readSupervisor(f.hostDir);
  assert.equal(liveSupervisor(f.hostDir)?.pid, takeover.pid);
  assert.notEqual(fresh.services.station?.pid, oldStation.pid);
  assert.equal(isHostOpOwnerAlive(oldStation), false);
  assert.equal(isHostOpOwnerAlive(oldAihub), false);
  assert.equal(isHostOpOwnerAlive({ ...fresh.services.station, bootId: fresh.bootId }), true);
});
test('startHost reports hold, operation, not-installed and launch failures without touching hold', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hostop-starthost-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const account = { name: 'fixture', uid: 1000, home: join(root, 'account') };
  const paths = { install: join(account.home, '.local/lib/polyforge'), state: join(account.home, '.local/state/polyforge/station'),
    entry: join(account.home, '.local/bin/pf') };
  const hostDir = join(paths.state, 'host');
  mkdirSync(hostDir, { recursive: true, mode: 0o700 });
  const never = () => assert.fail('launch must not run');
  assert.deepEqual(await startHost(account, paths, { launch: never, launchWaitMs: 10 }), { started: false, reason: 'not-installed' });
  mkdirSync(join(paths.install, 'releases', version), { recursive: true });
  symlinkSync(`releases/${version}`, join(paths.install, 'current'));
  writeFileSync(join(hostDir, 'host.json'), '{}\n');
  writeFileSync(join(hostDir, 'hold'), '');
  assert.deepEqual(await startHost(account, paths, { launch: never, launchWaitMs: 10 }), { started: false, reason: 'hold' });
  rmSync(join(hostDir, 'hold'));
  writeFileSync(join(hostDir, 'host-op.json'), '{}\n');
  assert.deepEqual(await startHost(account, paths, { launch: never, launchWaitMs: 10 }), { started: false, reason: 'operation' });
  rmSync(join(hostDir, 'host-op.json'));
  const owner = currentOwner();
  const record = { v: 1, ...owner, startedAt: new Date().toISOString(), version, services: {} };
  writeRecord(hostDir, record);
  assert.deepEqual(await startHost(account, paths, { launch: never, launchWaitMs: 10 }), { started: false, reason: 'already-running' });
  rmSync(join(hostDir, 'supervisor.json'));
  assert.deepEqual(await startHost(account, paths, { launch: () => {}, launchWaitMs: 20 }), { started: false, reason: 'launch-failed' });
  assert.deepEqual(await startHost(account, paths, { launch: () => writeRecord(hostDir, record), launchWaitMs: 200 }), { started: true });
  assert.equal(existsSync(join(hostDir, 'hold')), false);
});
test('service commands follow current with the documented environments, umasks and stop limits', t => {
  const root = mkdtempSync(join(tmpdir(), 'hostop-services-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const account = { name: 'fixture', uid: 1000, home: join(root, 'account') };
  const paths = { install: join(root, 'install'), state: join(root, 'state'), entry: join(root, 'bin/pf') };
  const hostDir = join(paths.state, 'host');
  mkdirSync(hostDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(hostDir, 'host.json'), JSON.stringify({ port: 30141, aihubPort: 8455 }));
  writeFileSync(join(hostDir, 'aihub.env'), '# comment\r\nPF_AIHUB_LISTEN=127.0.0.1:8555\r\nEXTRA=value=with=equals\r\n\r\n');
  writeFileSync(join(hostDir, 'station.env'),
    'PATH=/custom/bin\r\nLANG=en_US.UTF-8\r\nPF_STATION_PORT=30141\r\n# note\r\nPOLYFORGE_X=1\r\n');
  mkdirSync(join(paths.install, 'releases'), { recursive: true });
  symlinkSync(`releases/${version}`, join(paths.install, 'current'));
  const specs = serviceSpecs(account, paths);
  assert.deepEqual(specs.map(spec => spec.name), ['aihub', 'station']);
  assert.deepEqual([specs[0].after, specs[0].stopTimeoutMs, specs[1].after, specs[1].stopTimeoutMs], [undefined, 20_000, 'aihub', 95_000]);
  const dir = join(paths.install, 'releases', version);
  const hub = specs[0].command(), station = specs[1].command();
  assert.equal(hub.file, '/bin/sh');
  assert.deepEqual(hub.args, ['-c', 'umask 0077; exec "$@"', 'polyforge-supervisor', join(dir, 'bin/pf'), 'aihub',
    '--data-dir', join(paths.state, 'aihub', 'data'), '--listen', '127.0.0.1:8555']);
  assert.deepEqual(hub.options, { cwd: '/', env: { HOME: account.home, PATH: systemPath, LANG: 'C.UTF-8',
    PF_AIHUB_BUILTIN: '1', PF_AIHUB_LISTEN: '127.0.0.1:8555', EXTRA: 'value=with=equals' } });
  assert.deepEqual(station.args, ['-c', 'umask 0022; ulimit -n 65536 2>/dev/null || ulimit -n "$(ulimit -Hn)"; exec "$@"', 'polyforge-supervisor',
    join(dir, 'runtime/bin/node'), join(dir, 'station/station.mjs')]);
  assert.deepEqual(station.options, { cwd: '/', env: { HOME: account.home, PATH: '/custom/bin', LANG: 'en_US.UTF-8', PF_STATION_PORT: '30141', POLYFORGE_X: '1' } });
  writeFileSync(join(hostDir, 'aihub.env'), 'EXTRA=only\n');
  const fallback = specs[0].command();
  assert.equal(fallback.args.at(-1), '127.0.0.1:8455');
  assert.equal('PF_AIHUB_LISTEN' in fallback.options.env, false);
  assert.deepEqual(parseEnvFile('# c\r\nA=1\r\nB=x=$HOME\r\n\r\n'), { A: '1', B: 'x=$HOME' });
  rmSync(join(paths.install, 'current'));
  symlinkSync('releases/0.3.0-rc.6', join(paths.install, 'current'));
  assert.equal(specs[0].command().args[3], join(paths.install, 'releases', '0.3.0-rc.6', 'bin/pf'));
  assert.equal(specs[1].command().args[3], join(paths.install, 'releases', '0.3.0-rc.6', 'runtime/bin/node'));
  assert.equal(specs[1].command().args[4], join(paths.install, 'releases', '0.3.0-rc.6', 'station/station.mjs'));
  rmSync(join(paths.install, 'current'));
  assert.equal(specs[0].command(), undefined);
  assert.equal(readCurrentVersion(paths.install), undefined);
});
test('stationIssue reads only after the last start marker and log tails stay bounded', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hostop-logs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hostDir = join(root, 'host'), logs = join(hostDir, 'logs'), stationLog = join(logs, 'station.log');
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const longIssue = `pf daemon: ${'x'.repeat(500)}`;
  writeFileSync(stationLog, ['--- polyforge start 2026-01-02T03:04:05.000Z ---', 'pf daemon: old refusal',
    '--- polyforge start 2026-01-02T03:04:06.000Z ---', 'pf daemon: warning', longIssue,
    ...Array.from({ length: 25 }, (_, i) => `line-${i + 1}`)].join('\n') + '\n');
  const issue = stationIssueFromLog(hostDir);
  assert.equal(issue, `${longIssue.slice(0, 397)}...`);
  assert.equal(issue.length, 400);
  const tail = logTail(hostDir, 'station');
  assert.deepEqual(tail.split('\n').length, 20);
  assert.ok(tail.startsWith('line-6\n') && tail.endsWith('line-25'));
  assert.equal(logTail(hostDir, 'aihub'), '');
  writeFileSync(join(logs, 'supervisor.log'), 'a'.repeat(9_000));
  assert.equal(logTail(hostDir, 'supervisor').length, 8_000);
  writeFileSync(stationLog, '--- polyforge start 2026-01-02T03:04:05.000Z ---\npf daemon: boot ok\n--- polyforge start 2026-01-02T03:04:06.000Z ---\n');
  assert.equal(stationIssueFromLog(hostDir), undefined);
  rmSync(stationLog);
  assert.equal(stationIssueFromLog(hostDir), undefined);
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  assert.equal(await probePort(port), true);
  await new Promise(resolve => server.close(resolve));
  assert.equal(await probePort(port), false);
  assert.equal(await probePort(0), false);
});
test('hostStatus reports installation, service liveness, ports, logs and host operations read-only', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hostop-status-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const account = { name: 'fixture', uid: 1000, home: join(root, 'account') };
  const paths = { install: join(account.home, '.local/lib/polyforge'), state: join(account.home, '.local/state/polyforge/station'),
    entry: join(account.home, '.local/bin/pf') };
  const hostDir = join(paths.state, 'host');
  mkdirSync(join(hostDir, 'logs'), { recursive: true, mode: 0o700 });
  mkdirSync(join(paths.install, 'releases', version), { recursive: true });
  symlinkSync(`releases/${version}`, join(paths.install, 'current'));
  writeFileSync(join(hostDir, 'host.json'), JSON.stringify({ port: 31111, aihubPort: 8455 }));
  writeFileSync(join(hostDir, 'hold'), '');
  writeFileSync(join(hostDir, 'host-op.json'), JSON.stringify({ v: 1, id: 'op_status', kind: 'upgrade', cmd: ['x'],
    client: 'fixture', phase: 'stuck', step: 'verify', touched: false, created: [],
    startedAt: '2026-01-02T03:04:05.000Z', attempt: 1, pid: 1, pidStart: '1', bootId: 'another-boot' }));
  writeFileSync(join(hostDir, 'logs/station.log'), '--- polyforge start 2026-01-02T03:04:05.000Z ---\npf daemon: refusal here\n');
  writeFileSync(join(hostDir, 'logs/aihub.log'), 'aihub line\n');
  const owner = currentOwner();
  const services = {
    aihub: { pid: owner.pid, pidStart: owner.pidStart, startedAt: '2026-01-02T03:04:06.000Z' },
    station: { pid: owner.pid, pidStart: owner.pidStart, startedAt: '2026-01-02T03:04:07.000Z' },
  };
  writeRecord(hostDir, { v: 1, pid: 999999, bootId: owner.bootId, pidStart: '1', startedAt: '2026-01-02T03:04:05.000Z', version, services });
  assert.equal(liveSupervisor(hostDir), undefined);
  const status = await hostStatus(account, paths, { probePort: async port => port === 31111 });
  assert.equal(status.v, 1);
  assert.equal(status.account, 'account');
  assert.equal(status.installed, true);
  assert.equal(status.current, version);
  assert.equal(status.hold, true);
  assert.deepEqual(status.hostOp, { id: 'op_status', kind: 'upgrade', phase: 'stuck', step: 'verify', attempt: 1,
    client: 'fixture', ownerAlive: false });
  assert.deepEqual(status.supervisor, { running: false });
  assert.deepEqual(status.services.aihub, { running: true, pid: owner.pid, startedAt: services.aihub.startedAt });
  assert.deepEqual(status.services.station, { running: true, pid: owner.pid, startedAt: services.station.startedAt });
  assert.deepEqual(status.ports, { page: { port: 31111, listening: true }, preview: { port: 31112, listening: false }, aihub: { port: 8455, listening: false } });
  assert.equal(status.logs.aihub, 'aihub line');
  assert.ok(status.logs.station.includes('pf daemon: refusal here'));
  assert.equal(status.stationIssue, 'pf daemon: refusal here');
  const live = { v: 1, ...owner, startedAt: '2026-01-02T03:04:05.000Z', version, services };
  writeRecord(hostDir, live);
  assert.equal(liveSupervisor(hostDir).version, version);
  assert.deepEqual((await hostStatus(account, paths, { probePort: async () => false })).supervisor,
    { running: true, pid: owner.pid, startedAt: live.startedAt, version });
  writeFileSync(join(hostDir, 'supervisor.json'), 'not json');
  assert.equal(readSupervisor(hostDir), undefined);
  rmSync(join(hostDir, 'supervisor.json'));
  const empty = await hostStatus({ ...account, uid: 0 },
    { install: join(root, 'empty-install'), state: join(root, 'empty-state'), entry: join(root, 'empty-pf') }, { probePort: async () => false });
  assert.deepEqual(empty, { v: 1, account: 'root', installed: false, current: null, hold: false, hostOp: null, supervisor: { running: false },
    services: { aihub: { running: false }, station: { running: false } }, logs: { supervisor: '', station: '', aihub: '' },
    ports: { page: { port: 30141, listening: false }, preview: { port: 30142, listening: false }, aihub: { port: 8420, listening: false } } });
});
test('lifecycle preflight and readdress refuse hosts with old service units', async t => {
  const home = mkdtempSync(join(tmpdir(), 'hostop-legacy-units-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const account = { name: 'fixture', uid: 1000, home };
  const calls = [];
  const cmd = async (file, args) => {
    calls.push([file, ...args]);
    return file === '/bin/sh' ? { code: 0, stdout: '', stderr: '' } : { code: 1, stdout: '', stderr: 'missing' };
  };
  const p = linuxPlatform(account, { id: 'op_old', kind: 'install' }, cmd);
  await assert.rejects(p.preflight('', version), /hostop-legacy-units-present/);
  assert.equal(calls[0][0], '/bin/sh');
  assert.deepEqual(calls[0].slice(-2),
    ['/etc/systemd/system/polyforge-station.service', '/etc/systemd/system/polyforge-aihub.service']);
  assert.equal(calls[0].join(' ').includes('tailscale'), false);
  const readdress = linuxPlatform(account, { id: 'op_old', kind: 'readdress' }, cmd);
  await assert.rejects(readdress.readdressApply('box.example.com', false), /hostop-legacy-units-present/);
});
