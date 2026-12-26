// carries: packages/session/src/harness/account/*.ts
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { later } from '../../../test/fixtures/teardown.ts';
import type { AccountEntry, HarnessAccounts, SignInStatus } from '@polyforge/contract';
import { accountProviders, createHarnessAccounts } from '../src/harness/account/index.ts';
import { agyAccounts } from '../../../test/fixtures/agy-accounts.mts';

const link = 'https://antigravity.google/oauth/authorize?response_type=code&client_id=fixture&redirect_uri=https%3A%2F%2Fantigravity.google%2Fcallback&state=fixture-state&code_challenge=fixture';
const secret = 'fixture-secret';

async function fixture(t: TestContext, mode = '') {
  const root = await mkdtemp(join(tmpdir(), 'pf-agy-account-'));
  const home = join(root, 'home');
  const state = join(root, 'state');
  const log = join(root, 'calls.jsonl');
  const pid = join(root, 'login.pid');
  const binary = join(root, "agy fixture ' $binary.mjs");
  await mkdir(home);
  await copyFile(new URL('./fixtures/agy-account.mjs', import.meta.url), binary);
  await chmod(binary, 0o700);
  const tokenFile = join(home, '.gemini', 'antigravity-cli', 'token-fixture.json');
  await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  await writeFile(tokenFile, `{"token":"${secret}"}\n`);
  const env = {
    HOME: home, PF_AGY_ACCOUNT_FIXTURE_MODE: mode, PF_AGY_ACCOUNT_FIXTURE_STATE: state,
    PF_AGY_ACCOUNT_FIXTURE_HOME: home, PF_AGY_ACCOUNT_FIXTURE_LOG: log, PF_AGY_ACCOUNT_FIXTURE_PID: pid,
    PF_STATION_PASSWORD: secret, PI_WEB_PASSWORD: secret, CLAUDECODE: '1',
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '0', AGY_CLI_DISABLE_AUTO_UPDATE: '0',
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  later(t, async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const calls = async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { root, home, pid: async () => Number(await readFile(pid, 'utf8')), tokenFile, binary, calls, mode: (next: string) => { process.env.PF_AGY_ACCOUNT_FIXTURE_MODE = next; } };
}

async function waitFor<T>(read: () => Promise<T>, until: (value: T) => boolean): Promise<T> {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline;) {
    const value = await read();
    if (until(value)) return value;
    await delay(10);
  }
  throw new Error('Fixture did not reach the expected state.');
}

const gone = (pid: number) => waitFor(async () => { try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; } }, Boolean);
/** Antigravity's default account, the only one, through the service every harness shares. */
function accountFor(binary: string | undefined, ownerActive: (owner: string) => boolean = () => true, timeout = 10_000) {
  const accounts = createHarnessAccounts(accountProviders(() => binary, '/nonexistent'), ownerActive, timeout);
  const act = accounts.act as (harness: string, owner: string, body: Record<string, unknown>) => Promise<SignInStatus & HarnessAccounts>;
  return {
    status: async () => {
      const [account, ...more] = (await accounts.list('antigravity')).accounts;
      assert.equal(more.length, 0);
      return account!;
    },
    get: (owner: string, id: string) => accounts.signIn('antigravity', owner, id),
    action: (owner: string, body: Record<string, unknown>) => act('antigravity', owner, body),
    revokeInactive: () => accounts.revokeInactive(),
    close: () => accounts.close(),
  };
}
/** The only account: in use, and signed out of all the same. */
const entry = (state: AccountEntry['state'], reason?: string): AccountEntry => ({ id: 'default', name: '默认账号', state, ...(reason && { reason }),
  inUse: true, can: ['rename', ...(state === 'signed-in' ? ['sign-out' as const] : [])] });
const closed: AccountEntry = { id: 'default', state: 'unavailable', reason: '主机未找到可用的 Antigravity。' };
const signedOut = { accounts: [entry('signed-out')] };
/** A running sign-in that shows the official link and asks for the code. */
const prompted = (login: Partial<SignInStatus>) => login.link === link && login.input === true;

test('status uses the login exit code, projects no output, and keeps the shared HOME clean of station secrets', async t => {
  const fx = await fixture(t);
  const account = accountFor(fx.binary);
  later(t, () => account.close());
  assert.deepEqual(await account.status(), entry('signed-out'));
  await writeFile(join(fx.root, 'state'), 'signed-in\n');
  assert.deepEqual(await account.status(), entry('signed-in'));
  fx.mode('invalid-status');
  const invalid = await account.status();
  assert.deepEqual(invalid, entry('unknown', '无法读取 Antigravity 账号状态。'));
  assert.doesNotMatch(JSON.stringify(invalid), new RegExp(secret));
  fx.mode('large-status');
  assert.deepEqual(await account.status(), entry('unknown', '无法读取 Antigravity 账号状态。'));
  const calls = await fx.calls();
  assert.ok(calls.length >= 4);
  for (const call of calls) {
    assert.equal(call.force, '1'); assert.equal(call.update, '1'); assert.equal(call.home, true);
    assert.equal(call.password, false); assert.equal(call.web, false); assert.equal(call.claude, false);
  }
  assert.equal(await readFile(fx.tokenFile, 'utf8'), `{"token":"${secret}"}\n`);
  const missing = accountFor(undefined);
  later(t, () => missing.close());
  assert.deepEqual(await missing.status(), entry('unavailable', '主机未找到可用的 Antigravity。'));
});

test('login shows only the official URL, accepts one private code, refreshes status and logs out', async t => {
  const fx = await fixture(t);
  const account = accountFor(fx.binary, owner => owner === 'owner');
  later(t, () => account.close());
  const logged: string[] = [];
  const saved = [console.log, console.error, console.warn];
  console.log = console.error = console.warn = (...parts: unknown[]) => { logged.push(parts.map(String).join(' ')); };
  later(t, () => { [console.log, console.error, console.warn] = saved; });
  assert.equal((await account.status()).state, 'signed-out');
  await assert.rejects(() => account.action('owner', { action: 'sign-out' }), { httpStatus: 409, message: /此账号还没有登录。$/ });
  await assert.rejects(() => account.action('owner', { action: 'start', argv: ['--help'] }), /不支持的字段/);
  const first = await account.action('owner', { action: 'start' });
  assert.equal(first.state, 'running');
  assert.equal(typeof first.id, 'string');
  assert.deepEqual(await account.action('owner', { action: 'start' }), first);
  await assert.rejects(() => account.action('other', { action: 'start' }), /另一次 Antigravity 登录仍在进行/);
  assert.throws(() => account.get('other', first.id), /未找到此次 Antigravity 登录/);
  const asked = await waitFor(async () => account.get('owner', first.id), prompted);
  assert.deepEqual(asked, { id: first.id, state: 'running', message: '请打开 Antigravity 官方链接，把授权码粘贴到这里。', link, input: true });
  assert.doesNotMatch(JSON.stringify(asked), /fixture-secret|evil\.test|access_token/);
  for (const invalid of ['line\nnext', '\x03', 'a'.repeat(2049)]) {
    await assert.rejects(() => account.action('owner', { action: 'input', id: first.id, input: invalid }), /授权码须为一行可打印字符/);
  }
  await writeFile(join(fx.root, 'state'), 'signed-in\n');
  await assert.rejects(() => account.action('owner', { action: 'sign-out' }), /另一次 Antigravity 登录仍在进行/);
  assert.equal((await account.action('owner', { action: 'input', id: first.id, input: '' })).state, 'running');
  const submitted = await account.action('owner', { action: 'input', id: first.id, input: 'fixture-code' });
  assert.equal(submitted.state, 'running');
  assert.doesNotMatch(JSON.stringify(submitted), new RegExp(`${secret}|fixture-code`));
  assert.equal(submitted.input, undefined);
  await assert.rejects(() => account.action('owner', { action: 'input', id: first.id, input: 'another' }), /当前不接受登录输入/);
  const done = await waitFor(async () => account.get('owner', first.id), current => current.state !== 'running');
  assert.deepEqual(done, { id: first.id, state: 'done', message: 'Antigravity 登录完成。' });
  assert.deepEqual(await account.status(), entry('signed-in'));
  assert.deepEqual(await account.action('owner', { action: 'sign-out' }), signedOut);
  const calls = await fx.calls();
  assert.ok(calls.some(call => call.opcode === 'login' && call.browser === '/bin/false' && call.term === 'dumb'));
  for (const call of calls) {
    assert.equal(call.force, '1'); assert.equal(call.update, '1'); assert.equal(call.home, true);
    assert.equal(call.password, false); assert.equal(call.web, false);
  }
  assert.equal(await readFile(fx.tokenFile, 'utf8'), `{"token":"${secret}"}\n`);
  assert.equal(logged.some(line => line.includes(secret) || line.includes('fixture-code')), false);
});

test('chunked login output waits for the complete official URL without exposing a truncated link', async t => {
  const fx = await fixture(t, 'split-url');
  const account = accountFor(fx.binary, owner => owner === 'owner');
  later(t, () => account.close());
  const started = await account.action('owner', { action: 'start' });
  const asked = await waitFor(async () => account.get('owner', started.id), current => current.link !== undefined);
  assert.deepEqual(asked, { id: started.id, state: 'running', message: '请打开 Antigravity 官方链接，把授权码粘贴到这里。', link, input: true });
  assert.doesNotMatch(JSON.stringify(asked), /access_token|fixture-secret|evil\.test/);
  assert.notEqual(asked.link, link.slice(0, link.indexOf('&code_challenge')));
  await account.action('owner', { action: 'cancel', id: started.id });
});

test('logout rejects a concurrent login, clears the finished login id and keeps status fresh', { timeout: 15_000 }, async t => {
  const fx = await fixture(t);
  const account = accountFor(fx.binary, () => true);
  later(t, () => account.close());
  await writeFile(join(fx.root, 'state'), 'signed-in\n');
  const done = await account.action('owner', { action: 'start' });
  await waitFor(async () => account.get('owner', done.id), prompted);
  await account.action('owner', { action: 'input', id: done.id, input: 'fixture-code' });
  await waitFor(async () => account.get('owner', done.id), current => current.state === 'done');
  fx.mode('logout-slow');
  const loggingOut = account.action('owner', { action: 'sign-out' });
  await waitFor(async () => (await fx.calls()).some(call => call.opcode === 'logout'), Boolean);
  await assert.rejects(() => account.action('owner', { action: 'start' }), /正在退出登录/);
  const loggedOut = await loggingOut;
  assert.deepEqual(loggedOut, signedOut);
  assert.throws(() => account.get('owner', done.id), /未找到此次 Antigravity 登录/);
  await assert.rejects(() => account.action('owner', { action: 'cancel', id: done.id }), /未找到此次 Antigravity 登录/);
  fx.mode('');
  const next = await account.action('owner', { action: 'start' });
  assert.notEqual(next.id, done.id);
  await account.action('owner', { action: 'cancel', id: next.id });
});

test('logout invalidates an in-flight status so it cannot return the previous signed-in state', async t => {
  const fx = await fixture(t);
  const { read, signOut } = accountProviders(() => fx.binary, '/nonexistent').antigravity;
  const { signal } = new AbortController();
  await writeFile(join(fx.root, 'state'), 'signed-in\n');
  fx.mode('status-stale');
  const pending = read(signal, ['default']);
  await waitFor(async () => (await fx.calls()).some(call => call.opcode === 'status'), Boolean);
  fx.mode('');
  await signOut!(signal, 'default');
  assert.notEqual((await pending)[0]!.state, 'signed-in');
  assert.deepEqual(await read(signal, ['default']), [{ id: 'default', state: 'signed-out' }]);
});

test('a status asked for during a logout answers with the state after it', { timeout: 30_000 }, async t => {
  const fx = await fixture(t, 'logout-slow');
  const account = accountFor(fx.binary);
  later(t, () => account.close());
  await writeFile(join(fx.root, 'state'), 'signed-in\n');
  const loggingOut = account.action('owner', { action: 'sign-out' });
  await waitFor(async () => (await fx.calls()).some(call => call.opcode === 'logout'), Boolean);
  assert.deepEqual(await account.status(), entry('signed-out'));
  assert.deepEqual(await loggingOut, signedOut);
});

test('close stops a queued status during a slow logout without launching another child', { timeout: 15_000 }, async t => {
  const fx = await fixture(t, 'logout-slow');
  const account = accountFor(fx.binary);
  await writeFile(join(fx.root, 'state'), 'signed-in\n');
  const loggingOut = account.action('owner', { action: 'sign-out' });
  await waitFor(async () => (await fx.calls()).some(call => call.opcode === 'logout'), Boolean);
  const queued = account.status();
  const closing = account.close();
  const settled = await Promise.allSettled([loggingOut, queued, closing]);
  assert.equal(settled.length, 3);
  const result = settled[1]!;
  assert.equal(result.status, 'fulfilled');
  if (result.status === 'fulfilled') assert.deepEqual(result.value, closed);
  assert.deepEqual((await fx.calls()).map(call => call.opcode), ['status', 'logout']);
  await assert.rejects(() => account.action('owner', { action: 'start' }), /主机未找到可用的 Antigravity/);
  await assert.rejects(() => account.action('owner', { action: 'sign-out' }), /主机未找到可用的 Antigravity/);
  assert.deepEqual(await account.status(), closed);
  assert.deepEqual((await fx.calls()).map(call => call.opcode), ['status', 'logout']);
});

test('cancel, owner, shutdown, deadline, output limit and startup failure settle the child', { timeout: 15_000 }, async t => {
  const fx = await fixture(t);
  let active = true;
  const account = accountFor(fx.binary, () => active);
  later(t, () => account.close());
  const started = await account.action('owner', { action: 'start' });
  await waitFor(async () => account.get('owner', started.id), prompted);
  const cancelledPid = await fx.pid();
  const cancelled = await account.action('owner', { action: 'cancel', id: started.id });
  assert.deepEqual(cancelled, { id: started.id, state: 'cancelled', message: '已取消 Antigravity 登录。' });
  await gone(cancelledPid);

  const revoked = await account.action('owner', { action: 'start' });
  await waitFor(async () => account.get('owner', revoked.id), prompted);
  const revokedPid = await fx.pid();
  active = false;
  account.revokeInactive();
  const revokedState = await waitFor(async () => {
    try { return account.get('owner', revoked.id); } catch { return { state: 'gone' }; }
  }, current => current.state === 'cancelled' || current.state === 'gone');
  assert.equal(revokedState.state, 'cancelled');
  await gone(revokedPid);
  active = true;

  const closed = await account.action('owner', { action: 'start' });
  await waitFor(async () => account.get('owner', closed.id), prompted);
  const closedPid = await fx.pid();
  await account.close();
  await gone(closedPid);

  const short = accountFor(fx.binary, () => true, 500);
  later(t, () => short.close());
  const timed = await short.action('owner', { action: 'start' });
  await waitFor(async () => short.get('owner', timed.id), prompted);
  const timeoutPid = await fx.pid();
  const expired = await waitFor(async () => short.get('owner', timed.id), current => current.state === 'failed');
  assert.equal(expired.message, 'Antigravity 登录超时。');
  await short.close();
  await gone(timeoutPid);

  fx.mode('flood');
  const floodAccount = accountFor(fx.binary);
  later(t, () => floodAccount.close());
  const flood = await floodAccount.action('owner', { action: 'start' });
  const limited = await waitFor(async () => floodAccount.get('owner', flood.id), current => current.state === 'failed');
  assert.equal(limited.message, 'Antigravity 登录输出超出上限。');

  const missing = accountFor(join(fx.root, 'absent'));
  later(t, () => missing.close());
  const failedStart = await missing.action('owner', { action: 'start' });
  const missingState = await waitFor(async () => missing.get('owner', failedStart.id), current => current.state === 'failed');
  assert.equal(missingState.message, '无法启动 Antigravity 登录。');
  await missing.close();

  fx.mode('startup-fail');
  const exits = accountFor(fx.binary);
  later(t, () => exits.close());
  const exitStart = await exits.action('owner', { action: 'start' });
  const exitState = await waitFor(async () => exits.get('owner', exitStart.id), current => current.state === 'failed');
  assert.equal(exitState.message, 'Antigravity 登录失败。');
  fx.mode('logout-fail');
  await writeFile(join(fx.root, 'state'), 'signed-in\n');
  await assert.rejects(() => exits.action('owner', { action: 'sign-out' }), /无法退出 Antigravity 登录/);
  assert.equal(await readFile(fx.tokenFile, 'utf8'), `{"token":"${secret}"}\n`);
});

test('with a second account the one in use is neither signed out nor removed; another one is, and nothing but its login goes', { timeout: 60_000 }, async t => {
  const h = agyAccounts(t);
  const rows = async () => {
    const { accounts, gateway } = await h.accounts.list('antigravity');
    assert.equal(gateway, undefined);
    return accounts.map(({ id, state, inUse, can }) => ({ id, state, inUse, can }));
  };
  assert.deepEqual(await rows(), [{ id: 'default', state: 'signed-in', inUse: true, can: ['rename', 'sign-out'] }]);
  const { accounts: [, added] } = await h.act({ action: 'add', name: '个人' });
  const b = added!.id;
  assert.deepEqual(added, { id: b, name: '个人', state: 'signed-out', can: ['rename', 'remove'] });
  await assert.rejects(h.use(b), { httpStatus: 409, message: /还没有登录/ });
  await writeFile(join(h.dir(b), 'antigravity-oauth-token'), 'login of B');
  await assert.rejects(h.act({ action: 'sign-out' }), { httpStatus: 409, message: /请先启用另一个/ });
  await h.use(b);
  assert.deepEqual(await rows(), [{ id: 'default', state: 'signed-in', inUse: undefined, can: ['enable', 'rename', 'sign-out'] },
    { id: b, state: 'signed-in', inUse: true, can: ['rename'] }]);
  for (const action of ['sign-out', 'remove'] as const) {
    await assert.rejects(h.act({ action, account: b }), { httpStatus: 409, message: /请先启用另一个/ });
  }
  await h.act({ action: 'sign-out' });
  assert.deepEqual((await rows()).map(({ state }) => state), ['signed-out', 'signed-in']);
  assert.equal(await readFile(join(h.dir(b), 'antigravity-oauth-token'), 'utf8'), 'login of B');
});

test('each account has its own quota', { timeout: 60_000 }, async t => {
  const h = agyAccounts(t);
  const b = await h.add('B');
  const labels = await Promise.all(['default', b].map(async id =>
    (await h.quota.read({ id, state: 'signed-in' }, { signal: new AbortController().signal, known: false }))!.map(meter => meter.type === 'limit' && meter.label)));
  assert.deepEqual(labels, [['login of default 每周'], ['login of B 每周']]);
});
