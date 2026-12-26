// carries: apps/station/src/station.ts packages/session/src/harness/account/*.ts
// Several Claude Code accounts over the host's routes: what a page, a paired phone and a step's agent can do with them.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AccountEntry } from '@polyforge/contract';
import { accountsPath, claudeStation, signInPath } from './claude-station.ts';

const T = { timeout: 60_000 };
const used = ({ accounts, gateway }: { accounts: AccountEntry[]; gateway?: { id: string; inUse?: true } }) =>
  [...accounts, gateway].filter(row => row?.inUse).map(row => row!.id);

test('an account is added, signed in, enabled, renamed, signed out and removed by its id; the gateway stays as it was saved', T, async t => {
  const spoken: string[] = [];
  for (const level of ['log', 'info', 'warn', 'error'] as const) t.mock.method(console, level, (...values: unknown[]) => { spoken.push(values.join(' ')); });
  const h = await claudeStation(t);
  const replies: string[] = [];
  const act = async (body: object) => {
    const reply = await h.api(signInPath, body);
    assert.equal(reply.status, 200, reply.raw);
    replies.push(reply.raw);
    return reply.body;
  };
  const before = await h.ok(accountsPath);
  assert.deepEqual(used(before), ['gateway']);
  assert.equal(before.gateway.name, '公司网关');
  const b: string = (await act({ action: 'add', name: 'B' })).accounts.at(-1).id;
  const refused = await h.api(signInPath, { action: 'enable', account: b });
  assert.deepEqual([refused.status, refused.body.error], [409, '此账号还没有登录。']);
  assert.deepEqual(used(await h.ok(accountsPath)), ['gateway'], 'a refusal keeps the choice');

  const { id } = await act({ action: 'start', account: b });
  const until = async (met: (login: { state: string; input?: true }) => boolean) => {
    for (const end = Date.now() + 20_000; ;) {
      const login = await h.api(`${signInPath}?id=${id}`);
      replies.push(login.raw);
      if (met(login.body)) return;
      assert.ok(Date.now() < end, login.raw);
    }
  };
  await until(login => login.input === true);
  await act({ action: 'input', id, input: 'fixture-code' });
  await until(login => login.state === 'done');
  assert.deepEqual(used(await h.ok(accountsPath)), ['gateway'], 'a sign-in enables nothing');
  assert.deepEqual(used(await act({ action: 'enable', account: b })), [b]);
  assert.equal((await h.api(signInPath, { action: 'sign-out', account: b })).status, 409);
  assert.equal((await act({ action: 'rename', account: b, name: '工作' })).accounts.at(-1).name, '工作');
  assert.deepEqual(used(await act({ action: 'enable', account: 'gateway' })), ['gateway']);
  assert.ok(h.settingsKept());
  assert.equal((await act({ action: 'sign-out', account: b })).accounts.at(-1).state, 'signed-out');
  assert.equal((await act({ action: 'remove', account: b })).accounts.length, 1);
  assert.equal((await h.api(signInPath, { action: 'enable', account: b })).status, 404);
  assert.ok(h.settingsKept());
  assert.doesNotMatch([...replies, ...spoken, ...h.logged].join('\n'), /fixture-|login of|example\.invalid|claude-accounts/);
});

test('a gateway without its key cannot be enabled, and the account in use stays', T, async t => {
  const h = await claudeStation(t);
  await h.act({ action: 'enable', account: 'default' });
  writeFileSync(join(h.home, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gateway.example.com' },
    polyforgeConnection: { name: '公司网关', address: 'https://gateway.example.com' } }));
  const refused = await h.api(signInPath, { action: 'enable', account: 'gateway' });
  assert.deepEqual([refused.status, refused.body.error], [409, '还没有可用的网关，请先保存它的地址和密钥。']);
  assert.deepEqual(used(await h.ok(accountsPath)), ['default']);
});

test('a paired phone may do what the page may; a step\'s agent, which holds a token of its own, nothing', T, async t => {
  const h = await claudeStation(t);
  const { url } = await h.ok('/api/devices/pairing', {});
  const phone = { cookie: (await h.api('/api/devices/claim', { ticket: String(url).split('#v1.')[1], name: 'fixture', platform: 'android' }, {})).cookie };
  const added = await h.api(signInPath, { action: 'add', name: 'B' }, phone);
  assert.equal(added.status, 200, added.raw);
  const b: string = added.body.accounts.at(-1).id;
  writeFileSync(join(h.dir(b), '.credentials.json'), 'login of B');
  assert.deepEqual(used((await h.api(signInPath, { action: 'enable', account: b }, phone)).body), [b]);
  const step = { authorization: 'Bearer pfst_fixture' };
  assert.equal((await h.api(accountsPath, undefined, step)).status, 401);
  for (const body of [{ action: 'add', name: 'C' }, { action: 'enable', account: 'default' }, { action: 'rename', account: b, name: 'C' },
    { action: 'sign-out', account: 'default' }, { action: 'remove', account: b }, { action: 'start', account: b }]) {
    assert.equal((await h.api(signInPath, body, step)).status, 401, body.action);
  }
  const { accounts } = await h.ok(accountsPath);
  assert.deepEqual([used({ accounts }), accounts.length, accounts.at(-1).name], [[b], 2, 'B']);
});
