// carries: apps/workstation/service/harnesses.ts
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
import { createClaudeAdapter } from '../adapters/claude.ts';
import { createPiAdapter } from '../adapters/pi.ts';
import { readConfig } from '../config.ts';
import { createHarnesses } from '../harnesses.ts';
import { createStation } from '../station.ts';
import { SessionStore } from '../store.ts';
import { presets } from '@polyforge/harness/access';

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
const checkFailed = (label: string, minimum: string, host = 'registry.npmmirror.com') =>
  `无法从 npm 源 ${host} 查询 ${label} 的最新受支持版本（不低于 ${minimum}），请检查主机网络或换一个 npm 源后重试。`;
const credentials = { CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'fixture-refresh-token', NPM_TOKEN: 'fixture-npm-token' };
const piFixture = new URL('../adapters/fixtures/pi.mjs', import.meta.url).href;
const claudeFixture = new URL('../adapters/fixtures/claude.mjs', import.meta.url).href;
const accountFixture = new URL('./fixtures/claude-account.mjs', import.meta.url).href;

const foreignInstall = (id: string) => `~/.local/bin/${id} 不是主机安装的，请按原方式更新，或移走后由主机安装。`;
/** A fixture tarball's bytes, and their SRI as a registry's dist.integrity names them. */
const tarballBytes = (version: string) => Buffer.from(`fixture tarball ${version}`);
const integrityOf = (bytes: Buffer) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

/**
 * A registry stand-in for `fetch`: `answer(name, origin)` gives the latest tag and the versions a registry lists, or an
 * HTTP status to answer with; each listed version carries a dist as a real one does, its tarball served from the same
 * origin (through `tamper`). `seen` collects `<host> <package>` for each metadata lookup.
 */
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
const noLookup: typeof fetch = async () => assert.fail('a harness the workstation does not manage is never looked up on npm');

// The harnesses run on the owner's Node, the node and npm PATH finds (node-install.ts): this file's own Node and an npm
// stand-in come first on PATH for every case (the installs themselves are fakes).
const ownerBin = await mkdtemp(join(tmpdir(), 'station-harness-node-'));
await symlink(process.execPath, join(ownerBin, 'node'));
await writeFile(join(ownerBin, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
process.env.PATH = `${ownerBin}:${process.env.PATH ?? ''}`;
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

// 30 s: 6–8 s as a rule, but it starts real processes and servers throughout, and on a host at load 30 it ran into 15 s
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
  // The restricted Claude probe refuses ambient Claude credentials before it checks the executable, so a
  // developer shell that runs through a gateway would change the refusal reason asserted below. A harness
  // override would bypass the managed installation.
  const ambient = Object.keys(process.env).filter(key => /^(ANTHROPIC_|CLAUDE_CODE_)|^PF_STATION_(PI|CLAUDE)$/.test(key));
  const restore = restoreEnv([...Object.keys(env), ...ambient]);
  // A failed install or update is written to the host's log (console.error); other errors still print.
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
  // The chosen registry's lookups (npmmirror by default); the official registry is asked only for the integrity.
  const lookups: string[] = [];
  const registry: typeof fetch = async (url, options) => {
    const target = new URL(url as URL);
    if (target.pathname.includes('/-/')) {
      // The harness's own tarball, from the chosen registry: its bytes are what the integrity names.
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
      // A stable latest tag takes precedence over untagged stable releases.
      return Response.json({ name, 'dist-tags': { latest: piTag }, versions: { [piTag]: release(piTag), '1.20.0': {} } });
    }
    return Response.json({ name, 'dist-tags': { latest: '3.0.0-rc.1' }, versions: {
      [claudeNewest]: release(claudeNewest), '2.1.1000-beta.2': {}, '2.1.99': {}, '3.0.0': {}, 'https://unrelated.test/fixture.tgz': {},
    } });
  };
  const calls: { spec: string; prefix: string; scratch: string }[] = [];
  // Stands in for `npm install --global --prefix <prefix> <tarball>`: the package lands in <prefix>/lib/node_modules and
  // npm links the command a package declares (Pi declares `pi`; Claude's native package declares none).
  async function install({ spec, tarball, registry: from }: { spec: string; tarball: string; registry: string }, target: string,
    scratch: string, signal: AbortSignal) {
    calls.push({ spec, prefix: target, scratch });
    // npm gets the tarball the service checked, in its scratch directory, and the chosen registry for the dependencies.
    assert.equal(from, 'https://registry.npmmirror.com/');
    assert.equal(tarball, join(scratch, 'package.tgz'));
    assert.deepEqual(await readFile(tarball), tarballBytes(spec.split('@').at(-1)!));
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
      // As execFile rejects for npm's exit 1: its stderr carries npm's own words, a credential and the HOME path.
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
  // The failed step and npm's own first words, one line; the detail is the step, the error and npm's output, redacted.
  assert.deepEqual(initial, [{ id: 'pi', state: 'failed',
    error: 'npm install 失败（退出码 1）：code ETIMEDOUT；network request to https://registry.npmjs.org/x failed, reason: connect ETIMEDOUT。',
    detail: [`步骤：npm install ${piSpec}`, `错误：Command failed: npm install --global --prefix ~/.local ${piSpec}`, '--- npm 输出末尾 ---',
      'npm error code ETIMEDOUT', 'npm error network request to https://registry.npmjs.org/x failed, reason: connect ETIMEDOUT',
      'npm error //registry.npmjs.org/:_authToken=***', 'npm error A complete log of this run can be found in: <临时目录>/cache/_logs/debug-0.log'].join('\n') },
  { id: 'claude', state: 'ready', version: firstClaude }]);
  assert.ok(!JSON.stringify(initial).includes('npm_fixture') && !JSON.stringify(initial).includes(home));
  // The host's log says it too.
  assert.ok(logged.mock.calls.some(call => String(call.arguments[0]).startsWith('[harnesses] Pi 安装失败：npm install 失败（退出码 1）')));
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
  assert.ok((await app.ok('/api/settings')).harnessCatalogs.pi.length > 0);

  const startClaude = await app.ok(login, { action: 'start' });
  assert.deepEqual(await app.ok(account), { available: true, loggedIn: false, authMethod: 'none' });
  const loginPoll = `${login}?id=${startClaude.id}`;
  await app.waitFor(loginPoll, row => row.output.includes('https://claude.com/cai/oauth/authorize'));
  await app.ok(login, { action: 'input', id: startClaude.id, input: 'fixture-code#fixture-state' });
  await app.waitFor(loginPoll, row => row.state === 'done');

  const { sessionId } = await app.ok('/api/agent/new', { type: 'ensure_session', harness: 'claude', cwd });
  const permissions = `/api/sessions/${sessionId}/permissions`;
  const capability = await app.ok(permissions);
  const startable = (snapshot: Record<string, any>) => (snapshot.presets as { id: string; available: boolean }[]).filter(row => row.available).map(row => row.id);
  assert.deepEqual(startable(capability), ['allow-all', 'ask', 'guard']);
  if (process.arch === 'x64') assert.match(capability.presets[3].reason, /root 安装/);
  assert.equal((await app.send(permissions, { access: presets.workspace })).status, 409);
  await app.ok(permissions, { access: presets.ask });
  await app.ok(`/api/agent/${sessionId}`, { type: 'prompt', message: 'fixture run' });
  await app.waitFor(permissions, row => row.active?.id === 'ask');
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
  // An update in progress says since when (the page shows the time it has taken).
  const { startedAt, ...inProgress } = updating[0].body.harnesses[0];
  assert.deepEqual(inProgress, { id: 'pi', state: 'installing', version: firstPi, updateStatus: 'updating' });
  assert.ok(Number.isSafeInteger(startedAt) && Math.abs(Date.now() - startedAt) < 60_000, String(startedAt));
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
  assert.deepEqual((await settle(app)).harnesses[0], { ...newest[0], updateStatus: 'failed', error: 'npm install 失败：fixture installer error',
    detail: `步骤：npm install ${piPackage}@1.8.0\n错误：fixture installer error` });
  installError = false;
  // The installed command reports another version than requested: the update fails and the row says what answers.
  mismatchedPi = true;
  await app.send(harnessPath, piUpdate);
  assert.deepEqual((await settle(app)).harnesses[0], { id: 'pi', state: 'ready', version: '1.4.1', updateStatus: 'failed',
    error: '装好的 Pi 运行「pi --offline --version」报告的是「1.4.1」，不是 1.8.0。',
    detail: '步骤：版本检查\n命令：~/.local/bin/pi --offline --version\n输出：1.4.1' });
  assert.ok(logged.mock.calls.some(call => String(call.arguments[0]).startsWith('[harnesses] Pi 更新失败：装好的 Pi 运行')));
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
  assert.equal((await restarted.ok(permissions)).active.id, 'ask');
  const resumed = (await readFile(cliLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(resumed.some(row => row.args.includes(piSession) && row.bin === join(prefix, 'lib', 'node_modules', piPackage, 'dist/bundle/cli.js')));
  assert.ok(resumed.some(row => row.args.includes('--resume') && row.args.includes(sessionId) && row.bin === native.bin));
  // Pi's soft points run under the policy extension; its hard ones need the restricted Pi's prerequisites, unmet here.
  assert.deepEqual(startable(await restarted.ok(`/api/sessions/${piSession}/permissions`)), ['allow-all', 'ask', 'guard']);
  assert.equal((await restarted.send(`/api/sessions/${piSession}/permissions`, { access: presets['read-only'] })).status, 409);
  assert.equal((await restarted.send(permissions, { access: presets.workspace })).status, 409);
  await restarted.station.close();

  // Pi's restricted profiles accept every 1.x from 1.4.0 on, so a session saved with one does not hold Pi back.
  const sessions = new SessionStore(state);
  sessions.update(sessions.sessions.get(piSession)!, { access: presets['read-only'] });
  // Claude's restricted profiles need their one verified version: a session saved with one blocks the in-place update
  // before npm runs.
  sessions.update(sessions.sessions.get(sessionId)!, { access: presets.workspace });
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
  // The service's own refusal keeps its status (409) rather than reading as a failed start (host.ts).
  assert.equal((await guarded.send(`/api/agent/${piSession}`, { type: 'resume' })).status, 409);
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
  assert.deepEqual((await harnesses.snapshot()).harnesses, [{ id: 'pi', state: 'failed', error: 'Pi 的命令没有报告受支持的版本。' },
    { id: 'claude', state: 'failed', error: 'Claude Code 的命令没有报告受支持的版本。' }]);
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
  // Releases below the minimum are never candidates, not even as the latest tag.
  const request = fakeRegistry(() => npm === 'down' ? 503 : npm === 'only-old'
    ? { latest: '1.3.9', versions: ['1.3.9', '1.0.0', '2.0.0-rc.1'] } : { latest: '1.7.0', versions: ['1.3.9', '1.7.0', '1.6.2'] }, lookups);
  const specs: string[] = [];
  const harnesses = createHarnesses({ workspace }, async ({ spec }) => {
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
  // Three lookups on the chosen registry (npmmirror by default); the official registry only for the install's integrity.
  assert.deepEqual(lookups, [...Array(3).fill(`registry.npmmirror.com ${piPackage}`), `registry.npmjs.org ${piPackage}`]);
});

test('an installed command that does not answer its version check in time fails the install and says so', { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-harness-probe-'));
  const restore = restoreEnv(['PF_STATION_PI', 'PF_STATION_CLAUDE']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  delete process.env.PF_STATION_PI;
  delete process.env.PF_STATION_CLAUDE;
  t.mock.method(console, 'error', () => {});
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  await mkdir(workspace, { recursive: true });
  const request = fakeRegistry(() => ({ latest: '1.7.0', versions: ['1.7.0'] }));
  // npm leaves a command that hangs (a slow first start, say): the version check ends it at its limit (here 1 s, 30 s live).
  const harnesses = createHarnesses({ workspace }, async (_target, prefix) => {
    const bin = join(prefix, 'lib/node_modules', piPackage, 'dist/bundle/cli.js');
    await mkdir(dirname(bin), { recursive: true });
    await writeFile(bin, '#!/bin/sh\nexec sleep 30\n', { mode: 0o700 });
  }, request, home, { probeTimeout: 1_000 });
  t.after(() => harnesses.close());
  const settled = new Promise<void>(resolve => harnesses.onSettled(resolve));
  await harnesses.initialize('pi', () => {});
  await settled;
  const row = (await harnesses.snapshot()).harnesses[0];
  assert.deepEqual({ ...row, detail: undefined }, { id: 'pi', state: 'failed', detail: undefined,
    error: '装好的 Pi 运行「pi --offline --version」超过 1 秒没有结束。' });
  assert.match(row.detail ?? '', /^步骤：版本检查（期望 1\.7\.0）\n命令：~\/\.local\/bin\/pi --offline --version\n错误：/);
});

test('installs from the chosen npm registry, checks the tarball against the official one, and says why it refused', { timeout: 30_000 }, async t => {
  const { npmRegistries, registryUrl } = await import('../harnesses.ts');
  const root = await mkdtemp(join(tmpdir(), 'station-harness-registry-'));
  const restore = restoreEnv(['PF_STATION_PI', 'PF_STATION_CLAUDE']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  delete process.env.PF_STATION_PI;
  delete process.env.PF_STATION_CLAUDE;
  t.mock.method(console, 'error', () => {});
  const warned = t.mock.method(console, 'warn', () => {});
  const workspace = join(root, 'workspace');
  const state = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  await mkdir(state);

  // The choices: the two named ones, or an https address normalized to its root; nothing else.
  assert.equal(registryUrl('npmmirror'), 'https://registry.npmmirror.com/');
  assert.equal(registryUrl('npmjs'), 'https://registry.npmjs.org/');
  assert.equal(registryUrl(' https://NPM.Example.test/repository/npm//?token=x#top '), 'https://npm.example.test/repository/npm/');
  assert.equal(registryUrl('https://npm.example.test'), 'https://npm.example.test/');
  for (const refused of ['http://npm.example.test/', 'https://user:secret@npm.example.test/', 'ftp://x/', 'npm.example.test', '', 7, null]) {
    assert.equal(registryUrl(refused), undefined, String(refused));
  }

  let officialDown = false;
  let officialLists = true;
  let tamper: 'none' | 'mirror' | 'custom' = 'none';
  const seen: string[] = [];
  const request = fakeRegistry((_name, origin) => {
    if (origin === 'https://registry.npmjs.org' && officialDown) throw new TypeError('fetch failed');
    return { latest: '1.7.0', versions: origin === 'https://registry.npmjs.org' && !officialLists ? ['1.6.0'] : ['1.7.0'] };
  }, seen, (bytes, origin) => tamper !== 'none' && origin !== 'https://registry.npmjs.org' ? Buffer.from('tampered') : bytes);
  const installs: { spec: string; registry: string }[] = [];
  let npmTimesOut = false;
  const install = async ({ spec, tarball, registry }: { spec: string; tarball: string; registry: string }, prefix: string) => {
    installs.push({ spec, registry });
    assert.deepEqual(await readFile(tarball), tarballBytes('1.7.0'));
    // execFile's error when its 10 min timeout killed npm.
    if (npmTimesOut) throw Object.assign(new Error('Command failed: npm install'), { killed: true, signal: 'SIGKILL', code: null, stderr: '' });
    const bin = join(prefix, 'lib/node_modules', piPackage, 'dist/bundle/cli.js');
    await mkdir(dirname(bin), { recursive: true });
    await writeFile(bin, '#!/bin/sh\nprintf "1.7.0\\n"\n', { mode: 0o700 });
  };
  let homes = 0;
  const home = () => join(root, `home-${++homes}`);
  const attempt = async (harnesses: ReturnType<typeof createHarnesses>) => {
    const settled = new Promise<void>(resolve => harnesses.onSettled(resolve));
    await harnesses.initialize('pi', () => {});
    if (harnesses.busy) await settled;
    return (await harnesses.snapshot()).harnesses[0];
  };
  const fresh = () => {
    const harnesses = createHarnesses({ workspace, state }, install, request, home());
    t.after(() => harnesses.close());
    return harnesses;
  };

  // By default npmmirror: its metadata and tarball, the official registry's integrity, npm with the mirror for the rest.
  const first = fresh();
  assert.deepEqual((await first.snapshot()).registry, { choice: 'npmmirror', url: npmRegistries.npmmirror });
  assert.deepEqual(await attempt(first), { id: 'pi', state: 'ready', version: '1.7.0' });
  assert.deepEqual(seen.splice(0), [`registry.npmmirror.com ${piPackage}`, `registry.npmjs.org ${piPackage}`]);
  assert.deepEqual(installs.splice(0), [{ spec: `${piPackage}@1.7.0`, registry: npmRegistries.npmmirror }]);

  // A tarball that is not the official one is refused before npm runs.
  tamper = 'mirror';
  const tampered = await attempt(fresh());
  assert.equal(tampered.error, `${piPackage}@1.7.0 的主包与官方源的校验值不一致，已拒绝安装。`);
  assert.match(tampered.detail ?? '', /^步骤：核对主包\n所选源：https:\/\/registry\.npmmirror\.com\/\n地址：.*\n期望：sha512-.*\n实际：sha512-/);
  assert.deepEqual<typeof installs>(installs, []);
  // A release the official registry does not list is refused too.
  tamper = 'none';
  officialLists = false;
  assert.equal((await attempt(fresh())).error, `官方源 registry.npmjs.org 没有 ${piPackage}@1.7.0 的校验值，已拒绝安装。`);
  assert.deepEqual<typeof installs>(installs, []);
  officialLists = true;

  // The official registry unreachable: the chosen registry's own integrity checks it, and the log says so.
  officialDown = true;
  seen.length = 0;
  assert.equal((await attempt(fresh())).state, 'ready');
  assert.deepEqual(installs.splice(0).map(row => row.registry), [npmRegistries.npmmirror]);
  assert.ok(warned.mock.calls.some(call => /^\[harnesses\] Pi .*未能与官方源核对（fetch failed），按所选源 https:\/\/registry\.npmmirror\.com\/ 的校验值核对。$/
    .test(String(call.arguments[0]))));
  // …and a mismatch then names the chosen registry and that the official check did not happen.
  tamper = 'mirror';
  const unverified = await attempt(fresh());
  assert.equal(unverified.error, `${piPackage}@1.7.0 的主包与所选源的校验值不一致，已拒绝安装。`);
  assert.match(unverified.detail ?? '', /未能与官方源核对（fetch failed）/);
  tamper = 'none';
  officialDown = false;

  // npm killed by its 10 min limit: the reason says so.
  npmTimesOut = true;
  assert.equal((await attempt(fresh())).error, 'npm install 超过 600 秒没有完成，已中止。');
  installs.length = 0;
  npmTimesOut = false;

  // A custom https registry is kept in the state directory, and every later lookup, download and npm run uses it.
  const custom = fresh();
  assert.equal(await custom.setRegistry('http://npm.example.test/', () => {}), '请填写 https 开头的 npm 源地址（不含用户名和密码）。');
  assert.equal(await custom.setRegistry('https://npm.example.test/repo?x=1', () => {}), undefined);
  assert.deepEqual((await custom.snapshot()).registry, { choice: 'custom', url: 'https://npm.example.test/repo/' });
  assert.deepEqual(JSON.parse(await readFile(join(state, 'harness-registry.json'), 'utf8')), { registry: 'https://npm.example.test/repo/' });
  assert.equal(((await lstat(join(state, 'harness-registry.json'))).mode & 0o777), 0o600);
  const reopened = fresh();
  assert.deepEqual((await reopened.snapshot()).registry, { choice: 'custom', url: 'https://npm.example.test/repo/' });
  seen.length = 0;
  assert.equal((await attempt(reopened)).state, 'ready');
  assert.deepEqual(seen, [`npm.example.test ${piPackage}`, `registry.npmjs.org ${piPackage}`]);
  assert.deepEqual(installs.splice(0), [{ spec: `${piPackage}@1.7.0`, registry: 'https://npm.example.test/repo/' }]);
  // An unauthorized choice changes nothing.
  await assert.rejects(reopened.setRegistry('npmjs', () => { throw new Error('signed out'); }), /signed out/);
  assert.deepEqual((await reopened.snapshot()).registry.choice, 'custom');
  assert.equal(await reopened.setRegistry('npmjs', () => {}), undefined);
  assert.deepEqual((await fresh().snapshot()).registry, { choice: 'npmjs', url: npmRegistries.npmjs });
});

test('a failure\'s detail keeps the last 40 lines with credentials and private paths masked', async () => {
  const { redactedTail } = await import('../harnesses.ts');
  const lines = Array.from({ length: 50 }, (_, at) => `line ${at}`);
  assert.deepEqual(redactedTail(lines.join('\n')).split('\n'), lines.slice(10));
  // Assembled here: a bearer token written out whole in the source would stop the release's secret scan.
  const bearer = ['Bearer', 'eyJhbGciOiJIUzI1NiJ9.payload.sig'].join(' ');
  assert.equal(redactedTail([
    '//registry.npmjs.org/:_authToken=npm_abcdefghijklmnopqrstuvwxyz012345', 'token: abc123', 'password=hunter2',
    'GET https://user:pa55@example.test/x', `Authorization: ${bearer}`, 'npm_abcdefghijklmnopqrstuv in text',
    'at /home/node/.local/lib and /tmp/pf-harness-x/cache',
  ].join('\n'), [['/tmp/pf-harness-x', '<临时目录>'], ['/home/node', '~']]), [
    '//registry.npmjs.org/:_authToken=***', 'token: ***', 'password=***', 'GET https://***@example.test/x',
    'Authorization: Bearer ***', 'npm_*** in text', 'at ~/.local/lib and <临时目录>/cache',
  ].join('\n'));
});

test('重建环境 installs a missing harness as 初始化 does and gets its row back once the install has ended', { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-harness-rebuild-'));
  const restore = restoreEnv(['PF_STATION_PI', 'PF_STATION_CLAUDE']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  delete process.env.PF_STATION_PI;
  delete process.env.PF_STATION_CLAUDE;
  t.mock.method(console, 'error', () => {});
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  await mkdir(workspace, { recursive: true });
  let npm: 'down' | 'up' = 'down';
  const request = fakeRegistry(() => npm === 'down' ? 503 : { latest: '1.7.0', versions: ['1.7.0'] });
  const specs: string[] = [];
  const harnesses = createHarnesses({ workspace }, async ({ spec }, prefix) => {
    specs.push(spec);
    const bin = join(prefix, 'lib/node_modules', piPackage, 'dist/bundle/cli.js');
    await mkdir(dirname(bin), { recursive: true });
    await writeFile(bin, '#!/bin/sh\nprintf "1.7.0\\n"\n', { mode: 0o700 });
  }, request, home);
  t.after(() => harnesses.close());
  assert.deepEqual(await harnesses.ensure('pi'), { id: 'pi', state: 'failed', error: checkFailed('Pi', '1.4.0') });
  npm = 'up';
  assert.deepEqual(await harnesses.ensure('pi'), { id: 'pi', state: 'ready', version: '1.7.0' });
  // Ready already: nothing is installed again.
  assert.deepEqual(await harnesses.ensure('pi'), { id: 'pi', state: 'ready', version: '1.7.0' });
  assert.deepEqual(specs, [`${piPackage}@1.7.0`]);
});

test('重建环境\'s cancel stops the install its ensure started, leaving no failure; an install already running goes on', { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-harness-rebuild-cancel-'));
  const restore = restoreEnv(['PF_STATION_PI', 'PF_STATION_CLAUDE']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  delete process.env.PF_STATION_PI;
  delete process.env.PF_STATION_CLAUDE;
  t.mock.method(console, 'error', () => {});
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  await mkdir(workspace, { recursive: true });
  const request = fakeRegistry(() => ({ latest: '1.7.0', versions: ['1.7.0'] }));
  // npm, held until `release` (then the package lands) or until its signal stops it.
  let release = () => {};
  const signals: AbortSignal[] = [];
  const harnesses = createHarnesses({ workspace }, async (_spec, prefix, _scratch, signal) => {
    signals.push(signal);
    await new Promise<void>((resolve, reject) => {
      release = resolve;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const bin = join(prefix, 'lib/node_modules', piPackage, 'dist/bundle/cli.js');
    await mkdir(dirname(bin), { recursive: true });
    await writeFile(bin, '#!/bin/sh\nprintf "1.7.0\n"\n', { mode: 0o700 });
  }, request, home);
  t.after(() => harnesses.close());
  const waitForNpm = async (count: number) => { for (let i = 0; i < 400 && signals.length < count; i++) await delay(10); };

  // Its own install: the rebuild's cancel stops it, and Settings shows no failure for it.
  const cancel = new AbortController();
  const own = harnesses.ensure('pi', cancel.signal);
  await waitForNpm(1);
  cancel.abort();
  assert.equal((await own).state, 'missing');
  assert.equal(signals[0]!.aborted, true);
  assert.equal(harnesses.busy, false);

  // One already running (the page's 初始化): the rebuild stops waiting for it, never stops it.
  const page = harnesses.ensure('pi');
  await waitForNpm(2);
  const other = new AbortController();
  const waiting = harnesses.ensure('pi', other.signal);
  other.abort();
  await waiting;
  assert.equal(signals[1]!.aborted, false);
  assert.equal(signals.length, 2);
  release();
  assert.deepEqual(await page, { id: 'pi', state: 'ready', version: '1.7.0' });
});

test('Pi runs on the owner\'s Node: none on PATH or one below its engines is refused with 「安装 Node.js」, which installs one Pi then runs on', { timeout: 60_000 }, async t => {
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
  const { nodeDist, officialDist, mirrorDist } = await import('./fixtures/node-dist.ts');
  const dist = await nodeDist();
  const registry = fakeRegistry(() => ({ latest: '1.8.0', versions: ['1.8.0'], engines: '>=22.19.0' }));
  const request: typeof fetch = async (url, init) => String(url).startsWith(officialDist) ? dist(url, init) : registry(url, init);
  const env: NodeJS.ProcessEnv = { PATH: join(root, 'empty') };
  const harnesses = createHarnesses({ workspace }, undefined, request, home, { env, nodeDist: { official: officialDist, mirror: mirrorDist } });
  t.after(() => harnesses.close());
  const initialize = async () => {
    const settled = new Promise<void>(resolve => harnesses.onSettled(resolve));
    await harnesses.initialize('pi', () => {});
    if (harnesses.busy) await settled;
    return (await harnesses.snapshot()).harnesses[0];
  };

  // No Node at all: refused before the registry is asked, with the offer.
  assert.deepEqual(await initialize(), { id: 'pi', state: 'failed', offerNode: true,
    error: 'PATH 上没有 Node.js（node）。可以点「安装 Node.js」，或自己装好后把 node 放到 PATH 上。' });
  // Ubuntu's Node 18: Pi 1.8.0 asks for >=22.19.0.
  env.PATH = old;
  assert.deepEqual(await initialize(), { id: 'pi', state: 'failed', offerNode: true,
    error: `PATH 上的 Node.js 是 18.19.1（${join(old, 'node')}），Pi 要 Node.js >=22.19.0。可以点「安装 Node.js」装新的 LTS，或自己换一个版本。` });
  assert.equal((await harnesses.snapshot()).node.version, '18.19.1');

  // 「安装 Node.js」: the LTS lands in ~/.local/bin, first on the image's PATH.
  harnesses.installNode(() => {});
  while ((await harnesses.snapshot()).node.install?.state === 'running') await delay(20);
  assert.equal((await harnesses.snapshot()).node.install?.state, 'done');
  env.PATH = `${join(home, '.local/bin')}:${old}`;
  // Now npm (the installed one, by PATH) installs Pi, and Pi answers its version on that Node.
  assert.deepEqual(await initialize(), { id: 'pi', state: 'ready', version: '1.8.0' });
  const npm = JSON.parse(await readFile(join(home, '.local/npm-args.json'), 'utf8')) as { args: string[]; env: string[] };
  assert.equal(npm.args[npm.args.indexOf('--prefix') + 1], join(home, '.local'));
  assert.ok(npm.args.some(arg => arg.startsWith('--userconfig=')) && npm.args.some(arg => arg.startsWith('--globalconfig=')), npm.args.join(' '));
  assert.deepEqual(npm.env.filter(name => /^(npm_config_prefix|NPM_CONFIG_PREFIX|PREFIX)$/i.test(name)), []);
  await assert.rejects(lstat(join(home, '.npmrc')), { code: 'ENOENT' });
  // 健康检查's row: this Node, and Pi's own engines met.
  const node = await harnesses.nodeView();
  assert.deepEqual({ node: node.node, version: node.version, requirements: node.requirements },
    { node: join(home, '.local/bin/node'), version: '24.99.0', requirements: [{ harness: 'pi', range: '>=22.19.0', ok: true }] });
});
