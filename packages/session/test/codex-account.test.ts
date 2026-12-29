// carries: packages/session/src/harness/account/codex.ts packages/session/src/harness/account/sign-in.ts packages/session/src/harness/quota/codex.ts
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { HarnessAccounts, SignInStatus } from '@polyforge/contract';
import { later } from '../../../test/fixtures/teardown.ts';
import { createCodexAdapter } from '../src/adapters/codex.ts';
import { codexAccount } from '../src/codex-account.ts';
import { accountProviders, createHarnessAccounts } from '../src/harness/account/index.ts';
import { SessionHost } from '../src/host.ts';
import { SessionStore } from '../src/store.ts';

const T = { timeout: 60_000 };
const key = 'sk-fixture-not-a-key';
const link = 'https://auth.openai.com/codex/device';
const code = 'ABCD-12345';

/** Like the real one, it answers the account requests one after another: while OpenAI owes it a device code, a key waits too. */
const server = `#!${process.execPath}
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const root = import.meta.dirname, home = process.env.HOME + '/.codex', auth = home + '/auth.json';
const read = name => existsSync(root + '/' + name) ? readFileSync(root + '/' + name, 'utf8') : '';
const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
const log = line => appendFileSync(root + '/log.jsonl', JSON.stringify(line) + '\\n');
const save = account => { mkdirSync(home, { recursive: true }); writeFileSync(auth, JSON.stringify(account)); };
log({ pid: process.pid });
let busy = false;
const login = params => {
  if (params.type === 'apiKey') {
    if (read('mode') === 'no-key') return { error: { code: -32600, message: 'API key login is disabled. Use ChatGPT login instead.' } };
    save({ type: 'apiKey' });
    return { result: { type: 'apiKey' } };
  }
  if (read('mode') === 'no-code') return { error: { code: -32600, message: 'device code login is not enabled.' } };
  if (read('mode') === 'offline') { busy = true; return; }
  setInterval(() => {
    const answer = read('web');
    if (!answer) return;
    if (answer === 'approved') save(${JSON.stringify({ type: 'chatgpt', email: 'me@example.com', planType: 'plus', workspaceName: null })});
    send({ method: 'account/login/completed', params: { loginId: 'one', success: answer === 'approved', error: answer === 'approved' ? null : answer } });
    rmSync(root + '/web');
  }, 10);
  return { result: { type: 'chatgptDeviceCode', loginId: 'one', verificationUrl: ${JSON.stringify(link)}, userCode: ${JSON.stringify(code)} } };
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
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  log({ method, type: params?.type });
  if (busy) return;
  const answer = answers[method]?.(params);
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
    .map(line => JSON.parse(line) as { pid?: number; method?: string; type?: string });
  return {
    root, home, state, binary, accounts, act, log,
    set: (name: 'mode' | 'web', value: string) => writeFile(join(root, name), value),
    list: async () => (await accounts.list('codex')).accounts,
    start: () => act({ action: 'start' }) as Promise<SignInStatus>,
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
const coded = (status: SignInStatus) => status.code !== undefined;

test('a device code: the key field is there at once, the link and the code follow, and the web page ends the sign-in', T, async t => {
  const h = await setup(t);
  assert.deepEqual(await h.list(), [{ id: 'default', state: 'signed-out' }]);
  const before = codexAccount(h.state);
  const { id, ...started } = await h.start();
  assert.deepEqual(started, { state: 'running', message: '正在取设备码，稍等一下；也可以直接填 API key，点「提交」。', input: true });
  assert.deepEqual(await h.until(id, coded),
    { id, state: 'running', message: '打开链接，输入设备码；或者填 API key，点「提交」。', link, code, input: true });
  await h.set('web', 'approved');
  assert.deepEqual(await h.until(id, over), { id, state: 'done', message: 'Codex 登录完成。' });
  assert.deepEqual(await h.list(), [{ id: 'default', state: 'signed-in', credential: 'login', detail: 'me@example.com · Plus' }]);
  assert.notEqual(codexAccount(h.state).key, before.key);
  assert.deepEqual((await h.processes()).filter(Boolean), [], 'each Codex is gone');
});

test('an API key signs in beside the code, also while Codex still waits for OpenAI, and is said nowhere', T, async t => {
  const h = await setup(t);
  const said: unknown[] = [];
  const consoles = [console.log, console.error, console.warn];
  console.log = console.error = console.warn = (...parts: unknown[]) => { said.push(parts); };
  later(t, () => { [console.log, console.error, console.warn] = consoles as [typeof console.log, typeof console.error, typeof console.warn]; });
  for (const mode of ['', 'offline']) {
    await h.set('mode', mode);
    const { id } = await h.start();
    if (mode) while (!(await h.log()).some(({ type }) => type === 'chatgptDeviceCode')) await delay(10);
    else await h.until(id, coded);
    const submitted = await h.act({ action: 'input', id, input: key });
    const { state, message, input } = submitted as SignInStatus;
    assert.deepEqual({ state, message, input }, { state: 'running', message: '已提交，正在等待 Codex。', input: undefined });
    await assert.rejects(h.act({ action: 'input', id, input: key }), { httpStatus: 409 });
    said.push(submitted, await h.until(id, over), await h.list());
    assert.deepEqual(await h.list(), [{ id: 'default', state: 'signed-in', credential: 'api-key' }]);
    said.push(await h.act({ action: 'sign-out' }));
    await rm(join(h.root, 'log.jsonl'));
  }
  said.push(await readFile(join(h.state, 'harness-accounts.json'), 'utf8'));
  assert.doesNotMatch(JSON.stringify(said), /sk-fixture/);
});

test('without a device code the card says why, and the key still works', T, async t => {
  const h = await setup(t);
  await h.set('mode', 'no-code');
  const { id } = await h.start();
  const { message, ...asked } = await h.until(id, ({ message }) => message.startsWith('拿不到设备码'));
  assert.equal(message, '拿不到设备码：device code login is not enabled。可以先在 ChatGPT 的安全设置里打开设备码登录，或在下面填 API key。');
  assert.deepEqual(asked, { id, state: 'running', input: true });
  await h.act({ action: 'input', id, input: key });
  assert.equal((await h.until(id, over)).state, 'done');
});

test('a refusal is told in Codex\'s own words, changes no login, and the next attempt starts afresh', T, async t => {
  const h = await setup(t);
  const { id } = await h.start();
  await h.until(id, coded);
  await h.set('web', 'device auth timed out after 15 minutes');
  assert.deepEqual(await h.until(id, over), { id, state: 'failed', message: 'Codex 登录失败：device auth timed out after 15 minutes。' });
  await h.set('mode', 'no-key');
  const next = await h.start();
  await h.act({ action: 'input', id: next.id, input: key });
  assert.deepEqual(await h.until(next.id, over),
    { id: next.id, state: 'failed', message: 'Codex 登录失败：API key login is disabled. Use ChatGPT login instead。' });
  assert.equal(codexAccount(h.state).key, 'default');
});

test('a cancel and a timeout end the sign-in and its process', T, async t => {
  const h = await setup(t);
  const { id } = await h.start();
  await h.until(id, coded);
  assert.deepEqual(await h.act({ action: 'cancel', id }), { id, state: 'cancelled', message: '已取消 Codex 登录。' });
  const late = await setup(t, { timeoutMs: 1500 });
  const { id: slow } = await late.start();
  assert.deepEqual(await late.until(slow, over), { id: slow, state: 'failed', message: 'Codex 登录超时。' });
  while (late.accounts.busy) await delay(10);
  for (const { processes } of [h, late]) assert.deepEqual(await processes(), [false]);
  assert.equal(codexAccount(h.state).key, 'default');
});

test('a login made in a terminal is read as it is; what cannot be read is unknown, and no Codex is no login', T, async t => {
  const h = await setup(t);
  await mkdir(join(h.home, '.codex'));
  const auth = (account: unknown) => writeFile(join(h.home, '.codex', 'auth.json'), JSON.stringify(account));
  for (const [account, expected] of [
    [{ type: 'chatgpt', email: null, planType: 'unknown' }, { credential: 'login' }],
    [{ type: 'chatgpt', email: 'a@example.com', planType: 'new_plan' }, { credential: 'login', detail: 'a@example.com · new_plan' }],
    [{ type: 'amazonBedrock' }, { credential: 'other' }],
  ] as const) {
    await auth(account);
    assert.deepEqual(await h.list(), [{ id: 'default', state: 'signed-in', ...expected }]);
  }
  await h.set('mode', 'broken');
  assert.deepEqual(await h.list(), [{ id: 'default', state: 'unknown', reason: '无法读取 Codex 账号状态。' }]);
  const none = createHarnessAccounts(accountProviders(() => undefined, h.state), () => true);
  later(t, () => none.close());
  assert.deepEqual(await none.list('codex'), { accounts: [{ id: 'default', state: 'unavailable', reason: '主机未找到可用的 Codex。' }] });
  for (const action of ['start', 'sign-out']) await assert.rejects(none.act('codex', 'owner', { action }), { httpStatus: 503 });
});

test('after a sign-in or a sign-out, an open session\'s next message starts a new process and says so', T, async t => {
  const h = await setup(t);
  const store = new SessionStore(h.state);
  const { id } = store.create('codex', h.home);
  const host = new SessionHost(store, store.sessions.get(id)!, createCodexAdapter(() => h.binary, h.state, () => true), h.home);
  later(t, () => host.close());
  const say = async (text: string) => {
    await host.prompt(text);
    return (await h.log()).flatMap(({ method }) => method?.startsWith('thread/') ? method : []);
  };
  const notes = () => store.history(id, 100).messages.flatMap(row => {
    const { source, content } = row as { source?: string; content?: { text: string }[] };
    return source === 'account' ? content![0]!.text : [];
  });
  assert.deepEqual([await say('one'), await say('two')], [['thread/start'], ['thread/start']]);
  const signIn = await h.start();
  await h.act({ action: 'input', id: signIn.id, input: key });
  assert.equal((await h.until(signIn.id, over)).state, 'done');
  const resumed = ['thread/start', 'thread/resume'];
  assert.deepEqual([await say('three'), await say('four'), notes()], [resumed, resumed, ['已改用「新的登录」']]);
  const { accounts } = await h.act({ action: 'sign-out' }) as HarnessAccounts;
  assert.deepEqual(accounts, [{ id: 'default', state: 'signed-out' }]);
  assert.equal(existsSync(join(h.home, '.codex', 'auth.json')), false);
  assert.deepEqual(await say('five'), [...resumed, 'thread/resume']);
});
