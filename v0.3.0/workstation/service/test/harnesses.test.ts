// carries: v0.3.0/workstation/service/harnesses.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createClaudeAdapter } from '../adapters/claude.ts';
import { createPiAdapter } from '../adapters/pi.ts';
import { readConfig } from '../config.ts';
import { createHarnesses } from '../harnesses.ts';
import { createStation } from '../station.ts';
import { SessionStore } from '../store.ts';

const origin = 'http://127.0.0.1:30143';
const password = 'synthetic fixture';
const harnessPath = '/api/harnesses';
const maintenance = '/api/workstation/maintenance';
const account = '/api/settings/claude-account';
const login = '/api/settings/claude-login';
const piPackage = '@earendil-works/pi-coding-agent';
const claudePackage = `@anthropic-ai/claude-code-linux-${process.arch}`;
// The first install takes whatever npm offers as the newest supported release, as an update does.
const firstPi = '1.5.0';
const firstClaude = '2.1.330';
const piSpec = `${piPackage}@${firstPi}`;
const claudeSpec = `${claudePackage}@${firstClaude}`;
const latestPi = '1.7.0';
const latestClaude = '2.1.332';
const updateFailed = 'Harness update failed. Check the installed version and retry.';
const installFailed = '安装失败，请重试。';
const checkFailed = (label: string, minimum: string) => `无法从 npm 查询 ${label} 的最新受支持版本（不低于 ${minimum}），请检查主机网络后重试。`;
const credentials = { CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'fixture-refresh-token', NPM_TOKEN: 'fixture-npm-token' };
const piFixture = new URL('../adapters/fixtures/pi.mjs', import.meta.url).href;
const claudeFixture = new URL('../adapters/fixtures/claude.mjs', import.meta.url).href;
const accountFixture = new URL('./fixtures/claude-account.mjs', import.meta.url).href;

const foreignInstall = (id: string) => `~/.local/bin/${id} 不是主机安装的，请按原方式更新，或移走后由主机安装。`;
const noLookup: typeof fetch = async () => assert.fail('a harness the workstation does not manage is never looked up on npm');

function restoreEnv(keys: string[]) {
  const original = new Map(keys.map(key => [key, process.env[key]]));
  return () => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

test('HTTP installs and updates both harnesses under ~/.local, keeps working versions, and resumes sessions after restart', {
  skip: process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch), timeout: 15_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-harness-install-'));
  const cwd = join(root, 'workspace');
  const state = join(root, 'state');
  const home = join(root, 'home');
  const prefix = join(home, '.local');
  const cliLog = join(root, 'cli.jsonl');
  const nativeLog = join(root, 'claude-native.jsonl');
  const claudeConfig = join(home, '.claude');
  const env = { HOME: home, PF_STATION_CLAUDE_FIXTURE_LOG: nativeLog,
    PF_CLAUDE_ACCOUNT_FIXTURE_MODE: 'signed-out', PF_CLAUDE_ACCOUNT_FIXTURE_PID: join(root, 'login.pid'), ...credentials };
  // The restricted Claude probe refuses ambient Claude credentials before it checks the executable, so a
  // developer shell that runs through a gateway would change the refusal reason asserted below. A harness
  // override would bypass the managed installation.
  const ambient = Object.keys(process.env).filter(key => /^(ANTHROPIC_|CLAUDE_CODE_)|^PF_STATION_(PI|CLAUDE)$/.test(key));
  const restore = restoreEnv([...Object.keys(env), ...ambient]);
  for (const key of ambient) delete process.env[key];
  Object.assign(process.env, env);
  const stations: ReturnType<typeof createStation>[] = [];
  t.after(async () => {
    await Promise.all(stations.map(station => station.close()));
    restore();
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(cwd);
  await mkdir(home, { mode: 0o700 });
  await mkdir(claudeConfig, { mode: 0o700 });
  await writeFile(join(claudeConfig, 'settings.json'), JSON.stringify({
    env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', ANTHROPIC_AUTH_TOKEN: 'synthetic-token' },
    polyforgeConnection: { name: 'fixture', address: 'http://127.0.0.1:9' },
  }), { mode: 0o600 });

  const gate = Promise.withResolvers<void>();
  const updateGate = Promise.withResolvers<void>();
  let piTag = firstPi;
  let claudeNewest = firstClaude;
  let registryError = false;
  let mismatchedPi = false;
  let installError = false;
  let firstPiFails = true;
  const lookups: string[] = [];
  const registry: typeof fetch = async (url, options) => {
    const target = new URL(url as URL);
    assert.equal(target.origin, 'https://registry.npmjs.org');
    assert.equal(options?.redirect, 'error');
    assert.deepEqual(options?.headers, { accept: 'application/vnd.npm.install-v1+json' });
    const name = decodeURIComponent(target.pathname.slice(1));
    lookups.push(name);
    if (registryError) return new Response('', { status: 503 });
    assert.ok(name === piPackage || name === claudePackage);
    if (name === piPackage) {
      // A stable latest tag takes precedence over untagged stable releases.
      return Response.json({ name, 'dist-tags': { latest: piTag }, versions: { [piTag]: {}, '1.20.0': {} } });
    }
    return Response.json({ name, 'dist-tags': { latest: '3.0.0-rc.1' }, versions: {
      [claudeNewest]: {}, '2.1.1000-beta.2': {}, '2.1.99': {}, '3.0.0': {}, 'https://unrelated.test/fixture.tgz': {},
    } });
  };
  const calls: { spec: string; prefix: string; scratch: string }[] = [];
  // Stands in for `npm install --global --prefix <prefix>`: the package lands in <prefix>/lib/node_modules and npm
  // links the command a package declares (Pi declares `pi`; Claude's native package declares none).
  async function install(spec: string, target: string, scratch: string, signal: AbortSignal) {
    calls.push({ spec, prefix: target, scratch });
    const initializing = spec === piSpec || spec === claudeSpec;
    // close() can abort before the service reaches the installer, and an aborted signal never fires 'abort' again:
    // waiting on it would keep harnesses.close() and the after hook pending forever.
    signal.throwIfAborted();
    await Promise.race([(initializing ? gate : updateGate).promise, once(signal, 'abort')]);
    signal.throwIfAborted();
    const pi = spec.startsWith(`${piPackage}@`);
    assert.ok(pi ? spec === piSpec || spec === `${piPackage}@${piTag}` : spec === claudeSpec || spec === `${claudePackage}@${claudeNewest}`);
    if (!initializing && installError) throw new Error('fixture installer error');
    if (spec === piSpec && firstPiFails) {
      firstPiFails = false;
      throw new Error('fixture network failure');
    }
    const relative = `lib/node_modules/${pi ? `${piPackage}/dist/bundle/cli.js` : `${claudePackage}/claude`}`;
    const bin = join(target, relative);
    await mkdir(dirname(bin), { recursive: true });
    if (pi) {
      await mkdir(join(target, 'bin'), { recursive: true });
      await rm(join(target, 'bin', 'pi'), { force: true });
      await symlink(`../${relative}`, join(target, 'bin', 'pi'));
    }
    const requested = spec.split('@').at(-1)!;
    const version = pi ? (mismatchedPi ? '1.4.1' : requested) : `${requested} (Claude Code)`;
    // npm replaces the file: a new inode, as an in-place upgrade does.
    await rm(bin, { force: true });
    await writeFile(bin, `#!/usr/bin/env node
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  if (process.env.PI_OFFLINE === '1') {
    for (const key of ${JSON.stringify(Object.keys(credentials))}) assert.equal(process.env[key], undefined);
  }
  console.log(${JSON.stringify(version)});
} else {
  appendFileSync(${JSON.stringify(cliLog)}, JSON.stringify({ bin: process.argv[1], args }) + '\\n');
  await import(${pi ? JSON.stringify(piFixture) : `args[0] === 'auth' ? ${JSON.stringify(accountFixture)} : ${JSON.stringify(claudeFixture)}`});
}
`, { mode: 0o700 });
  }

  async function serve() {
    const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_STATE: state, PF_STATION_WORKSPACE: cwd });
    const harnesses = createHarnesses(config, install, registry, home);
    const station = createStation(config, {
      pi: createPiAdapter(() => harnesses.executable('pi')),
      claude: createClaudeAdapter(() => harnesses.executable('claude')),
    }, harnesses);
    stations.push(station);
    station.server.listen(0, '127.0.0.1');
    await once(station.server, 'listening');
    let cookie: string | undefined;
    function send(path: string, body?: unknown, source = origin) {
      return new Promise<{ status: number; body: Record<string, any> }>((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body);
        const req = request({ hostname: '127.0.0.1', port: (station.server.address() as AddressInfo).port,
          path, method: payload === undefined ? 'GET' : 'POST', headers: { host: '127.0.0.1:30143', origin: source,
            ...(cookie && { cookie }), ...(payload && { 'content-type': 'application/json' }) } }, res => {
          cookie = res.headers['set-cookie']?.[0].split(';')[0] ?? cookie;
          let data = '';
          res.setEncoding('utf8').on('data', chunk => { data += chunk; });
          res.on('error', reject);
          res.on('end', () => {
            try { resolve({ status: res.statusCode!, body: JSON.parse(data) }); } catch (error) { reject(error); }
          });
        });
        req.on('error', reject);
        req.end(payload);
      });
    }
    const auth = async () => assert.equal((await send('/api/web-auth', { password })).status, 200);
    const ok = async (path: string, body?: unknown) => {
      const reply = await send(path, body);
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      return reply.body;
    };
    const waitFor = async (path: string, predicate: (body: Record<string, any>) => boolean) => {
      const end = Date.now() + 5000;
      while (Date.now() < end) {
        const data = await ok(path);
        if (predicate(data)) return data;
        await delay(20);
      }
      assert.fail(`Timed out waiting for ${path}`);
    };
    return { station, send, auth, ok, waitFor };
  }

  const app = await serve();
  assert.equal((await app.send(harnessPath)).status, 401);
  const piUpdate = { harness: 'pi', action: 'update' };
  assert.equal((await app.send(harnessPath, { harness: 'pi' })).status, 401);
  assert.equal((await app.send(harnessPath, piUpdate)).status, 401);
  await app.auth();
  assert.deepEqual((await app.ok(harnessPath)).harnesses, [{ id: 'pi', state: 'missing' }, { id: 'claude', state: 'missing' }]);
  assert.equal((await app.send(harnessPath, piUpdate, 'https://unrelated.test')).status, 403);
  for (const body of [{ harness: 'other' }, { harness: 'pi', version: 'latest' }, { harness: 'claude', command: 'npm' },
    { harness: 'pi', package: 'other' }, { id: 'pi', action: 'update' }, { harness: 'pi', action: 'initialize' },
    { ...piUpdate, package: 'https://unrelated.test/fixture.tgz' }, { ...piUpdate, version: '1.7.0' }]) {
    assert.equal((await app.send(harnessPath, body)).status, 400);
  }
  assert.equal((await app.ok(harnessPath, piUpdate)).harnesses[0].updateStatus, 'failed');
  assert.deepEqual(lookups, []);
  assert.equal(calls.length, 0);
  await assert.rejects(lstat(prefix), { code: 'ENOENT' });
  await app.ok(maintenance, { action: 'enter' });
  assert.equal((await app.send(harnessPath, { harness: 'pi' })).status, 409);
  assert.equal((await app.send(harnessPath, piUpdate)).status, 409);
  await app.ok(maintenance, { action: 'leave' });
  const replies = await Promise.all(['pi', 'claude', 'pi', 'claude'].map(harness => app.send(harnessPath, { harness })));
  assert.ok(replies.every(reply => reply.status === 202));
  for (const end = Date.now() + 5000; calls.length < 2 && Date.now() < end;) await delay(10);
  assert.deepEqual(calls.map(call => call.spec).sort(), [piSpec, claudeSpec].sort());
  assert.ok(calls.every(call => call.prefix === prefix));
  assert.notEqual(calls[0].scratch, calls[1].scratch);
  assert.equal((await app.send(maintenance, { action: 'enter' })).status, 409);
  assert.equal((await app.send('/api/agent/new', { type: 'ensure_session', harness: 'pi', cwd })).status, 503);
  gate.resolve();
  const initial = (await app.waitFor(harnessPath, body => body.harnesses.every((row: { state: string }) => row.state !== 'installing'))).harnesses;
  assert.deepEqual(initial, [{ id: 'pi', state: 'failed', error: installFailed },
    { id: 'claude', state: 'ready', version: firstClaude }]);
  assert.equal((await app.send(harnessPath, { harness: 'pi' })).status, 202);
  const final = [{ id: 'pi', state: 'ready', version: firstPi }, { id: 'claude', state: 'ready', version: firstClaude }];
  assert.deepEqual((await app.waitFor(harnessPath, body => body.harnesses[0].state === 'ready')).harnesses, final);
  assert.deepEqual((await app.ok(harnessPath, { harness: 'pi' })).harnesses, final);
  assert.equal(calls.length, 3);
  // Each install attempt asked npm first: Pi twice (the failed one and its retry), Claude once.
  assert.deepEqual([...lookups].sort(), [claudePackage, piPackage, piPackage].sort());
  const installLookups = lookups.length;
  for (const call of calls) await assert.rejects(lstat(call.scratch), { code: 'ENOENT' });
  // The commands are ordinary user-prefix links; nothing is kept in the state directory.
  assert.equal(await readlink(join(prefix, 'bin', 'pi')), `../lib/node_modules/${piPackage}/dist/bundle/cli.js`);
  assert.equal(await readlink(join(prefix, 'bin', 'claude')), `../lib/node_modules/${claudePackage}/claude`);
  await assert.rejects(lstat(join(state, 'harnesses')), { code: 'ENOENT' });
  assert.ok((await app.ok('/api/settings')).connections.some((row: { harness: string }) => row.harness === 'pi'));

  const startClaude = await app.ok(login, { action: 'start' });
  assert.deepEqual(await app.ok(account), { available: true, loggedIn: false, authMethod: 'none' });
  const loginPoll = `${login}?id=${startClaude.id}`;
  await app.waitFor(loginPoll, row => row.output.includes('https://claude.com/cai/oauth/authorize'));
  await app.ok(login, { action: 'input', id: startClaude.id, input: 'fixture-code#fixture-state' });
  await app.waitFor(loginPoll, row => row.state === 'done');

  const { sessionId } = await app.ok('/api/agent/new', { type: 'ensure_session', harness: 'claude', cwd });
  const permissions = `/api/sessions/${sessionId}/permissions`;
  const capability = await app.ok(permissions);
  assert.deepEqual(capability.available, ['confirm']);
  if (process.arch === 'x64') assert.match(capability.reason, /root 安装/);
  assert.equal((await app.send(permissions, { profile: 'workspace' })).status, 409);
  await app.ok(permissions, { profile: 'confirm' });
  await app.ok(`/api/agent/${sessionId}`, { type: 'prompt', message: 'fixture run' });
  await app.waitFor(permissions, row => row.active === 'confirm');
  const invocations = (await readFile(cliLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const native = invocations.find(row => row.args.includes('--session-id'));
  assert.ok(native);
  for (const mode of ['status', 'login']) assert.equal(invocations.find(row => row.args[1] === mode).bin, native.bin);
  assert.equal(native.bin, join(prefix, 'lib', 'node_modules', claudePackage, 'claude'));
  assert.ok((await readFile(nativeLog, 'utf8')).includes('"kind":"launch"'));

  const { sessionId: piSession } = await app.ok('/api/agent/new', { type: 'ensure_session', harness: 'pi', cwd });
  await app.ok(`/api/agent/${piSession}`, { type: 'resume' });
  piTag = latestPi;
  claudeNewest = latestClaude;
  const updating = await Promise.all([app.send(harnessPath, piUpdate), app.send(harnessPath, piUpdate),
    app.send(harnessPath, { harness: 'claude', action: 'update' })]);
  assert.ok(updating.every(reply => reply.status === 202));
  assert.deepEqual(updating[0].body.harnesses[0], { id: 'pi', state: 'installing', version: firstPi, updateStatus: 'updating' });
  assert.equal((await app.send(maintenance, { action: 'enter' })).status, 409);
  updateGate.resolve();
  const settle = (target: typeof app) => target.waitFor(harnessPath, body => body.harnesses.every((row: { state: string }) => row.state !== 'installing'));
  const newest = [{ id: 'pi', state: 'ready', version: latestPi }, { id: 'claude', state: 'ready', version: latestClaude }];
  assert.deepEqual((await settle(app)).harnesses, newest.map(row => ({ ...row, updateStatus: 'updated' })));
  assert.deepEqual(lookups.slice(installLookups).sort(), [piPackage, claudePackage].sort());
  assert.deepEqual(calls.slice(3).map(call => call.spec).sort(), [`${piPackage}@${latestPi}`, `${claudePackage}@${latestClaude}`].sort());

  assert.ok([200, 202].includes((await app.send(harnessPath, piUpdate)).status));
  assert.deepEqual((await settle(app)).harnesses[0], { ...newest[0], updateStatus: 'up-to-date' });
  piTag = '1.6.9';
  await app.send(harnessPath, piUpdate);
  assert.deepEqual((await settle(app)).harnesses[0], { ...newest[0], updateStatus: 'up-to-date' });
  assert.equal(calls.length, 5);

  registryError = true;
  await app.send(harnessPath, piUpdate);
  assert.deepEqual((await settle(app)).harnesses[0], { ...newest[0], updateStatus: 'failed',
    error: checkFailed('Pi', '1.4.0') });
  registryError = false;
  piTag = '1.8.0';
  // npm refuses: the previous installation stays in place and keeps answering.
  installError = true;
  await app.send(harnessPath, piUpdate);
  assert.deepEqual((await settle(app)).harnesses[0], { ...newest[0], updateStatus: 'failed', error: updateFailed });
  installError = false;
  // The installed command reports another version than requested: the update fails and the row says what answers.
  mismatchedPi = true;
  await app.send(harnessPath, piUpdate);
  assert.deepEqual((await settle(app)).harnesses[0], { id: 'pi', state: 'ready', version: '1.4.1', updateStatus: 'failed', error: updateFailed });
  mismatchedPi = false;
  await app.send(harnessPath, piUpdate);
  const repaired = [{ id: 'pi', state: 'ready', version: '1.8.0' }, newest[1]];
  assert.deepEqual((await settle(app)).harnesses[0], { ...repaired[0], updateStatus: 'updated' });

  await app.station.close();
  const restarted = await serve();
  await restarted.auth();
  assert.deepEqual((await restarted.ok(harnessPath)).harnesses, repaired);
  assert.deepEqual((await restarted.ok(harnessPath, { harness: 'claude' })).harnesses, repaired);
  await restarted.ok(`/api/agent/${piSession}`, { type: 'resume' });
  await restarted.ok(`/api/agent/${sessionId}`, { type: 'resume' });
  assert.deepEqual((await restarted.ok(permissions)).active, 'confirm');
  const resumed = (await readFile(cliLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(resumed.some(row => row.args.includes(piSession) && row.bin === join(prefix, 'lib', 'node_modules', piPackage, 'dist/bundle/cli.js')));
  assert.ok(resumed.some(row => row.args.includes('--resume') && row.args.includes(sessionId) && row.bin === native.bin));
  assert.deepEqual((await restarted.ok(`/api/sessions/${piSession}/permissions`)).available, []);
  assert.equal((await restarted.send(`/api/sessions/${piSession}/permissions`, { profile: 'read-only' })).status, 409);
  assert.equal((await restarted.send(permissions, { profile: 'workspace' })).status, 409);
  await restarted.station.close();

  // Pi's restricted profiles accept every 1.x from 1.4.0 on, so a session saved with one does not hold Pi back.
  const sessions = new SessionStore(state);
  sessions.update(sessions.sessions.get(piSession)!, { permissionProfile: 'read-only' });
  // Claude's restricted profiles need their one verified version: a session saved with one blocks the in-place update
  // before npm runs.
  sessions.update(sessions.sessions.get(sessionId)!, { permissionProfile: 'workspace' });
  const guarded = await serve();
  await guarded.auth();
  piTag = '1.9.0';
  claudeNewest = '2.1.340';
  await guarded.send(harnessPath, piUpdate);
  assert.deepEqual((await settle(guarded)).harnesses[0], { id: 'pi', state: 'ready', version: '1.9.0', updateStatus: 'updated' });
  await guarded.send(harnessPath, { harness: 'claude', action: 'update' });
  const blocked = (await settle(guarded)).harnesses[1];
  assert.equal(blocked.state, 'ready');
  assert.equal(blocked.version, latestClaude);
  assert.equal(blocked.updateStatus, 'failed');
  assert.match(blocked.error, /saved permission profile unavailable for resume/);
  assert.equal((await guarded.send(`/api/agent/${piSession}`, { type: 'resume' })).status, 502);
  assert.equal(calls.length, 9);
});

test('an override or an operator-installed command is reported from its version; overrides are never installed over', async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-harness-detect-'));
  const restore = restoreEnv(['PF_STATION_PI', 'PF_STATION_CLAUDE']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  const compat = join(root, 'old-pi');
  for (const dir of [workspace, join(home, '.local', 'bin'), join(home, '.local', 'share')]) await mkdir(dir, { recursive: true });
  await writeFile(compat, '#!/bin/sh\nprintf "1.4.3\\n"\n', { mode: 0o700 });
  // Claude's own installer puts a versioned binary under ~/.local/share and links ~/.local/bin/claude to it.
  const native = join(home, '.local', 'share', 'claude-2.1.330');
  await writeFile(native, '#!/bin/sh\nprintf "2.1.330 (Claude Code)\\n"\n', { mode: 0o700 });
  await symlink(native, join(home, '.local', 'bin', 'claude'));
  delete process.env.PF_STATION_CLAUDE;
  process.env.PF_STATION_PI = compat;
  const harnesses = createHarnesses({ workspace }, async () => assert.fail('a detected harness must not be installed'), noLookup, home);
  t.after(() => harnesses.close());
  assert.deepEqual((await harnesses.snapshot()).harnesses, [{ id: 'pi', state: 'ready', version: '1.4.3' },
    { id: 'claude', state: 'ready', version: '2.1.330' }]);
  await harnesses.initialize('pi', () => {});
  await harnesses.initialize('claude', () => {});
  assert.equal(harnesses.executable('pi'), compat);
  assert.equal(harnesses.executable('claude'), native);
  await harnesses.update('pi', () => {}, () => undefined);
  assert.deepEqual((await harnesses.snapshot()).harnesses[0], { id: 'pi', state: 'ready', version: '1.4.3', updateStatus: 'failed',
    error: 'This harness is set by PF_STATION_PI; manage it outside the workstation.' });
  // The official installer's Claude keeps working and is updated its own way, never replaced by npm.
  await harnesses.update('claude', () => {}, () => undefined);
  assert.deepEqual((await harnesses.snapshot()).harnesses[1], { id: 'claude', state: 'ready', version: '2.1.330', updateStatus: 'failed',
    error: foreignInstall('claude') });
  assert.equal(harnesses.busy, false);
  assert.equal(await readlink(join(home, '.local', 'bin', 'claude')), native);
  process.env.PF_STATION_PI = join(root, 'absent');
  assert.equal(harnesses.executable('pi'), undefined);
  assert.equal((await harnesses.snapshot()).harnesses[0].state, 'failed');
  // A prefix inside the workspace would let session file tools replace the harness.
  delete process.env.PF_STATION_PI;
  const nested = createHarnesses({ workspace: home }, async () => assert.fail('no install inside the workspace'), fetch, home);
  t.after(() => nested.close());
  assert.equal(nested.executable('claude'), undefined);
});

test('a command at ~/.local/bin the workstation did not install is neither installed nor updated over', async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-harness-foreign-'));
  const restore = restoreEnv(['PF_STATION_PI', 'PF_STATION_CLAUDE']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  delete process.env.PF_STATION_PI;
  delete process.env.PF_STATION_CLAUDE;
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  const bin = join(home, '.local', 'bin');
  for (const dir of [workspace, bin]) await mkdir(dir, { recursive: true });
  // An operator's own Pi script that no longer reports a supported version, and Claude Code's npm wrapper package
  // (not the native package the workstation links) whose target is gone.
  const pi = '#!/bin/sh\nprintf "broken\\n"\n';
  await writeFile(join(bin, 'pi'), pi, { mode: 0o700 });
  const wrapper = '../lib/node_modules/@anthropic-ai/claude-code/cli.js';
  await symlink(wrapper, join(bin, 'claude'));
  const harnesses = createHarnesses({ workspace }, async () => assert.fail('a foreign command must not be installed over'), noLookup, home);
  t.after(() => harnesses.close());
  const unavailable = 'Harness executable did not report a supported version.';
  assert.deepEqual((await harnesses.snapshot()).harnesses, [{ id: 'pi', state: 'failed', error: unavailable },
    { id: 'claude', state: 'failed', error: unavailable }]);
  for (const id of ['pi', 'claude'] as const) {
    await harnesses.initialize(id, () => {});
    await harnesses.update(id, () => {}, () => undefined);
  }
  assert.equal(harnesses.busy, false);
  assert.deepEqual((await harnesses.snapshot()).harnesses, ['pi', 'claude'].map(id => ({ id, state: 'failed', error: foreignInstall(id),
    updateStatus: 'failed' })));
  assert.equal(await readFile(join(bin, 'pi'), 'utf8'), pi);
  assert.equal(await readlink(join(bin, 'claude')), wrapper);
  await assert.rejects(lstat(join(home, '.local', 'lib')), { code: 'ENOENT' });
});

test('the first install takes the newest supported release from npm, never a pinned one; an older release is reported as too old', async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-harness-newest-'));
  const restore = restoreEnv(['PF_STATION_PI', 'PF_STATION_CLAUDE']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  delete process.env.PF_STATION_PI;
  delete process.env.PF_STATION_CLAUDE;
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  const prefix = join(home, '.local');
  const relative = `lib/node_modules/${piPackage}/dist/bundle/cli.js`;
  await mkdir(workspace, { recursive: true });
  // A workstation (npm) installation the way npm leaves it: the package's command and the ~/.local/bin link.
  async function place(version: string) {
    const bin = join(prefix, relative);
    await mkdir(dirname(bin), { recursive: true });
    await mkdir(join(prefix, 'bin'), { recursive: true });
    await rm(bin, { force: true });
    await writeFile(bin, `#!/bin/sh\nprintf "${version}\\n"\n`, { mode: 0o700 });
    await rm(join(prefix, 'bin', 'pi'), { force: true });
    await symlink(`../${relative}`, join(prefix, 'bin', 'pi'));
  }
  let npm: 'down' | 'only-old' | 'current' = 'down';
  const lookups: string[] = [];
  const request: typeof fetch = async url => {
    const name = decodeURIComponent(new URL(url as URL).pathname.slice(1));
    lookups.push(name);
    if (npm === 'down') return new Response('', { status: 503 });
    // Releases below the minimum are never candidates, not even as the latest tag.
    const versions = npm === 'only-old' ? { '1.3.9': {}, '1.0.0': {}, '2.0.0-rc.1': {} } : { '1.3.9': {}, '1.7.0': {}, '1.6.2': {} };
    return Response.json({ name, 'dist-tags': { latest: npm === 'only-old' ? '1.3.9' : '1.7.0' }, versions });
  };
  const specs: string[] = [];
  const harnesses = createHarnesses({ workspace }, async spec => {
    specs.push(spec);
    await place(spec.split('@').at(-1)!);
  }, request, home);
  t.after(() => harnesses.close());
  const initialize = async () => {
    const settled = new Promise<void>(resolve => harnesses.onSettled(resolve));
    await harnesses.initialize('pi', () => {});
    if (harnesses.busy) await settled;
    return (await harnesses.snapshot()).harnesses[0];
  };

  await place('1.3.9');
  assert.deepEqual((await harnesses.snapshot()).harnesses[0], { id: 'pi', state: 'failed', error: '已安装的 Pi 1.3.9 低于最低支持版本 1.4.0。' });
  const unanswered = checkFailed('Pi', '1.4.0');
  assert.deepEqual(await initialize(), { id: 'pi', state: 'failed', error: unanswered });
  npm = 'only-old';
  assert.deepEqual(await initialize(), { id: 'pi', state: 'failed', error: unanswered });
  assert.deepEqual(specs, []);
  npm = 'current';
  assert.deepEqual(await initialize(), { id: 'pi', state: 'ready', version: '1.7.0' });
  assert.deepEqual(specs, [`${piPackage}@1.7.0`]);
  assert.deepEqual(lookups, [piPackage, piPackage, piPackage]);
});
