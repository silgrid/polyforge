// carries: packages/session/src/harness/account/*.ts packages/session/src/claude-account.ts packages/settings/src/model-connections.ts
// Several Claude Code accounts beside a gateway or a sign-in written by hand: which one is in use, and what each can do.
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { AccountAction, HarnessAccounts, SignInAction, SignInStatus } from '@polyforge/contract';
import { claudeAccount } from '../src/claude-account.ts';
import { accountProviders, createHarnessAccounts } from '../src/harness/account/index.ts';
import { later } from '../../../test/fixtures/teardown.ts';
import { claudeHome, gatewaySettings } from './fixtures/claude-home.ts';

const T = { timeout: 60_000 };
const link = `https://claude.ai/oauth/authorize?z-${'aB3_-'.repeat(8)}xyz`;

/** A Claude Code by its own order: a token or key in `--settings`, settings.json or the environment, then its directory's login. */
const command = (log: string) => `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2), own = args[0] === '--settings';
const dir = process.env.CLAUDE_CONFIG_DIR ?? join(process.env.HOME, '.claude'), login = join(dir, '.credentials.json');
appendFileSync(${JSON.stringify(log)}, JSON.stringify([args.slice(own ? 2 : 0).join(' '), own, process.env.CLAUDE_CONFIG_DIR ?? '']) + '\\n');
const settings = join(dir, 'settings.json');
const env = { ...process.env, ...(existsSync(settings) && JSON.parse(readFileSync(settings, 'utf8')).env), ...(own && JSON.parse(args[1]).env) };
switch (args.at(-1)) {
  case 'status': {
    const authMethod = env.ANTHROPIC_AUTH_TOKEN || env.CLAUDE_CODE_OAUTH_TOKEN ? 'oauth_token' : env.ANTHROPIC_API_KEY ? 'api_key'
      : existsSync(login) ? 'claude.ai' : 'none';
    console.log(JSON.stringify({ loggedIn: authMethod !== 'none', authMethod }));
    process.exitCode = authMethod === 'none' ? 1 : 0;
    break;
  }
  case 'logout': rmSync(login, { force: true }); break;
  case 'login':
    console.log(existsSync(join(dir, 'odd')) ? 'https://claude.ai/elsewhere' : '${link}');
    createInterface({ input: process.stdin }).once('line', () => { writeFileSync(login, 'a login'); process.exit(0); });
}
`;

function host(t: TestContext) {
  const home = claudeHome(t);
  const { root, state, claude } = home;
  const binary = join(root, 'claude.mjs'), log = join(root, 'calls');
  writeFileSync(binary, command(log), { mode: 0o700 });
  const open = () => {
    const accounts = createHarnessAccounts(accountProviders(() => binary, state), () => true);
    later(t, () => accounts.close());
    return accounts;
  };
  let accounts = open();
  /** Every answer has one account in use, whatever happened. */
  const one = (rows: HarnessAccounts) => {
    assert.equal([...rows.accounts, rows.gateway].filter(row => row?.inUse).length, 1, JSON.stringify(rows));
    return rows;
  };
  const act = async (body: AccountAction | SignInAction) => one(await accounts.act('claude', 'owner', body) as HarnessAccounts);
  const read = async () => one(await accounts.list('claude'));
  return {
    ...home, act, read,
    start: async (account?: string) => await accounts.act('claude', 'owner', { action: 'start', ...(account && { account }) }) as SignInStatus,
    until: async (id: string, met: (status: SignInStatus) => boolean) => {
      for (const end = Date.now() + 20_000; ; await delay(20)) {
        const status = accounts.signIn('claude', 'owner', id);
        if (met(status)) return status;
        assert.ok(Date.now() < end, JSON.stringify(status));
      }
    },
    code: (id: string) => accounts.act('claude', 'owner', { action: 'input', id, input: 'fixture-code' }),
    add: async (name: string) => (await act({ action: 'add', name })).accounts.at(-1)!.id,
    dir: (id: string) => id === 'default' ? claude : join(state, 'claude-accounts', id, '.claude'),
    login(id: string) { writeFileSync(join(this.dir(id), '.credentials.json'), 'a login'); },
    used: async () => { const rows = await read(); return [...rows.accounts, rows.gateway].find(row => row?.inUse)!.id; },
    row: async (id: string) => { const rows = await read(); return [...rows.accounts, rows.gateway].find(row => row?.id === id); },
    restart: async () => { await accounts.close(); accounts = open(); },
    calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as [string, boolean, string]) : [],
  };
}

test('a new account signs in for itself, is used once enabled, and stays so over a restart', T, async t => {
  const h = host(t);
  h.login('default');
  assert.deepEqual(await h.read(), { accounts: [{ id: 'default', name: '默认账号', state: 'signed-in', credential: 'login', detail: 'claude.ai',
    inUse: true, can: ['rename'] }] });
  const b = await h.add('  工作 ');
  assert.deepEqual(await h.row(b), { id: b, name: '工作', state: 'signed-out', detail: 'none', can: ['rename', 'remove'] });
  await assert.rejects(h.act({ action: 'enable', account: b }), { httpStatus: 409, message: /还没有登录/ });
  const { id } = await h.start(b);
  await h.until(id, ({ input }) => input === true);
  await assert.rejects(h.start('default'), { httpStatus: 409 }, 'one sign-in at a time, and this one is not the other account\'s');
  await h.code(id);
  await h.until(id, ({ state }) => state === 'done');
  assert.ok(existsSync(join(h.dir(b), '.credentials.json')));
  assert.deepEqual((await h.row(b))?.can, ['enable', 'rename', 'sign-out', 'remove']);
  assert.equal(await h.used(), 'default', 'a sign-in enables nothing');
  assert.equal(claudeAccount(h.state).key, 'gateway', 'and a launch stays as it was');
  await h.act({ action: 'enable', account: b });
  await h.act({ action: 'enable', account: b });
  await h.restart();
  assert.equal(await h.used(), b);
  assert.deepEqual([claudeAccount(h.state).key, claudeAccount(h.state).name], [b, '工作']);
});

test('the account in use is neither signed out nor removed, the default one never removed; a removal takes nothing with it', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  h.login('default');
  h.login(b);
  await h.act({ action: 'enable', account: b });
  for (const action of ['sign-out', 'remove'] as const) {
    await assert.rejects(h.act({ action, account: b }), { httpStatus: 409, message: /正在使用/ });
  }
  await assert.rejects(h.act({ action: 'remove', account: 'default' }), { httpStatus: 409, message: /默认账号不能移除/ });
  await h.act({ action: 'enable', account: 'default' });
  assert.deepEqual(claudeAccount(h.state).key, 'default');
  await h.act({ action: 'sign-out', account: b });
  assert.deepEqual((await h.read()).accounts.map(({ state }) => state), ['signed-in', 'signed-out']);
  assert.deepEqual(h.calls().filter(([name]) => name === 'auth logout'), [['auth logout', true, h.dir(b)]]);
  h.login(b);
  writeFileSync(join(h.claude, 'projects', 'shared.jsonl'), 'kept');
  assert.deepEqual((await h.act({ action: 'remove', account: b })).accounts.map(({ id }) => id), ['default']);
  assert.ok(existsSync(join(h.dir(b), '.credentials.json')));
  assert.ok(existsSync(join(h.claude, 'projects', 'shared.jsonl')));
  await assert.rejects(h.act({ action: 'enable', account: b }), { httpStatus: 404 });
});

test('removing an account ends the sign-in to it, and another can sign in at once', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  const { id } = await h.start(b);
  await h.until(id, ({ input }) => input === true);
  await h.act({ action: 'remove', account: b });
  const { id: next, state } = await h.start('default');
  assert.equal(state, 'running');
  await h.until(next, ({ input }) => input === true);
});

test('a saved gateway is used until an account is picked, needs its key, and once removed nothing is picked', T, async t => {
  const h = host(t);
  h.login('default');
  h.settings(gatewaySettings('公司网关', ''));
  assert.equal(await h.used(), 'default', 'without its key Claude Code runs on the login');
  h.settings(gatewaySettings());
  assert.deepEqual((await h.read()).gateway, { id: 'gateway', name: '公司网关', inUse: true, can: [] });
  assert.deepEqual((await h.row('default'))?.can, ['enable', 'rename', 'sign-out'], 'its login is read beside the gateway');
  await h.act({ action: 'enable', account: 'default' });
  h.settings(gatewaySettings('公司网关', ''));
  assert.deepEqual((await h.read()).gateway?.can, []);
  await assert.rejects(h.act({ action: 'enable', account: 'gateway' }), { httpStatus: 409, message: /网关/ });
  assert.equal(await h.used(), 'default');
  h.settings(gatewaySettings());
  await h.act({ action: 'enable', account: 'gateway' });
  assert.equal(await h.used(), 'gateway');
  assert.deepEqual([claudeAccount(h.state).key, claudeAccount(h.state).name, claudeAccount(h.state).settings], ['gateway', '公司网关', undefined]);
  await assert.rejects(h.act({ action: 'rename', account: 'gateway', name: 'x' }), { httpStatus: 404 });
  h.settings({});
  assert.deepEqual([await h.used(), (await h.read()).gateway, claudeAccount(h.state).settings], ['default', undefined, undefined]);
});

for (const [where, put] of Object.entries({
  'the settings file': (h: ReturnType<typeof host>) => h.settings({ env: { ANTHROPIC_API_KEY: 'fixture-key' } }),
  'the host\'s environment': (_h: ReturnType<typeof host>, t: TestContext) => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fixture-token';
    later(t, () => { delete process.env.CLAUDE_CODE_OAUTH_TOKEN; });
  },
})) {
  test(`a sign-in written by hand in ${where} is a row of its own, to go back to`, T, async t => {
    const h = host(t);
    put(h, t);
    const row = { id: 'gateway', name: '现有配置', manual: true };
    assert.deepEqual((await h.read()).gateway, { ...row, inUse: true, can: [] });
    const b = await h.add('B');
    h.login(b);
    assert.deepEqual((await h.act({ action: 'enable', account: b })).gateway, { ...row, can: ['enable'] });
    await h.act({ action: 'enable', account: 'gateway' });
    assert.equal(await h.used(), 'gateway');
    assert.deepEqual([claudeAccount(h.state).key, claudeAccount(h.state).settings], ['gateway', undefined]);
  });
}

test('an account keeps its id under another name, and a name is one to 60 characters', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  await h.act({ action: 'rename', account: b, name: '个人' });
  assert.deepEqual((await h.act({ action: 'rename', account: 'default', name: '公司' })).accounts.map(({ id, name }) => [id, name]),
    [['default', '公司'], [b, '个人']]);
  for (const name of ['', '  ', 'x'.repeat(61)]) {
    await assert.rejects(h.act({ action: 'add', name }), { httpStatus: 400 });
    await assert.rejects(h.act({ action: 'rename', account: b, name }), { httpStatus: 400 });
  }
  for (const body of [{ action: 'rename', account: 'gone', name: 'x' }, { action: 'start', account: 'gone' }, { action: 'sign-out', account: 'toString' }] as const) {
    await assert.rejects(h.act(body), { httpStatus: 404 });
  }
});

test('a sign-in that shows no known link points to the terminal only for the default account, where that would sign in', T, async t => {
  const h = host(t);
  const b = await h.add('B');
  for (const [account, message] of [['default', '不认识 Claude Code 给出的登录链接。请在主机的终端里运行 claude auth login 登录。'],
    [b, '不认识 Claude Code 给出的登录链接。']] as const) {
    appendFileSync(join(h.dir(account), 'odd'), '');
    const { id } = await h.start(account);
    assert.equal((await h.until(id, ({ state }) => state === 'failed')).message, message);
    await h.restart();
  }
});
