// carries: packages/session/src/harness/account/*.ts packages/contract/src/candidate.ts packages/contract/src/harness-account.ts
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { AccountEntry, HarnessAccounts, SignInStatus } from '@polyforge/contract';
import { candidateHarnesses, harnessFacts } from '@polyforge/contract';
import { accountProviders, createHarnessAccounts, type AccountProvider, type SignInReport } from '../src/harness/account/index.ts';
import { later } from '../../../test/fixtures/teardown.ts';
import { claudeHome } from './fixtures/claude-home.ts';

const T = { timeout: 30_000 };
const link = 'https://device.example.test/activate';
const code = 'WDJB-MJHT';

function deviceCodeHarness() {
  const state = { signedIn: false, reads: 0, stops: 0, report: undefined as SignInReport | undefined };
  const provider: AccountProvider = {
    name: 'Fixture',
    async read(): Promise<AccountEntry[]> {
      state.reads++;
      return [{ id: 'default', state: state.signedIn ? 'signed-in' : 'signed-out', ...(state.signedIn && { credential: 'login' as const }) }];
    },
    signIn(report) {
      state.report = report;
      return { input: () => assert.fail('no text was asked for'), stop: () => { state.stops++; report.ended(false); } };
    },
  };
  return { state, provider };
}

const start = async (accounts: ReturnType<typeof createHarnessAccounts>, owner = 'owner') =>
  await accounts.act('fixture', owner, { action: 'start' }) as SignInStatus;

test('a harness that signs in with a device code works with nothing but its own provider', T, async () => {
  const { state, provider } = deviceCodeHarness();
  const accounts = createHarnessAccounts({ fixture: provider }, () => true);
  assert.deepEqual(await accounts.list('fixture'), { accounts: [{ id: 'default', state: 'signed-out' }] });
  const { id, ...started } = await start(accounts);
  assert.deepEqual(started, { state: 'running', message: '正在启动 Fixture 登录…' });
  assert.equal(accounts.busy, true);
  state.report!.prompt({ link, code });
  assert.deepEqual(accounts.signIn('fixture', 'owner', id),
    { id, state: 'running', message: '请打开 Fixture 官方链接，在网页上输入设备码。', link, code });
  await assert.rejects(accounts.act('fixture', 'owner', { action: 'input', id, input: 'text' }), { httpStatus: 409 });
  state.signedIn = true;
  state.report!.ended(true);
  assert.deepEqual(accounts.signIn('fixture', 'owner', id), { id, state: 'done', message: 'Fixture 登录完成。' });
  assert.equal(accounts.busy, false);
  assert.deepEqual(await accounts.list('fixture'), { accounts: [{ id: 'default', state: 'signed-in', credential: 'login' }] });
  await assert.rejects(accounts.act('fixture', 'owner', { action: 'sign-out' }), { httpStatus: 400 });
  await assert.rejects(accounts.list('elsewhere'), { httpStatus: 404 });
  await accounts.close();
});

test('a sign-in is its starter\'s alone, ends with the starter\'s login, and nothing starts once the host shuts down', T, async () => {
  const { state, provider } = deviceCodeHarness();
  let active = true;
  const accounts = createHarnessAccounts({ fixture: provider }, () => active);
  const { id } = await start(accounts);
  assert.throws(() => accounts.signIn('fixture', 'other', id), { httpStatus: 404 });
  await assert.rejects(start(accounts, 'other'), { httpStatus: 409 });
  active = false;
  accounts.revokeInactive();
  assert.equal(state.stops, 1);
  active = true;
  assert.throws(() => accounts.signIn('fixture', 'owner', id), { httpStatus: 404 });
  await start(accounts);
  await accounts.close();
  assert.equal(state.stops, 2);
  const { reads } = state;
  assert.deepEqual(await accounts.list('fixture'),
    { accounts: [{ id: 'default', state: 'unavailable', reason: '主机未找到可用的 Fixture。' }] });
  assert.equal(state.reads, reads);
  await assert.rejects(start(accounts), { httpStatus: 503 });
});

test('a sign-in takes four inputs at most, and one sign-out runs at a time', T, async () => {
  const inputs: string[] = [];
  const signedOut = Promise.withResolvers<void>();
  const accounts = createHarnessAccounts({ fixture: { name: 'Fixture',
    read: async () => [{ id: 'default', state: 'signed-out' }],
    signIn: report => {
      queueMicrotask(() => report.prompt({ link, input: true }));
      return { input: text => { inputs.push(text); return true; }, stop: () => report.ended(false) };
    },
    signOut: () => signedOut.promise } }, () => true);
  const { id } = await start(accounts);
  for (let at = 0; at < 4; at++) await accounts.act('fixture', 'owner', { action: 'input', id, input: '' });
  await assert.rejects(accounts.act('fixture', 'owner', { action: 'input', id, input: 'late' }), { httpStatus: 409 });
  assert.deepEqual(inputs, ['', '', '', '']);
  await assert.rejects(accounts.act('fixture', 'owner', { action: 'sign-out' }), { httpStatus: 409 });
  await accounts.act('fixture', 'owner', { action: 'cancel', id });
  const first = accounts.act('fixture', 'owner', { action: 'sign-out' }) as Promise<HarnessAccounts>;
  await assert.rejects(accounts.act('fixture', 'owner', { action: 'sign-out' }), { httpStatus: 409 });
  signedOut.resolve();
  assert.equal((await first).accounts[0]?.state, 'signed-out');
  await accounts.close();
});

test('a harness with one account has no others to name, add or switch to', T, async () => {
  const { state, provider } = deviceCodeHarness();
  const accounts = createHarnessAccounts({ fixture: provider }, () => true);
  for (const body of [{ action: 'add', name: 'B' }, { action: 'enable', account: 'default' }, { action: 'enable' }, { action: 'start', account: 'default' },
    { action: 'toString' }]) {
    await assert.rejects(accounts.act('fixture', 'owner', body), { httpStatus: 400 }, JSON.stringify(body));
  }
  assert.equal(state.report, undefined);
  assert.deepEqual(await accounts.list('fixture'), { accounts: [{ id: 'default', state: 'signed-out' }] });
  await accounts.close();
});

test('a sign-in goes the way asked for or the first, says which, and stays the same one when started again', T, async () => {
  const { state, provider } = deviceCodeHarness();
  const asked: unknown[] = [];
  const several: AccountProvider = { ...provider, ways: ['link', 'code'], signIn: (report, account, way) => { asked.push(way); return provider.signIn(report, account); } };
  const accounts = createHarnessAccounts({ fixture: several, plain: provider }, () => true);
  const go = (way?: string, harness = 'fixture') => accounts.act(harness, 'owner', { action: 'start', ...(way && { way }) }) as Promise<SignInStatus>;
  await assert.rejects(go('code', 'plain'), { httpStatus: 400 });
  await assert.rejects(go('key'), { httpStatus: 400 });
  assert.equal(state.report, undefined);
  const first = await go();
  assert.equal(first.way, 'link');
  assert.deepEqual(await go('code'), first, 'another way joins the one under way');
  await accounts.act('fixture', 'owner', { action: 'cancel', id: first.id });
  const second = await go('code');
  assert.deepEqual([second.way, second.id === first.id, asked], ['code', false, ['link', 'code']]);
  assert.equal('way' in await go(undefined, 'plain'), false);
  await accounts.close();
});

test('the contract says of each harness what its provider can do', () => {
  const providers: Record<string, AccountProvider> = accountProviders(() => undefined, '/nonexistent');
  for (const harness of candidateHarnesses) {
    const { account } = harnessFacts[harness];
    assert.equal(harness in providers, account !== false, harness);
    if (!account) continue;
    const { signOut, several, ways } = providers[harness]!;
    assert.deepEqual([signOut !== undefined, several !== undefined, ways], [account.signOut, account.several, account.ways], harness);
  }
  assert.deepEqual(Object.keys(providers).filter(harness => !(candidateHarnesses as readonly string[]).includes(harness)), []);
});

test('what every harness shares names none of them', async () => {
  const names = candidateHarnesses.flatMap(id => [id, harnessFacts[id].displayName, harnessFacts[id].command]);
  const named = new RegExp(`\\b(${[...new Set(names)].join('|')}|anthropic|gemini|deepseek)\\b`, 'i');
  assert.match('the Claude login', named);
  for (const file of ['index.ts', 'sign-in.ts', 'command-sign-in.ts']) {
    assert.doesNotMatch(await readFile(new URL(`../src/harness/account/${file}`, import.meta.url), 'utf8'), named, file);
  }
});

async function claudeLogin(t: TestContext, lines: string[], late = '') {
  const root = await mkdtemp(join(tmpdir(), 'pf-claude-link-'));
  later(t, () => rm(root, { recursive: true, force: true }));
  const claude = join(root, 'claude'), output = join(root, 'output');
  await writeFile(output, lines.map(line => `${line}\n`).join(''));
  await writeFile(claude, `#!/bin/sh\n[ "$1 $3 $4" = '--settings auth login' ] || exit 9\ncat '${output}'\nsleep 1\necho '${late}'\nexec sleep 30\n`, { mode: 0o700 });
  const accounts = createHarnessAccounts(accountProviders(() => claude, join(root, 'state')), () => true);
  later(t, () => accounts.close());
  const { id } = await accounts.act('claude', 'owner', { action: 'start' }) as SignInStatus;
  return async (settled: (status: SignInStatus) => boolean) => {
    for (const end = Date.now() + 20_000; ;) {
      const status = accounts.signIn('claude', 'owner', id);
      if (settled(status)) return status;
      assert.ok(Date.now() < end, JSON.stringify(status));
      await delay(20);
    }
  };
}
const short = `https://claude.ai/oauth/authorize?z-${'aB3_-'.repeat(8)}xyz`;

test('Claude Code\'s short sign-in link is official too, on Anthropic\'s own page alone and in that shape alone', T, async t => {
  const status = await claudeLogin(t, ['Opening browser to sign in…',
    short.replace('claude.ai/', 'claude.ai.example.test/'), short.replace('/oauth/', '/other/'), `${short}&next=elsewhere`, `${short}%2F`,
    short.replace('?z-', '?'), `\x1b]8;;${short}\x07${short}\x1b]8;;\x07`, 'Paste code here if prompted > ']);
  assert.equal((await status(({ link }) => link !== undefined)).link, short);
});

test('a link not known before the official one does not end the login later', T, async t => {
  const status = await claudeLogin(t, ['Help: https://docs.example.test/login'], short);
  await status(({ link }) => link !== undefined);
  await delay(5500);
  const { state, link: shown } = await status(() => true);
  assert.deepEqual([state, shown], ['running', short]);
});

test('a sign-in link of a shape not known ends the login and says where to sign in instead', T, async t => {
  const status = await claudeLogin(t, ['If the browser didn\'t open, visit:', 'https://claude.ai/oauth/authorize/v9/fixture-secret']);
  const { state, message, link: shown } = await status(({ state }) => state !== 'running');
  assert.deepEqual([state, message, shown], ['failed', '不认识 Claude Code 给出的登录链接。请在主机的终端里运行 claude auth login 登录。', undefined]);
});

test('Claude Code\'s own word for its login becomes the credential, and stays the account\'s detail', T, async t => {
  const { root, state } = claudeHome(t);
  const claude = join(root, 'claude');
  const answer = join(root, 'answer.json');
  await writeFile(claude, `#!/bin/sh\ncase "$*" in *'auth status') ;; *) exit 9 ;; esac\ncat '${answer}'\n`, { mode: 0o700 });
  const accounts = createHarnessAccounts(accountProviders(() => claude, state), () => true);
  later(t, () => accounts.close());
  for (const [authMethod, expected] of Object.entries({
    oauth_token: { credential: 'api-key', detail: 'oauth_token' }, 'claude.ai': { credential: 'login', detail: 'claude.ai' },
    api_key: { credential: 'api-key', detail: 'api_key' }, api_key_helper: { credential: 'api-key', detail: 'api_key_helper' },
    third_party: { credential: 'other', detail: 'third_party' }, none: { detail: 'none' }, toString: {}, 'fixture-secret': {},
  })) {
    await writeFile(answer, JSON.stringify({ loggedIn: true, authMethod }));
    const { state, credential, detail } = (await accounts.list('claude')).accounts[0]!;
    assert.deepEqual({ state, ...(credential && { credential }), ...(detail && { detail }) }, { state: 'signed-in', ...expected }, authMethod);
  }
  for (const whose of [{ email: 'a@example.com' }, { subscriptionType: 'max' }]) {
    await writeFile(answer, JSON.stringify({ loggedIn: true, authMethod: 'oauth_token', ...whose }));
    assert.equal((await accounts.list('claude')).accounts[0]!.credential, 'login', JSON.stringify(whose));
  }
  await writeFile(answer, JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'a@example.com', orgName: '研发组' }));
  assert.deepEqual((await accounts.list('claude')).accounts[0], { id: 'default', name: '默认账号', state: 'signed-in', credential: 'login',
    detail: 'claude.ai', organization: '研发组', inUse: true, can: ['rename'] });
});
