// carries: packages/session/src/harness/account/codex.ts packages/session/src/harness/account/sign-in.ts packages/session/src/harness/quota/codex.ts
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { HarnessAccounts, SignInStatus, SignInWay } from '@polyforge/contract';
import { later } from '../../../test/fixtures/teardown.ts';
import { createCodexAdapter } from '../src/adapters/codex.ts';
import { codexAccount } from '../src/codex-account.ts';
import { accountProviders, createHarnessAccounts } from '../src/harness/account/index.ts';
import { SessionHost } from '../src/host.ts';
import { SessionStore } from '../src/store.ts';

const T = { timeout: 60_000 };
const key = 'sk-fixture-not-a-key';
const device = 'https://auth.openai.com/codex/device';
const code = 'ABCD-12345';
const wrong = '这不是这次登录的网址。请复制登录后停住的那一页的整条网址，再贴一次。';

/** Like the real one, it says a login by link is over only once its last page, where the callback redirects, has been read. */
const server = `#!${process.execPath}
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
const root = import.meta.dirname, home = process.env.HOME + '/.codex', auth = home + '/auth.json';
const read = name => existsSync(root + '/' + name) ? readFileSync(root + '/' + name, 'utf8') : '';
const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
const log = line => appendFileSync(root + '/log.jsonl', JSON.stringify(line) + '\\n');
const save = account => { mkdirSync(home, { recursive: true }); writeFileSync(auth, JSON.stringify(account)); };
log({ pid: process.pid });
let busy = false;
const me = ${JSON.stringify({ type: 'chatgpt', email: 'me@example.com', planType: 'plus', workspaceName: null })};
const completed = error => {
  if (!error) save(me);
  send({ method: 'account/login/completed', params: { loginId: 'one', success: !error, error } });
};
const web = async () => {
  const state = randomUUID();
  let error = null;
  const pages = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url, 'http://127.0.0.1');
    log({ page: pathname });
    if (pathname === '/success') {
      response.on('finish', () => completed(error));
      return response.end('Signed in');
    }
    if (searchParams.get('state') !== state) return response.writeHead(400).end('State mismatch');
    error = searchParams.has('error') ? 'Login server error: Sign-in failed: ' + searchParams.get('error_description')
      : searchParams.get('code') === 'old' ? 'Login server error: Token exchange failed: Please try signing in again.' : null;
    response.writeHead(302, { location: '/success?id_token=secret' }).end();
  });
  await new Promise(resolve => pages.listen(0, '127.0.0.1', resolve));
  const back = 'http://127.0.0.1:' + pages.address().port + '/auth/callback';
  return { result: { type: 'chatgpt', loginId: 'one', authUrl: 'https://auth.openai.com/oauth/authorize?'
    + new URLSearchParams({ response_type: 'code', redirect_uri: back, code_challenge: 'x', state }) } };
};
const login = params => {
  if (params.type === 'apiKey') {
    if (read('mode') === 'no-key') return { error: { code: -32600, message: 'API key login is disabled. Use ChatGPT login instead.' } };
    save({ type: 'apiKey' });
    return { result: { type: 'apiKey' } };
  }
  if (params.type === 'chatgpt') {
    if (read('mode') === 'no-port') return { error: { code: -32603, message: 'failed to start login server: Port 127.0.0.1:1457 is already in use' } };
    return web();
  }
  if (read('mode') === 'no-code') return { error: { code: -32600, message: 'device code login is not enabled.' } };
  if (read('mode') === 'offline') { busy = true; return; }
  setInterval(() => {
    const answer = read('web');
    if (!answer) return;
    completed(answer === 'approved' ? null : answer);
    rmSync(root + '/web');
  }, 10);
  return { result: { type: 'chatgptDeviceCode', loginId: 'one', verificationUrl: ${JSON.stringify(device)}, userCode: ${JSON.stringify(code)} } };
};
const answers = {
  initialize: () => ({ result: {} }),
  'account/read': () => read('mode') === 'broken' ? { error: { code: -32603, message: 'boom' } }
    : { result: { account: existsSync(auth) ? JSON.parse(readFileSync(auth, 'utf8')) : null, requiresOpenaiAuth: true } },
  'account/login/start': login,
  'account/logout': () => { rmSync(auth, { force: true }); return { result: {} }; },
  'thread/start': () => ({ result: { thread: { id: 'main' }, model: 'gpt-a' } }),
  'thread/resume': () => ({ result: { thread: { id: 'main' }, model: 'gpt-a' } }),
  'turn/start': () => {
    for (const [method, status] of [['turn/started', 'inProgress'], ['turn/completed', 'completed']]) {
      setImmediate(() => send({ method, params: { threadId: 'main', turn: { id: 'turn', status, error: null } } }));
    }
    return { result: {} };
  },
};
createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params } = JSON.parse(line);
  log({ method, type: params?.type });
  if (busy) return;
  const answer = await answers[method]?.(params);
  if (answer) send({ id, ...answer });
}).on('close', () => process.exit());
`;

async function setup(t: TestContext, { timeoutMs = 20_000 } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-codex-account-'));
  const home = join(root, 'home'), state = join(root, 'state'), binary = join(root, 'codex.mjs');
  await Promise.all([mkdir(home), mkdir(state)]);
  await writeFile(binary, server, { mode: 0o700 });
  const before = process.env.HOME;
  process.env.HOME = home;
  const accounts = createHarnessAccounts(accountProviders(() => binary, state), () => true, timeoutMs);
  later(t, async () => {
    process.env.HOME = before;
    await rm(root, { recursive: true, force: true });
  });
  later(t, () => accounts.close());
  const act = (body: Record<string, unknown>) => accounts.act('codex', 'owner', body);
  const log = async () => (await readFile(join(root, 'log.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as { pid?: number; method?: string; type?: string; page?: string });
  return {
    root, home, state, binary, accounts, act, log,
    set: (name: 'mode' | 'web', value: string) => writeFile(join(root, name), value),
    list: async () => (await accounts.list('codex')).accounts,
    start: (way?: SignInWay) => act({ action: 'start', ...(way && { way }) }) as Promise<SignInStatus>,
    input: (id: string, input: string) => act({ action: 'input', id, input }),
    async until(id: string, done: (status: SignInStatus) => boolean): Promise<SignInStatus> {
      for (;;) {
        const status = accounts.signIn('codex', 'owner', id);
        if (done(status)) return status;
        await delay(10);
      }
    },
    async processes() {
      const pids = (await log()).flatMap(({ pid }) => pid ?? []);
      return pids.map(pid => { try { return process.kill(pid, 0); } catch { return false; } });
    },
  };
}
const over = ({ state }: SignInStatus) => state !== 'running';
const linked = ({ link }: SignInStatus) => link !== undefined;
const callback = ({ link }: SignInStatus) => {
  const asked = new URL(link!).searchParams;
  return { back: asked.get('redirect_uri')!, state: asked.get('state')! };
};
const only = (account: object, ...can: string[]) => [{ id: 'default', name: '默认账号', ...account, inUse: true, can: ['rename', ...can] }];
const signedIn = only({ state: 'signed-in', credential: 'login', detail: 'me@example.com · Plus' }, 'sign-out');

test('a link: the pasted address ends the sign-in on Codex\'s own page, whatever site it names', T, async t => {
  const h = await setup(t);
  assert.deepEqual(await h.list(), only({ state: 'signed-out' }));
  const before = codexAccount(h.state);
  let visits = 0;
  const elsewhere = createServer(socket => { visits++; socket.destroy(); });
  await new Promise<void>(resolve => elsewhere.listen(0, '127.0.0.1', resolve));
  later(t, () => { elsewhere.close(); });
  const { id, ...started } = await h.start();
  assert.deepEqual(started, { way: 'link', state: 'running', message: '正在启动 Codex 登录…' });
  const { link, ...asked } = await h.until(id, linked);
  assert.deepEqual(asked, { id, way: 'link', state: 'running', input: true,
    message: '点链接登录。登录后网页会打不开，这是正常的：复制它的整条网址，贴到下面。' });
  const { state } = callback({ link } as SignInStatus);
  assert.deepEqual(await h.input(id, `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}/x?code=fresh&state=${state}`),
    { id, way: 'link', state: 'running', message: '已提交，正在等待 Codex。', link });
  assert.deepEqual(await h.until(id, over), { id, way: 'link', state: 'done', message: 'Codex 登录完成。' });
  assert.deepEqual((await h.log()).flatMap(({ page }) => page ?? []), ['/auth/callback', '/success']);
  assert.deepEqual([visits, await h.list()], [0, signedIn]);
  assert.notEqual(codexAccount(h.state).key, before.key);
  assert.deepEqual((await h.processes()).filter(Boolean), [], 'each Codex is gone');
});

test('a wrong pasted address is refused as often as it comes, is said nowhere, and the right one still signs in', T, async t => {
  const h = await setup(t);
  const { id } = await h.start('link');
  const asked = await h.until(id, linked);
  const { back, state } = callback(asked);
  for (const text of ['hello-secret', `${back}?code=secret&state=earlier`, asked.link!, `${new URL('/success', back)}?id_token=secret`, 'hello-secret']) {
    await assert.rejects(h.input(id, text), (error: Error & { httpStatus?: number; detail?: string }) => {
      assert.deepEqual([error.httpStatus, error.detail], [400, wrong]);
      return true;
    }, text);
    assert.deepEqual(h.accounts.signIn('codex', 'owner', id), asked);
  }
  assert.equal((await h.log()).some(({ page }) => page), false);
  await h.input(id, `${back}?code=fresh&state=${state}`);
  assert.equal((await h.until(id, over)).state, 'done');
});

test('a browser on the host itself ends the sign-in with nothing pasted', T, async t => {
  const h = await setup(t);
  const { id } = await h.start('link');
  const { back, state } = callback(await h.until(id, linked));
  assert.equal((await fetch(`${back}?code=fresh&state=${state}`)).status, 200);
  assert.equal((await h.until(id, over)).state, 'done');
  assert.deepEqual(await h.list(), signedIn);
});

test('a device code: the link and the code come alone, and the web page ends the sign-in', T, async t => {
  const h = await setup(t);
  const { id } = await h.start('code');
  assert.deepEqual(await h.until(id, linked), { id, way: 'code', state: 'running', link: device, code,
    message: '打开下面的网页，输入设备码。\n网页要你联系管理员的话，改选「打开链接」。' });
  await assert.rejects(h.input(id, key), { httpStatus: 409 });
  await h.set('web', 'approved');
  assert.deepEqual(await h.until(id, over), { id, way: 'code', state: 'done', message: 'Codex 登录完成。' });
  assert.deepEqual(await h.list(), signedIn);
});

test('an API key starts Codex only once it is there, and is said nowhere', T, async t => {
  const h = await setup(t);
  const said: unknown[] = [];
  const consoles = [console.log, console.error, console.warn];
  console.log = console.error = console.warn = (...parts: unknown[]) => { said.push(parts); };
  later(t, () => { [console.log, console.error, console.warn] = consoles as [typeof console.log, typeof console.error, typeof console.warn]; });
  const { id, ...started } = await h.start('key');
  assert.deepEqual(started, { way: 'key', state: 'running', message: '', input: true });
  await delay(300);
  assert.deepEqual(await h.processes(), []);
  const submitted = await h.input(id, key);
  assert.deepEqual(submitted, { id, way: 'key', state: 'running', message: '已提交，正在等待 Codex。' });
  await assert.rejects(h.input(id, key), { httpStatus: 409 });
  said.push(submitted, await h.until(id, over), await h.list());
  assert.deepEqual(await h.list(), only({ state: 'signed-in', credential: 'api-key' }, 'sign-out'));
  said.push(await h.act({ action: 'sign-out' }), await readFile(join(h.state, 'harness-accounts.json'), 'utf8'));
  assert.doesNotMatch(JSON.stringify(said), /sk-fixture/);
});

test('a refusal is told in Codex\'s own words, changes no login, and the next attempt starts afresh', T, async t => {
  const h = await setup(t);
  const fails = async (way: SignInWay, message: string, { mode = '', then }: { mode?: string; then?: (status: SignInStatus) => Promise<unknown> } = {}) => {
    await h.set('mode', mode);
    const { id } = await h.start(way);
    if (then) await then(await h.until(id, ({ link, input }) => Boolean(link || input)));
    assert.deepEqual(await h.until(id, over), { id, way, state: 'failed', message: `Codex 登录失败：${message}` });
    while (h.accounts.busy) await delay(10);
  };
  const paste = (query: string) => (status: SignInStatus) => {
    const { back, state } = callback(status);
    return h.input(status.id, `${back}?${query}&state=${state}`);
  };
  await fails('link', 'Login server error: Sign-in failed: The user denied。', { then: paste('error=access_denied&error_description=The+user+denied') });
  await fails('link', 'Login server error: Token exchange failed: Please try signing in again。', { then: paste('code=old') });
  await fails('link', 'failed to start login server: Port 127.0.0.1:1457 is already in use。', { mode: 'no-port' });
  await fails('code', 'device code login is not enabled。可以改选「打开链接」。', { mode: 'no-code' });
  await fails('code', 'device auth timed out after 15 minutes。', { then: () => h.set('web', 'device auth timed out after 15 minutes') });
  await fails('key', 'API key login is disabled. Use ChatGPT login instead。', { mode: 'no-key', then: ({ id }) => h.input(id, key) });
  assert.equal(codexAccount(h.state).key, 'default:');
});

test('a cancel has ended the Codex before another way starts its own, also while that still waits for OpenAI', T, async t => {
  const h = await setup(t);
  const cancel = async (id: string) => assert.deepEqual(await h.act({ action: 'cancel', id }),
    { id, way: 'code', state: 'cancelled', message: '已取消 Codex 登录。' });
  const coded = await h.start('code');
  await h.until(coded.id, linked);
  await cancel(coded.id);
  assert.deepEqual(await h.processes(), [false]);
  await h.set('mode', 'offline');
  const waiting = await h.start('code');
  while ((await h.log()).filter(({ type }) => type === 'chatgptDeviceCode').length < 2) await delay(10);
  await cancel(waiting.id);
  assert.deepEqual(await h.processes(), [false, false]);
  const next = await h.start('link');
  await h.until(next.id, linked);
  assert.deepEqual(await h.processes(), [false, false, true]);
});

test('a cancel and a timeout end each way and leave no process', T, async t => {
  const h = await setup(t);
  for (const way of ['link', 'key'] as const) {
    const { id } = await h.start(way);
    await h.until(id, ({ input }) => input === true);
    assert.deepEqual(await h.act({ action: 'cancel', id }), { id, way, state: 'cancelled', message: '已取消 Codex 登录。' });
    assert.deepEqual(await h.processes(), [false]);
  }
  const late = await setup(t, { timeoutMs: 1500 });
  const { id: slow } = await late.start();
  assert.deepEqual(await late.until(slow, over), { id: slow, way: 'link', state: 'failed', message: 'Codex 登录超时。' });
  while (late.accounts.busy) await delay(10);
  assert.deepEqual(await late.processes(), [false]);
  assert.equal(codexAccount(h.state).key, 'default:');
});

test('a login made in a terminal is read as it is; what cannot be read is unknown, and no Codex is no login', T, async t => {
  const h = await setup(t);
  await mkdir(join(h.home, '.codex'));
  const auth = (account: unknown) => writeFile(join(h.home, '.codex', 'auth.json'), JSON.stringify(account));
  for (const [account, expected] of [
    [{ type: 'chatgpt', email: null, planType: 'unknown' }, { credential: 'login' }],
    [{ type: 'chatgpt', email: 'a@example.com', planType: 'new_plan' }, { credential: 'login', detail: 'a@example.com · new_plan' }],
    [{ type: 'chatgpt', email: 'a@example.com', planType: 'plus', workspaceName: 'Team' }, { credential: 'login', detail: 'a@example.com · Plus', organization: 'Team' }],
    [{ type: 'amazonBedrock' }, { credential: 'other' }],
  ] as const) {
    await auth(account);
    assert.deepEqual(await h.list(), only({ state: 'signed-in', ...expected }, 'sign-out'));
  }
  await h.set('mode', 'broken');
  assert.deepEqual(await h.list(), only({ state: 'unknown', reason: '无法读取 Codex 账号状态。' }));
  const none = createHarnessAccounts(accountProviders(() => undefined, h.state), () => true);
  later(t, () => none.close());
  assert.deepEqual(await none.list('codex'), { accounts: only({ state: 'unavailable', reason: '主机未找到可用的 Codex。' }) });
  for (const [action, httpStatus] of [['start', 503], ['sign-out', 409]]) await assert.rejects(none.act('codex', 'owner', { action }), { httpStatus });
});

test('after a sign-in or a sign-out, an open session\'s next message starts a new process and says so', T, async t => {
  const h = await setup(t);
  const store = new SessionStore(h.state);
  const { id } = store.create('codex', h.home);
  const host = new SessionHost(store, store.sessions.get(id)!, createCodexAdapter(() => h.binary, h.state, () => true), h.home);
  later(t, () => host.close());
  const say = async (text: string) => {
    await host.prompt(text);
    while (host.status().running) await delay(5);
    return (await h.log()).flatMap(({ method }) => method?.startsWith('thread/') ? method : []);
  };
  const notes = () => store.history(id, 100).messages.flatMap(row => {
    const { source, content } = row as { source?: string; content?: { text: string }[] };
    return source === 'account' ? content![0]!.text : [];
  });
  assert.deepEqual([await say('one'), await say('two')], [['thread/start'], ['thread/start']]);
  const signIn = await h.start('key');
  await h.input(signIn.id, key);
  assert.equal((await h.until(signIn.id, over)).state, 'done');
  const resumed = ['thread/start', 'thread/resume'];
  assert.deepEqual([await say('three'), await say('four'), notes()], [resumed, resumed, ['已改用「新的登录」']]);
  const { accounts } = await h.act({ action: 'sign-out' }) as HarnessAccounts;
  assert.deepEqual(accounts, only({ state: 'signed-out' }));
  assert.equal(existsSync(join(h.home, '.codex', 'auth.json')), false);
  assert.deepEqual(await say('five'), [...resumed, 'thread/resume']);
});
