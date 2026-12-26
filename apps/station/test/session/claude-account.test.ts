// carries: packages/session/src/harness/account/*.ts apps/station/src/station.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { SignInStatus } from '@polyforge/contract';
import type { Adapter } from '@polyforge/session/service';
import { accountProviders, createHarnessAccounts } from '@polyforge/session/service';
import { readConfig } from '@polyforge/settings/service';
import { createStation } from '../../src/station.ts';
import { later } from '../../../../test/fixtures/teardown.ts';

const origin = 'https://station.test';
const password = 'fixture password';
const statusPath = '/api/settings/accounts/claude';
const loginPath = '/api/settings/accounts/claude/sign-in';
const link = 'https://claude.com/cai/oauth/authorize?code=true&response_type=code&state=fixture-state&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback';
const fixtureMode = 'PF_CLAUDE_ACCOUNT_FIXTURE_MODE';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-claude-account-'));
  later(t, () => rm(root, { recursive: true, force: true }));
  const binary = join(root, "claude fixture ' $binary.mjs");
  const pidFile = join(root, 'login.pid');
  await copyFile(new URL('../fixtures/claude-account.mjs', import.meta.url), binary);
  await chmod(binary, 0o700);
  const env = {
    HOME: root, PF_STATION_CLAUDE: binary, PF_CLAUDE_ACCOUNT_FIXTURE_PID: pidFile,
    PF_STATION_PASSWORD: 'fixture-secret', PI_WEB_PASSWORD: 'fixture-secret', CLAUDECODE: '1',
    CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'fixture-secret', [fixtureMode]: 'signed-out',
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    later(t, () => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  return { root, pid: async () => Number(await readFile(pidFile, 'utf8')) };
}

async function waitFor<T>(read: () => Promise<T>, until: (value: T) => boolean): Promise<T> {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline;) {
    const value = await read();
    if (until(value)) return value;
    await delay(10);
  }
  throw new Error('Fixture did not reach the expected state.');
}

async function serve(t: TestContext, root: string, stationOrigin = origin) {
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: stationOrigin, PF_STATION_WORKSPACE: workspace, PF_STATION_STATE: join(root, 'state') });
  const adapter: Adapter = { available: async () => true, start: async () => { throw new Error('Unexpected agent launch'); } };
  const station = createStation(config, { pi: adapter, claude: adapter });
  station.server.listen(0, '127.0.0.1');
  later(t, () => station.close());
  await once(station.server, 'listening');
  const port = (station.server.address() as AddressInfo).port;
  const api = (path: string, cookie = '', data?: object, method = data ? 'POST' : 'GET', source = stationOrigin) =>
    new Promise<{ code: number; body: Record<string, any>; raw: string; cookie: string; cache?: string }>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path, method, headers: {
        host: config.origin.host, origin: source, cookie, ...(data && { 'content-type': 'application/json' }),
      } }, res => {
        let raw = '';
        res.setEncoding('utf8').on('data', chunk => { raw += chunk; });
        res.on('error', reject);
        res.on('end', () => resolve({ code: res.statusCode!, body: JSON.parse(raw), raw,
          cookie: res.headers['set-cookie']?.[0]?.split(';')[0] ?? '', cache: res.headers['cache-control'] }));
      });
      req.on('error', reject).end(data ? JSON.stringify(data) : undefined);
    });
  const owner = async () => {
    const reply = await api('/api/web-auth', '', { password });
    assert.equal(reply.code, 200);
    assert.ok(reply.cookie);
    return reply.cookie;
  };
  const start = async (cookie: string) => {
    const reply = await api(loginPath, cookie, { action: 'start' });
    assert.equal(reply.code, 200);
    assert.equal(reply.body.state, 'running');
    assert.equal(typeof reply.body.id, 'string');
    return reply.body.id as string;
  };
  const poll = (cookie: string, id: string) => api(`${loginPath}?id=${id}`, cookie);
  const prompt = (cookie: string, id: string) => waitFor(() => poll(cookie, id), reply => reply.raw.includes(link));
  return { ...station, api, owner, start, poll, prompt };
}

function assertGone(pid: number) {
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

test('account status requires the owner cookie and projects only recognized status fields', async t => {
  const { root } = await fixture(t);
  const { api, owner } = await serve(t, root);
  assert.equal((await api(statusPath)).code, 401);
  const cookie = await owner();
  const signedOut = await api(statusPath, cookie);
  assert.equal(signedOut.code, 200);
  assert.equal(signedOut.cache, 'no-store');
  const row = { id: 'default', name: '默认账号' }, used = { inUse: true, can: ['rename'] };
  assert.deepEqual(signedOut.body, { accounts: [{ ...row, state: 'signed-out', detail: 'none', ...used }] });
  process.env[fixtureMode] = 'signed-in';
  assert.deepEqual((await api(statusPath, cookie)).body,
    { accounts: [{ ...row, state: 'signed-in', credential: 'api-key', detail: 'oauth_token', can: ['enable', 'rename', 'sign-out'] }],
      gateway: { id: 'gateway', name: '现有配置', manual: true, inUse: true, can: [] } });
  process.env[fixtureMode] = 'secret-method';
  assert.deepEqual((await api(statusPath, cookie)).body.accounts, [{ ...row, state: 'signed-in', can: ['enable', 'rename', 'sign-out'] }]);
  for (const mode of ['invalid-status', 'large-status']) {
    process.env[fixtureMode] = mode;
    const { body, raw } = await api(statusPath, cookie);
    assert.deepEqual(body, { accounts: [{ ...row, state: 'unknown', reason: '无法读取 Claude 账号状态。', ...used }] });
    assert.doesNotMatch(raw, /fixture-secret/);
  }
  process.env.PF_STATION_CLAUDE = join(root, 'missing');
  assert.deepEqual((await api(statusPath, cookie)).body,
    { accounts: [{ ...row, state: 'unavailable', reason: '主机未找到可用的 Claude Code。', ...used }] });
});

test('fixed login PTY displays only the official link and accepts one private code from its owner', async t => {
  const { root } = await fixture(t);
  const logged: unknown[] = [];
  for (const level of ['log', 'info', 'warn', 'error'] as const) t.mock.method(console, level, (...values: unknown[]) => { logged.push(...values); });
  const { api, owner, start, poll, prompt } = await serve(t, root);
  assert.equal((await api(loginPath, '', { action: 'start' })).code, 401);
  const first = await owner();
  const other = await owner();
  assert.equal((await api(loginPath, first, { action: 'start' }, 'POST', 'https://foreign.test')).code, 403);
  assert.equal((await api(loginPath, first, { action: 'start', argv: ['--help'] })).code, 400);
  const id = await start(first);
  assert.equal(await start(first), id);
  assert.equal((await api(loginPath, other, { action: 'start' })).code, 409);
  assert.deepEqual(await poll(other, id).then(reply => [reply.code, reply.body.error]), [404, '未找到此次 Claude Code 登录。']);
  assert.equal((await api(loginPath, other, { action: 'input', id, input: 'fixture-code' })).code, 404);
  assert.equal((await api(loginPath, other, { action: 'cancel', id })).code, 404);
  assert.deepEqual((await prompt(first, id)).body,
    { id, state: 'running', message: '请打开 Claude Code 官方链接，把授权码粘贴到这里。', link, input: true });
  for (const invalid of ['line\nnext', '\x03', 'a'.repeat(2049)]) {
    assert.equal((await api(loginPath, first, { action: 'input', id, input: invalid })).code, 400);
  }
  assert.equal((await api(loginPath, first, { action: 'input', id, input: 'a'.repeat(4096) })).code, 413);
  const send = (input: string) => api(loginPath, first, { action: 'input', id, input });
  assert.equal((await send('')).code, 200);
  const submitted = await send('fixture-code#fixture-state');
  assert.equal(submitted.code, 200);
  assert.doesNotMatch(submitted.raw, /fixture-code|fixture-secret/);
  assert.equal((await send('another')).code, 409);
  const done = await waitFor(() => poll(first, id), reply => reply.body.state !== 'running');
  assert.deepEqual(done.body, { id, state: 'done', message: 'Claude Code 登录完成。' });
  assert.doesNotMatch(logged.map(String).join('\n'), /fixture-code|fixture-secret/);
});

test('maintenance waits for native login to exit and keeps login status readable', { timeout: 10_000 }, async t => {
  const { root, pid } = await fixture(t);
  const { api, owner, start, poll, prompt } = await serve(t, root, 'http://127.0.0.1:30143');
  const path = '/api/workstation/maintenance';
  const cookie = await owner();
  const id = await start(cookie);
  await prompt(cookie, id);
  assert.equal((await api(path, cookie, { action: 'enter' })).code, 409);
  const nativePid = await pid();
  assert.equal((await api(loginPath, cookie, { action: 'cancel', id })).code, 200);
  assertGone(nativePid);
  const entered = await api(path, cookie, { action: 'enter' });
  assert.equal(entered.code, 200);
  assert.deepEqual(entered.body, { maintenance: true });
  assert.equal((await poll(cookie, id)).body.state, 'cancelled');
  assert.equal((await api(loginPath, cookie, { action: 'start' })).code, 409);
});

test('cancel, workstation logout, and shutdown reap the native login child', async t => {
  const { root, pid } = await fixture(t);
  const { api, owner, start, poll, prompt, close } = await serve(t, root);
  const first = await owner();
  const other = await owner();
  const id = await start(first);
  await prompt(first, id);
  const cancelledPid = await pid();
  const cancelled = await api(loginPath, first, { action: 'cancel', id });
  assert.deepEqual(cancelled.body, { id, state: 'cancelled', message: '已取消 Claude Code 登录。' });
  assertGone(cancelledPid);

  const second = await start(first);
  await prompt(first, second);
  const loggedOutPid = await pid();
  assert.equal((await api('/api/web-auth', first, undefined, 'DELETE')).code, 200);
  assert.equal((await poll(first, second)).code, 401);
  assert.equal((await poll(other, second)).code, 404);
  const next = await waitFor(() => api(loginPath, other, { action: 'start' }), reply => reply.code === 200);
  assertGone(loggedOutPid);
  await prompt(other, next.body.id as string);
  const closedPid = await pid();
  await close();
  assertGone(closedPid);
});

/** Claude Code's account without a station, for a deadline of its own. */
function accountFor(timeout?: number) {
  const accounts = createHarnessAccounts(accountProviders(() => process.env.PF_STATION_CLAUDE, join(process.env.HOME!, 'state')), () => true, timeout);
  return {
    get: (owner: string, id: string) => accounts.signIn('claude', owner, id),
    action: (owner: string, body: Record<string, unknown>) => accounts.act('claude', owner, body) as Promise<SignInStatus>,
    close: () => accounts.close(),
  };
}

test('login deadline and PTY output limit fail closed with bounded output', async t => {
  const { pid } = await fixture(t);
  const account = accountFor(500);
  later(t, () => account.close());
  const login = await account.action('owner', { action: 'start' });
  await waitFor(async () => account.get('owner', login.id), current => current.link === link);
  const result = await waitFor(async () => account.get('owner', login.id), current => current.state === 'failed');
  assert.equal(result.message, 'Claude Code 登录超时。');
  const timeoutPid = await pid();
  await account.close();
  assertGone(timeoutPid);

  process.env[fixtureMode] = 'flood';
  const floodAccount = accountFor();
  later(t, () => floodAccount.close());
  const flood = await floodAccount.action('owner', { action: 'start' });
  const limited = await waitFor(async () => floodAccount.get('owner', flood.id), current => current.state === 'failed');
  assert.equal(limited.message, 'Claude Code 登录输出超出上限。');
});
