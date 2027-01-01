// carries: packages/session/src/host*.ts packages/session/src/codex-account.ts packages/session/src/codex-rpc.ts packages/session/src/adapters/codex.ts packages/session/src/harness/account/codex.ts packages/session/src/harness/quota/codex.ts packages/session/src/task/dispatch.ts
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { AccountAction, HarnessAccounts, SignInAction, SignInStatus } from '@polyforge/contract';
import { createCodexAdapter, createPiAdapter, sessions } from '@polyforge/session/host';
import { later } from '../../../test/fixtures/teardown.ts';
import { accountProviders, createHarnessAccounts } from '../src/harness/account/index.ts';
import { SessionHost } from '../src/host.ts';
import { claudeHome } from './fixtures/claude-home.ts';

const T = { timeout: 60_000 };
const user = { kind: 'user' };
type Row = { pid: number; method?: string; argv?: string[]; codexHome: string | null; sqliteHome: string | null; signIn: string | null; params: any };

function host(t: TestContext) {
  const { root, home, state } = claudeHome(t);
  const [workspace, binary, main] = [join(root, 'work'), join(root, 'codex.mjs'), join(home, '.codex')];
  for (const dir of [workspace, state, main]) mkdirSync(dir, { recursive: true });
  copyFileSync(new URL('./fixtures/codex-app-server.mjs', import.meta.url), binary);
  writeFileSync(join(main, 'auth.json'), '{"OPENAI_API_KEY":"A"}');
  const providers = accountProviders(() => binary, state);
  const accounts = createHarnessAccounts(providers, () => true);
  later(t, () => accounts.close());
  const codex = createCodexAdapter(() => binary, state, () => true), pi = createPiAdapter();
  const service = sessions({ state, workspace, adapters: { pi, claude: pi, codex }, limits: { stallWindowMs: -1, stepTimeoutMs: 0 }, publish() {} });
  later(t, () => Promise.all([...service.hosts.keys()].map(id => service.close(id))));
  const act = (body: AccountAction | SignInAction) => accounts.act('codex', 'owner', body);
  const rows = (): Row[] => existsSync(`${binary}.jsonl`) ? readFileSync(`${binary}.jsonl`, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const until = async (what: string, met: () => boolean) => {
    for (const end = Date.now() + 20_000; !met(); await delay(5)) assert.ok(Date.now() < end, `${what}: ${JSON.stringify(rows())}`);
  };
  const signIn = async (account: string, input: string) => {
    const { id } = await act({ action: 'start', way: 'key', account }) as SignInStatus;
    await act({ action: 'input', id, input });
    await until('the sign-in', () => accounts.signIn('codex', 'owner', id).state === 'done');
  };
  /** Every process that opened a conversation, with what it was sent. */
  const runs = () => rows().filter(row => row.argv).flatMap(({ pid, signIn, codexHome, sqliteHome }) => {
    const calls = rows().filter(row => row.pid === pid && ['thread/start', 'thread/resume', 'turn/start'].includes(row.method!))
      .map(({ method, params }) => method === 'turn/start' ? params.input[0].text : params.threadId ? `resume ${params.threadId}` : 'start');
    return calls.length ? [{ signIn, codexHome, sqliteHome, calls }] : [];
  });
  return {
    home: main, state, binary, workspace, service, codex, quota: providers.codex.quota!, act, rows, runs, until, signIn,
    list: async () => (await accounts.list('codex')).accounts,
    use: (account: string) => act({ action: 'enable', account }),
    async add(name: string, login = name) {
      const { id } = (await act({ action: 'add', name }) as HarnessAccounts).accounts.at(-1)!;
      await signIn(id, login);
      return id;
    },
    dir: (id: string) => join(main, `polyforge-${id}`),
    open: async (profile?: { kind: 'step'; env: Record<string, string> }) => (await service.start(user, { harness: 'codex', cwd: workspace, ...(profile && { profile }) })).id,
    say: (id: string, text: string) => service.turn(user, { id, text, source: 'user' }),
    page: (id: string) => service.store.history(id, 100).messages.flatMap(message => {
      const { role, source, content } = message as { role: string; source?: string; content?: { text: string }[] };
      return content ? [[source ?? role, content[0]!.text]] : [];
    }),
    tell: (name: 'go' | 'refuse', text = '') => writeFileSync(`${binary}.${name}`, text),
  };
}
const notes = (page: string[][]) => page.filter(([role]) => role === 'account').map(([, text]) => text);
const calls = (runs: ReturnType<ReturnType<typeof host>['runs']>) => runs.map(({ signIn, calls }) => [signIn, ...calls]);

test('a sign-in to a new account changes nothing in use; enabled, a running turn ends on the old one and the next message goes on in the same thread', T, async t => {
  const h = host(t);
  const id = await h.open();
  const running = h.say(id, 'hold');
  await h.until('the prompt', () => h.rows().some(row => row.method === 'turn/start'));
  const b = await h.add('B');
  assert.deepEqual((await h.list()).map(({ id, name, organization, inUse, can }) => [id, name, organization, inUse, can]),
    [['default', '默认账号', 'Team of A', true, ['rename']], [b, 'B', 'Team of B', undefined, ['enable', 'rename', 'sign-out', 'remove']]]);
  h.tell('go');
  await running;
  await h.say(id, 'still');
  await h.use(b);
  assert.equal(h.runs().length, 1, 'nobody wrote, nothing started');
  await h.say(id, 'next');
  await h.say(id, 'again');
  await h.use('default');
  await h.say(id, 'back');
  assert.deepEqual(calls(h.runs()), [['A', 'start', 'hold', 'still'], ['B', 'resume main', 'next', 'again'], ['A', 'resume main', 'back']]);
  assert.deepEqual(h.runs().map(({ codexHome, sqliteHome }) => [codexHome, sqliteHome]), [[null, null], [h.dir(b), h.home], [null, null]]);
  assert.deepEqual(h.page(id), [['user', 'hold'], ['assistant', 'held'], ['user', 'still'], ['assistant', 'heard still'], ['account', '已改用「B」'], ['user', 'next'],
    ['assistant', 'heard next'], ['user', 'again'], ['assistant', 'heard again'], ['account', '已改用「默认账号」'], ['user', 'back'], ['assistant', 'heard back']]);
});

test('an account signed in to again starts a new process, also when another was used between', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  const id = await h.open(), idle = await h.open();
  await h.say(id, 'one');
  await h.say(idle, 'one');
  await h.signIn('default', 'A2');
  await h.say(id, 'two');
  await h.use(b);
  await h.signIn('default', 'A3');
  await h.use('default');
  await h.say(id, 'three');
  await h.say(idle, 'two');
  assert.deepEqual(calls(h.runs()), [['A', 'start', 'one'], ['A', 'start', 'one'], ['A2', 'resume main', 'two'], ['A3', 'resume main', 'three'], ['A3', 'resume main', 'two']]);
  assert.deepEqual(notes(h.page(idle)), ['已改用「默认账号」']);
});

test('a message sent while a background command runs stays on the old account and says why; the one after its end goes to the new', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  const id = await h.open();
  await h.say(id, 'background 1500');
  await h.use(b);
  await h.say(id, 'meanwhile');
  await h.until('the end of the command', () => !h.service.hosts.get(id)!.backgroundRunning && !h.service.busy(id));
  await h.say(id, 'after');
  assert.deepEqual(calls(h.runs()).map(([signIn, ...sent]) => [signIn, sent.filter(text => !text.startsWith('Background'))]),
    [['A', ['start', 'background 1500', 'meanwhile']], ['B', ['resume main', 'after']]]);
  assert.deepEqual(notes(h.page(id)), ['后台任务还在运行，这条先用原来的账号', '已改用「B」']);
});

test('an account that cannot go on: the switch is said, then Codex\'s own words; the message is not sent again, and the former account goes on', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  const id = await h.open();
  await h.say(id, 'one');
  h.tell('refuse', 'B');
  await h.use(b);
  await h.say(id, 'two').catch(() => {});
  assert.deepEqual(h.page(id).slice(2).map(([role]) => role), ['account', 'user', 'error']);
  assert.match(h.page(id).at(-1)![1]!, /The encrypted content rs_1 could not be verified/);
  await h.use('default');
  await h.say(id, 'three');
  assert.deepEqual(calls(h.runs()), [['A', 'start', 'one'], ['B', 'resume main', 'two'], ['A', 'resume main', 'three']]);
  assert.equal(h.page(id).at(-1)![1], 'heard three');
});

test('a ticket butler changes as a session does', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  const meta = h.service.store.create('codex', h.workspace, undefined, { kind: 'butler', butler: { cell: 'main', project: 'demo', wi: 'wi_a', generation: 1 } });
  const butler = new SessionHost(h.service.store, meta, h.codex, h.workspace);
  later(t, () => butler.close());
  await butler.prompt('one');
  await h.use(b);
  await butler.prompt('two');
  assert.deepEqual(h.runs(), [{ signIn: 'A', codexHome: null, sqliteHome: null, calls: ['start', 'one'] },
    { signIn: 'B', codexHome: h.dir(b), sqliteHome: h.home, calls: ['resume main', 'two'] }]);
  assert.deepEqual(notes(h.page(meta.id)), ['已改用「B」']);
});

test('steps and tasks take the sign-in of the account in use into the host\'s own directory, and never the user\'s database', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  const own = join(h.state, 'codex-step');
  const id = await h.open({ kind: 'step', env: {} });
  const link = () => readlinkSync(join(own, 'auth.json'));
  await h.say(id, 'one');
  assert.equal(link(), join(h.home, 'auth.json'));
  await h.use(b);
  await h.say(id, 'two');
  assert.deepEqual([link(), readlinkSync(join(own, 'auth.lock'))], ['auth.json', 'auth.lock'].map(name => join(h.dir(b), name)));
  await h.service.tasks.run(user, { harness: 'codex', cwd: h.workspace, env: {}, text: 'task', maxTokens: 10_000 });
  await h.use('default');
  await h.service.tasks.run(user, { harness: 'codex', cwd: h.workspace, env: {}, text: 'task', maxTokens: 10_000 });
  assert.deepEqual(calls(h.runs()), [['A', 'start', 'one'], ['B', 'resume main', 'two'], ['B', 'start', 'task'], ['A', 'start', 'task']]);
  for (const { codexHome, sqliteHome } of h.runs()) assert.deepEqual([codexHome, sqliteHome], [own, null]);
});

test('quota, models and a sign-out are each account\'s own', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  const label = async (id: string) => (await h.quota.read({ id, state: 'signed-in', credential: 'login' }, { signal: new AbortController().signal, known: false }))![0]!.label;
  assert.deepEqual([await label('default'), await label(b)], ['5 小时 A', '5 小时 B']);
  const id = await h.open();
  const models = async () => (await h.service.hosts.get(id)!.harnessOptions(true, () => {}) as { catalog?: { models: { name: string }[] } }).catalog?.models[0]?.name;
  const seen = [await models()];
  await h.use(b);
  assert.deepEqual([...seen, await models()], ['A', 'B']);
  await h.use('default');
  await h.act({ action: 'sign-out', account: b });
  assert.deepEqual((await h.list()).map(({ state }) => state), ['signed-in', 'signed-out']);
  rmSync(join(h.home, 'auth.json'));
  assert.deepEqual((await h.list()).map(({ state }) => state), ['signed-out', 'signed-out']);
});
