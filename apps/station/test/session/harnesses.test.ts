// carries: packages/host/src/harnesses.ts apps/station/src/faces/settings.ts packages/session/src/adapters/*.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHarnesses } from '@polyforge/host/host';
import { createAntigravityAdapter, createClaudeAdapter, createPiAdapter } from '@polyforge/session/host';
import { readConfig } from '@polyforge/settings/host';
import { createStation } from '../../src/station.ts';
import { pathWithout } from '../../../../test/ts/path.mts';
import { presets } from './adapters.ts';

const origin = 'http://127.0.0.1:30143';
const password = 'synthetic fixture';
const harnessPath = '/api/harnesses';
const maintenance = '/api/workstation/maintenance';
const account = '/api/settings/accounts/claude';
const login = '/api/settings/accounts/claude/sign-in';
const piPackage = '@earendil-works/pi-coding-agent';
const codexPackage = '@openai/codex';
const claudePackage = `@anthropic-ai/claude-code-linux-${process.arch}`;
const firstPi = '1.5.0';
const firstClaude = '2.1.330';
const piSpec = `${piPackage}@${firstPi}`;
const claudeSpec = `${claudePackage}@${firstClaude}`;
const latestPi = '1.7.0';
const latestClaude = '2.1.332';
const checkFailed = (label: string, minimum: string, host = 'registry.npmmirror.com') =>
  `无法从 npm 源 ${host} 查询 ${label} 的最新受支持版本（不低于 ${minimum}），请检查主机网络或换一个 npm 源后重试。`;
const credentials = { CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'fixture-refresh-token', NPM_TOKEN: 'fixture-npm-token' };
const piFixture = new URL('../../../../packages/session/src/adapters/fixtures/pi.mjs', import.meta.url).href;
const claudeFixture = new URL('../../../../packages/session/src/adapters/fixtures/claude.mjs', import.meta.url).href;
const accountFixture = new URL('../fixtures/claude-account.mjs', import.meta.url).href;

const tarballBytes = (version: string) => Buffer.from(`fixture tarball ${version}`);
const integrityOf = (bytes: Buffer) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

function fakeRegistry(answer: (name: string, origin: string) => { latest: string; versions: string[]; engines?: string } | number,
  seen: string[] = [], tamper = (bytes: Buffer, _origin: string) => bytes): typeof fetch {
  return async url => {
    const target = new URL(String(url));
    if (target.pathname.includes('/-/')) {
      return new Response(tamper(tarballBytes(decodeURIComponent(target.pathname.split('/-/')[1])), target.origin));
    }
    const name = decodeURIComponent(target.pathname.split('/').at(-1)!);
    seen.push(`${target.host} ${name}`);
    const answered = answer(name, target.origin);
    if (typeof answered === 'number') return new Response('', { status: answered });
    return Response.json({ name, 'dist-tags': { latest: answered.latest }, versions: Object.fromEntries(answered.versions.map(version =>
      [version, { dist: { tarball: `${target.origin}${target.pathname}/-/${version}`, integrity: integrityOf(tarballBytes(version)) },
        ...(answered.engines ? { engines: { node: answered.engines } } : {}) }])) });
  };
}

const ownerBin = await mkdtemp(join(tmpdir(), 'station-harness-node-'));
await symlink(process.execPath, join(ownerBin, 'node'));
await writeFile(join(ownerBin, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
process.env.PATH = pathWithout('agy', `${ownerBin}:${process.env.PATH ?? ''}`);
process.once('exit', () => rmSync(ownerBin, { recursive: true, force: true }));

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
  skip: process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch), timeout: 30_000,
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
  const ambient = Object.keys(process.env).filter(key => /^(ANTHROPIC_|CLAUDE_CODE_)|^PF_STATION_(PI|CLAUDE|CODEX)$|^PI_OFFLINE$/.test(key));
  const restore = restoreEnv([...Object.keys(env), ...ambient]);
  const print = console.error.bind(console);
  const logged = t.mock.method(console, 'error', (...values: unknown[]) => {
    if (!String(values[0]).startsWith('[harnesses] ')) print(...values);
  });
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
    if (target.pathname.includes('/-/')) {
      assert.equal(target.origin, 'https://registry.npmmirror.com');
      return new Response(tarballBytes(decodeURIComponent(target.pathname.split('/-/')[1])));
    }
    assert.ok(['https://registry.npmmirror.com', 'https://registry.npmjs.org'].includes(target.origin), target.href);
    assert.equal(options?.redirect, 'error');
    assert.deepEqual(options?.headers, { accept: 'application/vnd.npm.install-v1+json' });
    const name = decodeURIComponent(target.pathname.slice(1));
    if (target.origin === 'https://registry.npmmirror.com') lookups.push(name);
    if (registryError) return new Response('', { status: 503 });
    assert.ok(name === piPackage || name === claudePackage);
    const release = (version: string) => ({ dist: { tarball: `https://registry.npmmirror.com/${name}/-/${version}`,
      integrity: integrityOf(tarballBytes(version)) } });
    if (name === piPackage) {
      return Response.json({ name, 'dist-tags': { latest: piTag }, versions: { [piTag]: release(piTag), '1.20.0': {} } });
    }
    return Response.json({ name, 'dist-tags': { latest: '3.0.0-rc.1' }, versions: {
      [claudeNewest]: release(claudeNewest), '2.1.1000-beta.2': {}, '2.1.99': {}, '3.0.0': {}, 'https://unrelated.test/fixture.tgz': {},
    } });
  };
  const calls: { spec: string; prefix: string; scratch: string }[] = [];
  async function install({ spec, registry: from }: { spec: string; registry: string }, target: string,
    scratch: string, signal: AbortSignal) {
    calls.push({ spec, prefix: target, scratch });
    assert.equal(from, 'https://registry.npmmirror.com/');
    const initializing = spec === piSpec || spec === claudeSpec;
    // An aborted signal never fires 'abort' again: waiting on it would hang close() and the after hook.
    signal.throwIfAborted();
    await Promise.race([(initializing ? gate : updateGate).promise, once(signal, 'abort')]);
    signal.throwIfAborted();
    const pi = spec.startsWith(`${piPackage}@`);
    assert.ok(pi ? spec === piSpec || spec === `${piPackage}@${piTag}` : spec === claudeSpec || spec === `${claudePackage}@${claudeNewest}`);
    if (!initializing && installError) throw new Error('fixture installer error');
    if (spec === piSpec && firstPiFails) {
      firstPiFails = false;
      throw Object.assign(new Error(`Command failed: npm install --global --prefix ${target} ${spec}`), { code: 1, stdout: '',
        stderr: `npm error code ETIMEDOUT\nnpm error network request to https://registry.npmjs.org/x failed, reason: connect ETIMEDOUT\n` +
          `npm error //registry.npmjs.org/:_authToken=npm_fixtureFixtureFixture0123456789\n` +
          `npm error A complete log of this run can be found in: ${scratch}/cache/_logs/debug-0.log\n` });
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
  await import(${pi ? JSON.stringify(piFixture) : `args.includes('auth') ? ${JSON.stringify(accountFixture)} : ${JSON.stringify(claudeFixture)}`});
}
`, { mode: 0o700 });
  }

  async function serve() {
    const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_STATE: state, PF_STATION_WORKSPACE: cwd });
    const harnesses = createHarnesses(config, install, registry, home);
    const station = createStation({ config, adapters: {
      pi: createPiAdapter(() => harnesses.executable('pi')),
      claude: createClaudeAdapter(() => harnesses.executable('claude'), state),
    }, harnesses });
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
      const end = Date.now() + 20_000;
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
  const agyMissing = { id: 'antigravity', command: 'agy', state: 'missing' };
  const codexMissing = { id: 'codex', state: 'missing' };
  assert.deepEqual((await app.ok(harnessPath)).harnesses, [{ id: 'pi', state: 'missing' }, { id: 'claude', state: 'missing' }, agyMissing, codexMissing]);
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
  for (const end = Date.now() + 20_000; calls.length < 2 && Date.now() < end;) await delay(10);
  assert.deepEqual(calls.map(call => call.spec).sort(), [piSpec, claudeSpec].sort());
  assert.ok(calls.every(call => call.prefix === prefix));
  assert.notEqual(calls[0].scratch, calls[1].scratch);
  assert.equal((await app.send(maintenance, { action: 'enter' })).status, 409);
  assert.equal((await app.send('/api/agent/new', { type: 'ensure_session', harness: 'pi', cwd })).status, 503);
  gate.resolve();
  const initial = (await app.waitFor(harnessPath, body => body.harnesses.every((row: { state: string }) => row.state !== 'installing'))).harnesses;
  assert.deepEqual(initial, [{ id: 'pi', state: 'failed',
    error: 'npm install 失败（退出码 1）：code ETIMEDOUT；network request to https://registry.npmjs.org/x failed, reason: connect ETIMEDOUT。',
    detail: [`步骤：npm install ${piSpec}`, `错误：Command failed: npm install --global --prefix ~/.local ${piSpec}`, '--- npm 输出末尾 ---',
      'npm error code ETIMEDOUT', 'npm error network request to https://registry.npmjs.org/x failed, reason: connect ETIMEDOUT',
      'npm error //registry.npmjs.org/:_authToken=***', 'npm error A complete log of this run can be found in: <临时目录>/cache/_logs/debug-0.log'].join('\n') },
  { id: 'claude', state: 'ready', version: firstClaude }, agyMissing, codexMissing]);
  assert.ok(!JSON.stringify(initial).includes('npm_fixture') && !JSON.stringify(initial).includes(home));
  assert.ok(logged.mock.calls.some(call => String(call.arguments[0]).startsWith('[harnesses] Pi 安装失败：npm install 失败（退出码 1）')));
  assert.equal((await app.send(harnessPath, { harness: 'pi' })).status, 202);
  const final = [{ id: 'pi', state: 'ready', version: firstPi }, { id: 'claude', state: 'ready', version: firstClaude }, agyMissing, codexMissing];
  assert.deepEqual((await app.waitFor(harnessPath, body => body.harnesses[0].state === 'ready')).harnesses, final);
  assert.deepEqual((await app.ok(harnessPath, { harness: 'pi' })).harnesses, final);
  assert.equal(calls.length, 3);
  assert.deepEqual([...lookups].sort(), [claudePackage, piPackage, piPackage].sort());
  const installLookups = lookups.length;
  for (const call of calls) await assert.rejects(lstat(call.scratch), { code: 'ENOENT' });
  assert.equal(await readlink(join(prefix, 'bin', 'pi')), `../lib/node_modules/${piPackage}/dist/bundle/cli.js`);
  assert.equal(await readlink(join(prefix, 'bin', 'claude')), `../lib/node_modules/${claudePackage}/claude`);
  await assert.rejects(lstat(join(state, 'harnesses')), { code: 'ENOENT' });
  assert.ok((await app.ok('/api/settings')).harnessCatalogs.pi.length > 0);

  const startClaude = await app.ok(login, { action: 'start' });
  assert.deepEqual(await app.ok(account), { accounts: [{ id: 'default', name: '默认账号', state: 'signed-out', detail: 'none', can: ['rename'] }],
    gateway: { id: 'gateway', name: 'fixture', inUse: true, can: [] } });
  const loginPoll = `${login}?id=${startClaude.id}`;
  await app.waitFor(loginPoll, row => row.link?.startsWith('https://claude.com/cai/oauth/authorize?'));
  await app.ok(login, { action: 'input', id: startClaude.id, input: 'fixture-code#fixture-state' });
  await app.waitFor(loginPoll, row => row.state === 'done');

  const { sessionId } = await app.ok('/api/agent/new', { type: 'ensure_session', harness: 'claude', cwd });
  const permissions = `/api/sessions/${sessionId}/permissions`;
  const capability = await app.ok(permissions);
  const startable = (snapshot: Record<string, any>) => (snapshot.presets as { id: string; available: boolean }[]).filter(row => row.available).map(row => row.id);
  assert.deepEqual(startable(capability), ['allow-all', 'ask', 'guard', 'look']);
  await app.ok(permissions, { access: presets.ask });
  await app.ok(`/api/agent/${sessionId}`, { type: 'prompt', message: 'fixture run' });
  await app.waitFor(permissions, row => row.active?.id === 'ask');
  const invocations = (await readFile(cliLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const native = invocations.find(row => row.args.includes('--session-id'));
  assert.ok(native);
  for (const mode of ['status', 'login']) assert.equal(invocations.find(row => row.args.at(-1) === mode).bin, native.bin);
  assert.equal(native.bin, join(prefix, 'lib', 'node_modules', claudePackage, 'claude'));
  assert.ok((await readFile(nativeLog, 'utf8')).includes('"kind":"launch"'));

  const { sessionId: piSession } = await app.ok('/api/agent/new', { type: 'ensure_session', harness: 'pi', cwd });
  await app.ok(`/api/agent/${piSession}`, { type: 'resume' });
  piTag = latestPi;
  claudeNewest = latestClaude;
  const updating = await Promise.all([app.send(harnessPath, piUpdate), app.send(harnessPath, piUpdate),
    app.send(harnessPath, { harness: 'claude', action: 'update' })]);
  assert.ok(updating.every(reply => reply.status === 202));
  const { startedAt, ...inProgress } = updating[0].body.harnesses[0];
  assert.deepEqual(inProgress, { id: 'pi', state: 'installing', version: firstPi, updateStatus: 'updating' });
  assert.ok(Number.isSafeInteger(startedAt) && Math.abs(Date.now() - startedAt) < 60_000, String(startedAt));
  assert.equal((await app.send(maintenance, { action: 'enter' })).status, 409);
  updateGate.resolve();
  const settle = (target: typeof app) => target.waitFor(harnessPath, body => body.harnesses.every((row: { state: string }) => row.state !== 'installing'));
  const newest = [{ id: 'pi', state: 'ready', version: latestPi }, { id: 'claude', state: 'ready', version: latestClaude }, agyMissing, codexMissing];
  assert.deepEqual((await settle(app)).harnesses, newest.map(row => row.state === 'missing' ? row : { ...row, updateStatus: 'updated' }));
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
  installError = true;
  await app.send(harnessPath, piUpdate);
  assert.deepEqual((await settle(app)).harnesses[0], { ...newest[0], updateStatus: 'failed', error: 'npm install 失败：fixture installer error',
    detail: `步骤：npm install ${piPackage}@1.8.0\n错误：fixture installer error` });
  installError = false;
  mismatchedPi = true;
  await app.send(harnessPath, piUpdate);
  assert.deepEqual((await settle(app)).harnesses[0], { id: 'pi', state: 'ready', version: '1.4.1', updateStatus: 'failed',
    error: '装好的 Pi 运行「pi --offline --version」报告的是「1.4.1」，不是 1.8.0。',
    detail: '步骤：版本检查\n命令：~/.local/bin/pi --offline --version\n输出：1.4.1' });
  assert.ok(logged.mock.calls.some(call => String(call.arguments[0]).startsWith('[harnesses] Pi 更新失败：装好的 Pi 运行')));
  mismatchedPi = false;
  await app.send(harnessPath, piUpdate);
  const repaired = [{ id: 'pi', state: 'ready', version: '1.8.0' }, newest[1], agyMissing, codexMissing];
  assert.deepEqual((await settle(app)).harnesses[0], { ...repaired[0], updateStatus: 'updated' });

  await app.station.close();
  const restarted = await serve();
  await restarted.auth();
  assert.deepEqual((await restarted.ok(harnessPath)).harnesses, repaired);
  assert.deepEqual((await restarted.ok(harnessPath, { harness: 'claude' })).harnesses, repaired);
  await restarted.ok(`/api/agent/${piSession}`, { type: 'resume' });
  await restarted.ok(`/api/agent/${sessionId}`, { type: 'resume' });
  assert.equal((await restarted.ok(permissions)).active.id, 'ask');
  const resumed = (await readFile(cliLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(resumed.some(row => row.args.includes(piSession) && row.bin === join(prefix, 'lib', 'node_modules', piPackage, 'dist/bundle/cli.js')));
  assert.ok(resumed.some(row => row.args.includes('--resume') && row.args.includes(sessionId) && row.bin === native.bin));
  assert.deepEqual(startable(await restarted.ok(`/api/sessions/${piSession}/permissions`)), ['allow-all', 'ask', 'guard', 'look']);
  await restarted.station.close();

  const updated = await serve();
  await updated.auth();
  piTag = '1.9.0';
  await updated.send(harnessPath, piUpdate);
  assert.deepEqual((await settle(updated)).harnesses[0], { id: 'pi', state: 'ready', version: '1.9.0', updateStatus: 'updated' });
  assert.equal(calls.length, 9);
});
test('Pi runs on the owner\'s Node: none on PATH or one below its engines is refused; one the owner puts on PATH installs Pi, which runs on it', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-harness-owner-node-'));
  const restore = restoreEnv(['PF_STATION_PI', 'PF_STATION_CLAUDE']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  delete process.env.PF_STATION_PI;
  delete process.env.PF_STATION_CLAUDE;
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  const old = join(root, 'node18');
  await mkdir(workspace, { recursive: true });
  await mkdir(old, { recursive: true });
  await writeFile(join(old, 'node'), '#!/bin/sh\necho v18.19.1\n', { mode: 0o755 });
  await writeFile(join(old, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const { ownerNode } = await import('../fixtures/owner-node.ts');
  const request = fakeRegistry(() => ({ latest: '1.8.0', versions: ['1.8.0'], engines: '>=22.19.0' }));
  const env: NodeJS.ProcessEnv = { PATH: join(root, 'empty') };
  const harnesses = createHarnesses({ workspace }, undefined, request, home, { env });
  t.after(() => harnesses.close());
  const initialize = async () => {
    const settled = new Promise<void>(resolve => harnesses.onSettled(resolve));
    await harnesses.initialize('pi', () => {});
    if (harnesses.busy) await settled;
    return (await harnesses.snapshot()).harnesses[0];
  };

  assert.deepEqual(await initialize(), { id: 'pi', state: 'failed', error: 'PATH 上没有 Node.js（node）。请装好后把 node 放到 PATH 上，例如把 node 和 npm 链接到 ~/.local/bin。' });
  env.PATH = old;
  assert.deepEqual(await initialize(), { id: 'pi', state: 'failed',
    error: `PATH 上的 Node.js 是 18.19.1（${join(old, 'node')}），Pi 要 Node.js >=22.19.0。请换一个满足要求的版本。` });
  assert.equal((await harnesses.snapshot()).node.version, '18.19.1');

  await ownerNode(join(home, '.local'), 'v24.99.0');
  env.PATH = `${join(home, '.local/bin')}:${old}`;
  assert.deepEqual(await initialize(), { id: 'pi', state: 'ready', version: '1.8.0' });
  const npm = JSON.parse(await readFile(join(home, '.local/npm-args.json'), 'utf8')) as { args: string[]; env: string[] };
  assert.equal(npm.args[npm.args.indexOf('--prefix') + 1], join(home, '.local'));
  assert.ok(npm.args.some(arg => arg.startsWith('--userconfig=')) && npm.args.some(arg => arg.startsWith('--globalconfig=')), npm.args.join(' '));
  assert.deepEqual(npm.env.filter(name => /^(npm_config_prefix|NPM_CONFIG_PREFIX|PREFIX)$/i.test(name)), []);
  await assert.rejects(lstat(join(home, '.npmrc')), { code: 'ENOENT' });
  const node = await harnesses.nodeView();
  assert.deepEqual({ node: node.node, version: node.version, requirements: node.requirements },
    { node: join(home, '.local/bin/node'), version: '24.99.0', requirements: [{ harness: 'pi', range: '>=22.19.0', ok: true }] });
});

test('Codex installs from a 10 MB npm listing, updates, keeps the working version when an update fails, and stays below 1.0', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-harness-codex-'));
  const restore = restoreEnv(['PF_STATION_CODEX']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  delete process.env.PF_STATION_CODEX;
  t.mock.method(console, 'error', () => {});
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  await mkdir(workspace, { recursive: true });
  let latest = '0.180.0';
  let broken = false;
  const specs: string[] = [];
  const request: typeof fetch = async url => {
    assert.equal(decodeURIComponent(new URL(url as URL).pathname.slice(1)), codexPackage);
    const release = { engines: { node: '>=16' }, readme: 'x'.repeat(1024 * 1024) };
    return Response.json({ name: codexPackage, 'dist-tags': { latest }, versions: { '0.179.0': {}, '0.180.0': release, '0.181.0': release,
      '0.181.0-linux-x64': release, '0.182.0-alpha.1': release, '1.0.0': release, padding: 'x'.repeat(5 * 1024 * 1024) } });
  };
  const bin = join(home, '.local/lib/node_modules/@openai/codex/bin/codex.js');
  const command = async (version: string) => {
    await mkdir(dirname(bin), { recursive: true });
    await writeFile(bin, `#!/bin/sh\necho 'WARNING: proceeding' >&2\necho 'codex-cli ${version}'\n`, { mode: 0o755 });
  };
  const harnesses = createHarnesses({ workspace }, async ({ spec }) => {
    specs.push(spec);
    if (broken) throw new Error('fixture installer error');
    await command(spec.split('@').at(-1)!);
  }, request, home);
  t.after(() => harnesses.close());
  const row = async () => (await harnesses.snapshot()).harnesses.find(({ id }) => id === 'codex');
  const act = async (action: 'initialize' | 'update') => {
    const settled = new Promise<void>(resolve => harnesses.onSettled(resolve));
    await harnesses[action]('codex', () => {});
    if (harnesses.busy) await settled;
    return row();
  };

  assert.deepEqual(await row(), { id: 'codex', state: 'missing' });
  assert.deepEqual(await act('initialize'), { id: 'codex', state: 'ready', version: '0.180.0' });
  assert.equal(await readlink(join(home, '.local/bin/codex')), '../lib/node_modules/@openai/codex/bin/codex.js');
  assert.equal(harnesses.executable('codex'), bin);
  latest = '0.181.0';
  broken = true;
  assert.deepEqual(await act('update'), { id: 'codex', state: 'ready', version: '0.180.0', updateStatus: 'failed',
    error: 'npm install 失败：fixture installer error', detail: `步骤：npm install ${codexPackage}@0.181.0\n错误：fixture installer error` });
  broken = false;
  assert.deepEqual(await act('update'), { id: 'codex', state: 'ready', version: '0.181.0', updateStatus: 'updated' });
  latest = '1.0.0';
  assert.deepEqual(await act('update'), { id: 'codex', state: 'ready', version: '0.181.0', updateStatus: 'up-to-date' });
  assert.deepEqual(specs, ['0.180.0', '0.181.0', '0.181.0'].map(version => `${codexPackage}@${version}`));

  const cell = { piBin: '', claudeBin: '', harnessRoot: root, profile: 'default' };
  assert.deepEqual((await harnesses.statuses(cell)).codex, { bin: 'codex', found: true, path: bin, version: '0.181.0', min_version: '0.180.0', verified: true });
  await command('0.179.0');
  assert.deepEqual(await (async () => { const { updateStatus: _, ...rest } = (await row())!; return rest; })(),
    { id: 'codex', state: 'failed', error: '已安装的 Codex 0.179.0 低于最低支持版本 0.180.0。' });
  assert.equal(await harnesses.ready('codex'), false);
});

test('Antigravity override, PATH minimum and adapter availability share one effective source', async t => {
  const root = await mkdtemp(join(tmpdir(), 'harness-agy-effective-'));
  const restore = restoreEnv(['PF_STATION_AGY']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  delete process.env.PF_STATION_AGY;
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  const pathBin = join(root, 'path-bin');
  const cell = { piBin: '/nonexistent/pi', claudeBin: '/nonexistent/claude', harnessRoot: join(root, 'harness-root'), profile: '' };
  await Promise.all([mkdir(workspace), mkdir(home), mkdir(pathBin)]);
  await writeFile(join(pathBin, 'agy'), '#!/bin/sh\nprintf "1.6.0\\n"\n', { mode: 0o755 });
  const old = createHarnesses({ workspace }, undefined, undefined, home, { env: { PATH: pathBin } });
  t.after(() => old.close());
  assert.deepEqual(await old.antigravity.status(), { id: 'antigravity', command: 'agy', state: 'failed',
    source: 'external', error: '已安装的 Antigravity 1.6.0 低于最低支持版本 1.6.1。' });
  assert.equal(await old.ready('antigravity'), false);
  const oldAdapter = createAntigravityAdapter(() => old.executable('antigravity'), root, () => old.ready('antigravity'));
  assert.equal(await oldAdapter.available(), false);
  const oldFacts = (await old.statuses(cell)).antigravity;
  assert.deepEqual([oldFacts.found, oldFacts.version, oldFacts.version_error, oldFacts.verified, oldFacts.min_version],
    [true, '1.6.0', '已安装的 Antigravity 1.6.0 低于最低支持版本 1.6.1。', undefined, '1.6.1']);
  await assert.rejects(oldAdapter.start({ id: 'old', cwd: workspace, stateDir: join(root, 'old-state'), access: undefined,
    onEvent() {}, onExit() {} }), /not available/);

  const override = join(root, 'override-agy');
  await writeFile(override, '#!/bin/sh\nprintf "1.6.1\\n"\n', { mode: 0o755 });
  process.env.PF_STATION_AGY = override;
  const overridden = createHarnesses({ workspace }, undefined, undefined, home, { env: { PATH: pathBin },
    agyInstaller: { owns: () => false, install: async () => { throw new Error('override must not install'); } } });
  t.after(() => overridden.close());
  assert.match(overridden.executable('antigravity') ?? '', /override-agy$/);
  assert.deepEqual(await overridden.antigravity.status(), { id: 'antigravity', command: 'agy', state: 'ready',
    version: '1.6.1', source: 'external' });
  assert.equal(await overridden.ready('antigravity'), true);
  const adapter = createAntigravityAdapter(() => overridden.executable('antigravity'), root, () => overridden.ready('antigravity'));
  assert.equal(await adapter.available(), true);
  const overrideFacts = (await overridden.statuses(cell)).antigravity;
  assert.deepEqual([overrideFacts.version, overrideFacts.verified, overrideFacts.version_error], ['1.6.1', true, undefined]);
  await overridden.update('antigravity', () => {});
  const updated = await overridden.antigravity.status();
  assert.equal(updated.updateStatus, 'failed');
  assert.match(updated.error ?? '', /PF_STATION_AGY/);
  const lowOverride = join(root, 'override-1.6.0');
  await writeFile(lowOverride, '#!/bin/sh\nprintf "agy 1.6.0\\n"\n', { mode: 0o755 });
  process.env.PF_STATION_AGY = lowOverride;
  const oldOverride = createHarnesses({ workspace }, undefined, undefined, home, { env: { PATH: pathBin } });
  t.after(() => oldOverride.close());
  assert.deepEqual(await oldOverride.antigravity.status(), { id: 'antigravity', command: 'agy', state: 'failed',
    source: 'external', error: '已安装的 Antigravity 1.6.0 低于最低支持版本 1.6.1。' });
  assert.equal(await oldOverride.ready('antigravity'), false);
  const oldOverrideAdapter = createAntigravityAdapter(() => oldOverride.executable('antigravity'), root, () => oldOverride.ready('antigravity'));
  assert.equal(await oldOverrideAdapter.available(), false);
  const lowFacts = (await oldOverride.statuses(cell)).antigravity;
  assert.deepEqual([lowFacts.found, lowFacts.version, lowFacts.version_error, lowFacts.verified],
    [true, '1.6.0', '已安装的 Antigravity 1.6.0 低于最低支持版本 1.6.1。', undefined]);
  const broken = join(root, 'broken-agy');
  await writeFile(broken, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
  process.env.PF_STATION_AGY = broken;
  const unreadable = createHarnesses({ workspace }, undefined, undefined, home, { env: { PATH: pathBin } });
  t.after(() => unreadable.close());
  assert.equal((await unreadable.antigravity.status()).state, 'failed');
  assert.equal(await unreadable.ready('antigravity'), false);
  const badFacts = (await unreadable.statuses(cell)).antigravity;
  assert.deepEqual([badFacts.found, badFacts.version, badFacts.version_error],
    [true, undefined, 'Antigravity 的命令没有报告受支持的版本。']);
});
