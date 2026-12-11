// carries: apps/workstation/service/src.ts apps/workstation/service/native-aihub.ts
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { bindNativeAihub } from '../native-aihub.ts';
import { later, stop } from './fixtures/teardown.ts';

const repo = fileURLToPath(new URL('../../../..', import.meta.url));
const version = '0.3.0-rc.5';
const fixtureKey = 'ab'.repeat(24);
const me = { id: 'usr_fixture', display_name: 'workstation', user_type: 'human', role: 'writer' };
const install = { v: 1, id: 'op_fixture', kind: 'install', phase: 'running', step: 'start', touched: true, to: version };

// Only the production endpoint is fixed; never bind or call it outside an isolated Linux network namespace.
async function isolated(): Promise<boolean> {
  if (process.platform !== 'linux') return false;
  const link = await readFile('/proc/net/dev', 'utf8');
  const interfaces = link.split('\n').slice(2).filter(line => line.includes(':'));
  return interfaces.length === 1 && /^\s*lo:/.test(interfaces[0]!);
}

test('a native first install authenticates the default Cell before its socket serves', { timeout: 30_000 }, async t => {
  if (!await isolated()) return t.skip('requires a loopback-only network namespace');
  const dir = await mkdtemp(join(tmpdir(), 'pf-native-aihub-'));
  later(t, () => rm(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const cfg = join(home, '.config/polyforge/cli.toml');
  const state = join(dir, 'state');
  const release = join(dir, 'release');
  for (const path of [home, join(state, 'host'), join(state, 'aihub/data'), join(release, 'station'), join(release, 'bin'), join(release, 'web')]) {
    await mkdir(path, { recursive: true });
  }
  const initKey = join(state, 'aihub/hostop-init.key');
  await writeFile(initKey, `${fixtureKey}\n`, { mode: 0o600 });
  await writeFile(join(state, 'aihub/data/aihub.db'), 'fixture data');
  const op = join(state, 'host/host-op.json');
  await writeFile(op, JSON.stringify(install), { mode: 0o600 });
  await writeFile(join(state, 'host/host-key'), 'fixture web login\n', { mode: 0o600 });
  await writeFile(join(release, '.release.json'), JSON.stringify({ version, minClient: '0.3.0-rc.4' }));
  await writeFile(join(release, 'web/index.html'), '<!doctype html>fixture page');
  await symlink(join(repo, 'workflows'), join(release, 'workflows'));
  const observed: boolean[] = [];
  let reject = false;
  let onVerify: (() => Promise<void>) | undefined;
  const hub = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url !== '/api/v1/me') return res.writeHead(404).end('{}');
    const authorized = req.headers.authorization === `Bearer ${fixtureKey}`;
    observed.push(authorized);
    await onVerify?.();
    return authorized && !reject ? res.end(JSON.stringify(me)) : res.writeHead(401).end('{"code":"AUTH-401"}');
  }).listen(8420, '127.0.0.1');
  later(t, () => { hub.close(); hub.closeAllConnections(); });
  await once(hub, 'listening');
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>(resolve => { probe.close(() => resolve()); });
  const pf = join(release, 'bin/pf.mjs');
  execFileSync(process.execPath, [join(repo, 'apps/workstation/bundle/build-station.mjs'), '--out', join(release, 'station'), '--version', version]);
  execFileSync(process.execPath, [join(repo, 'packages/pf-cli/scripts/build.mjs'), '--outfile', pf, '--version', version]);
  const env = { HOME: home, PATH: process.env.PATH ?? '/usr/bin:/bin', PF_STATION_STATE: state, PF_STATION_PORT: String(port) };
  const cli = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, [pf, '--json', ...args], { cwd: home, env, encoding: 'utf8', timeout: 2000 });
    return JSON.parse(stdout);
  };
  const start = async () => {
    const child = spawn(process.execPath, [join(release, 'station/station.mjs')], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    later(t, () => stop(child));
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', data => { output += data; });
    const until = Date.now() + 10_000;
    for (;;) {
      const status = await cli('ops', 'status').catch(() => undefined);
      if (status?.version === version) break;
      assert.ok(child.exitCode === null && Date.now() < until, 'fixture never served its pf socket');
      await delay(30);
    }
    return async () => {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      assert.deepEqual(await exited, [0, null]);
      assert.ok(!output.includes(fixtureKey), 'the init key must not appear in station output');
    };
  };
  let end = await start();
  assert.deepEqual(await cli('whoami'), me);
  assert.deepEqual(observed, [true, true], 'verified before the first normal Cell request');
  const configured = await readFile(cfg, 'utf8');
  assert.ok(configured.includes('user_id = "usr_fixture"'));
  assert.ok(configured.includes('server = "http://127.0.0.1:8420"'));
  assert.equal((await stat(cfg)).mode & 0o777, 0o600);
  await end();
  await rm(op);
  end = await start();
  assert.deepEqual(await cli('whoami'), me);
  assert.deepEqual(observed, [true, true, true], 'normal restart does not verify the init key again');
  assert.equal(await readFile(cfg, 'utf8') === configured, true);
  assert.equal(await readFile(initKey, 'utf8') === `${fixtureKey}\n`, true);
  assert.equal(await readFile(join(state, 'aihub/data/aihub.db'), 'utf8'), 'fixture data');
  await end();

  const bind = (path: string, data: string) => bindNativeAihub(state, version, path, data, new AbortController().signal);
  const spare = join(dir, 'spare');
  await mkdir(spare);
  const file = join(spare, 'cli.toml');
  const data = join(spare, 'data');
  await writeFile(op, JSON.stringify(install), { mode: 0o600 });
  const prefs = '# preferences\n[daemon]\nagent_language = "en"\n';
  const existing = [
    'api_key = "fixture-operator"\n', 'api_key = ""\n', 'user_id = "usr_existing"\n',
    'server = "https://already-configured.example.invalid"\n', 'server = "http://localhost:8420"\n',
  ];
  for (const header of existing) {
    await writeFile(file, header + prefs, { mode: 0o600 });
    await bind(file, data);
    assert.equal(await readFile(file, 'utf8') === header + prefs, true, 'operator settings are unchanged');
  }
  await writeFile(file, prefs, { mode: 0o600 });
  for (const operation of [{ ...install, snapshot: 'fixture' }, { ...install, kind: 'upgrade' }, { ...install, from: version }]) {
    await writeFile(op, JSON.stringify(operation));
    await bind(file, data);
    assert.equal(await readFile(file, 'utf8'), prefs);
  }
  await writeFile(op, JSON.stringify(install));
  await bind(file, join(home, '.local/share/polyforge'));
  assert.equal(await readFile(file, 'utf8'), prefs, 'an existing default Cell is not rebound');
  const named = join(spare, 'cli-other.toml');
  const other = 'server = "http://127.0.0.1:8420"\napi_key = "fixture-operator"\n';
  await writeFile(named, other, { mode: 0o600 });
  await bind(file, data);
  assert.equal(await readFile(file, 'utf8'), prefs, 'binding does not displace a named Cell already using the Hub');
  assert.equal(await readFile(named, 'utf8') === other, true);
  await rm(named);
  await chmod(file, 0o644);
  await assert.rejects(bind(file, data), /check its contents and permissions/);
  assert.equal(await readFile(file, 'utf8'), prefs);
  await chmod(file, 0o600);
  await chmod(initKey, 0o644);
  await assert.rejects(bind(file, data), /private hostop-init.key/);
  assert.equal(await readFile(file, 'utf8'), prefs);
  await chmod(initKey, 0o600);
  assert.equal(observed.length, 3, 'ineligible installs do not probe AIHub');

  reject = true;
  await assert.rejects(bind(file, data), /Native AIHub did not verify/);
  assert.equal(await readFile(file, 'utf8'), prefs, 'a refused credential changes nothing');
  reject = false;
  onVerify = async () => { await writeFile(file, existing[0]! + prefs); };
  await bind(file, data);
  assert.equal(await readFile(file, 'utf8') === existing[0]! + prefs, true, 'an operator edit during verification wins');
  onVerify = undefined;
  await writeFile(file, prefs);
  await bind(file, data);
  assert.ok((await readFile(file, 'utf8')).endsWith(prefs.slice(prefs.indexOf('[daemon]'))));
  assert.ok((await readFile(file, 'utf8')).startsWith('# preferences\n'));
});
