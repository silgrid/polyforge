// carries: packages/hub/src/users.ts apps/station/test/faces/accounts-projects-hub.ts apps/station/src/faces/accounts.ts
// 设置 › AIHub › 用户 (owner W:859): who each Cell's key is, an admin's list of the AIHub's users, a new user and a key
// issued to one, through the station's in-process pf against the fake AIHubs of projects-hub.ts.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { hubPages } from '../../src/faces/accounts.ts';
import { serveRoute } from '../data-routes.ts';
import { signedIn } from './accounts-page.ts';
import { projectsHub } from './accounts-projects-hub.ts';

const origin = new URL('https://station.test');
const api = '/api/settings/users';
const users = () => [
  { id: 'usr_admin', display_name: '管理员甲', email: 'admin@example.test', user_type: 'human', role: 'admin',
    api_tokens: [{ id: 'tok_a', name: 'laptop', created_at: '2026-11-01T00:00:00Z' }] },
  { id: 'usr_zhang', display_name: '张三', user_type: 'human', role: 'writer' },
  { id: 'usr_bot', display_name: 'build-bot', user_type: 'machine', role: 'writer' },
];
const hub = (me: string, extra: Record<string, unknown> = {}) => ({ me, users: users(), projects: [], ...extra });
const registryRows = (...rows: [string, string, string?][]) => rows.map(([profile, state, machine_id]) =>
  ({ profile, state, server: `https://${profile}.example.com:443`, ...(machine_id ? { machine_id } : {}) }));

async function fixture(t: TestContext, world: Record<string, any>) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pf-users-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'workspace');
  const tools = join(base, 'tools');
  await mkdir(root);
  await mkdir(tools);
  const hubs = projectsHub(tools, structuredClone(world));
  const served = await serveRoute(t, signedIn(hubPages(hubs.pf, root)));
  const post = (body: unknown, headers: Record<string, string> = { origin: origin.origin }) => served.raw(api, { method: 'POST', body, headers });
  return { ...served, hubs, post, get: (path: string) => served.raw(path) };
}

test('management views keep metadata, enforce origin and pass through AIHub refusals', async t => {
  const f = await fixture(t, { cells: registryRows(['public', 'serving', 'desktop'], ['team', 'serving', 'laptop']), hubs: {
    team: hub('usr_admin', { primary: 'desktop' }), public: hub('usr_zhang'),
  } });
  const view = (name: string, profile = 'team') => f.get(`${api}/list?profile=${profile}&view=${name}`);
  assert.deepEqual((await view('keys')).body.keys, [{ id: 'tok_a', user_id: 'usr_admin', project_id: null, revoked_at: null }]);
  assert.deepEqual((await view('machines')).body, { primary_machine_id: 'desktop', current: { id: 'laptop', hostname: hostname() },
    machines: [{ id: 'laptop', operator_id: 'usr_admin', stale: false }] });
  for (const [name, change] of [['keys', { action: 'revoke', id: 'tok_a' }], ['machines', { action: 'primary', machine: 'laptop' }]] as const) {
    assert.equal((await view(name, 'public')).status, 403);
    const before = f.hubs.calls().length;
    assert.equal((await f.post({ profile: 'team', ...change }, {})).status, 403);
    assert.equal(f.hubs.calls().length, before);
    const denied = await f.post({ profile: 'public', ...change });
    assert.deepEqual([denied.status, denied.body.outcome, denied.body.code], [403, 'refused', 'AUTH-403']);
    assert.deepEqual((await f.post({ profile: 'team', ...change })).body, { ok: true });
  }
  assert.equal((await view('machines')).body.primary_machine_id, 'laptop');
  assert.equal((await view('keys')).body.keys[0].revoked_at, '2026-01-02');
});

test('machine views use the machines refusal wording; user operations keep theirs', async t => {
  const f = await fixture(t, {
    cells: registryRows(['team', 'serving', 'laptop'], ['public', 'serving']),
    hubs: { team: hub('usr_admin', { primary: 'laptop' }), public: hub('usr_zhang') },
  });
  const denied = await f.get(`${api}/list?profile=public&view=machines`);
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error, '没有权限管理这个 AIHub 的主机。');
  assert.equal(denied.body.code, 'AUTH-403');
  assert.doesNotMatch(denied.body.error, /管理用户/);
  const primary = await f.post({ profile: 'public', action: 'primary', machine: 'laptop' });
  assert.deepEqual([primary.status, primary.body.error, primary.body.code], [403, '没有权限管理这个 AIHub 的主机。', 'AUTH-403']);
  assert.doesNotMatch(primary.body.error, /管理用户/);

  const users = await f.get(`${api}/list?profile=public`);
  assert.equal(users.body.error, '只有 AIHub 管理员能管理用户。');
  const write = await f.post({ profile: 'public', action: 'key', user: 'usr_zhang' });
  assert.equal(write.body.error, '只有 AIHub 管理员能管理用户。');
});

test('who the key is on each serving Cell: an admin, a writer; a Cell not running is not asked', { timeout: 30_000 }, async t => {
  const f = await fixture(t, {
    cells: registryRows(['team', 'serving'], ['public', 'degraded'], ['broken', 'invalid']),
    hubs: { team: hub('usr_admin'), public: hub('usr_zhang') },
  });
  const { status, body } = await f.get(api);
  assert.equal(status, 200);
  assert.deepEqual(body.cells, [
    { profile: 'team', me: { id: 'usr_admin', displayName: '管理员甲', kind: 'human', admin: true } },
    { profile: 'public', me: { id: 'usr_zhang', displayName: '张三', kind: 'human', admin: false } },
  ]);
  assert.equal(f.hubs.calls().some(call => call.profile === 'broken'), false);
});

test('an admin lists the users with their key counts; anyone else is refused in the page\'s words', { timeout: 30_000 }, async t => {
  const f = await fixture(t, { cells: registryRows(['team', 'serving'], ['public', 'serving']), hubs: { team: hub('usr_admin'), public: hub('usr_zhang') } });
  const { status, body } = await f.get(`${api}/list?profile=team`);
  assert.equal(status, 200);
  assert.deepEqual(body.users, [
    { id: 'usr_admin', displayName: '管理员甲', email: 'admin@example.test', kind: 'human', role: 'admin', keys: 1 },
    { id: 'usr_zhang', displayName: '张三', kind: 'human', role: 'writer', keys: 0 },
    { id: 'usr_bot', displayName: 'build-bot', kind: 'machine', role: 'writer', keys: 0 },
  ]);
  const refused = await f.get(`${api}/list?profile=public`);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error, '只有 AIHub 管理员能管理用户。');
  assert.equal(refused.body.code, 'AUTH-403');
  assert.equal((await f.get(`${api}/list?profile=Bad`)).status, 400);
  assert.equal((await f.get(`${api}/list?profile=team&x=1`)).status, 400);
});

test('a new user is checked first, then made by AIHub; a key comes back once with its plaintext and is counted', { timeout: 30_000 }, async t => {
  const f = await fixture(t, { cells: registryRows(['team', 'serving']), hubs: { team: hub('usr_admin') } });
  // Checked before pf runs: a human needs an email; the kind and role are AIHub's.
  for (const [input, error] of [
    [{ displayName: '钱七', kind: 'human', role: 'writer' }, '人类用户须填写邮箱。'],
    [{ displayName: '', kind: 'machine', role: 'writer' }, '显示名须为 1–64 个字符，不含控制字符。'],
    [{ displayName: 'x', kind: 'robot', role: 'writer' }, '用户类型无效。'],
    [{ displayName: 'x', kind: 'machine', role: 'owner' }, '用户角色无效。'],
  ] as const) {
    const answer = await f.post({ action: 'create', profile: 'team', ...input });
    assert.deepEqual([answer.status, answer.body.error, answer.body.outcome], [400, error, 'refused']);
  }
  assert.equal(f.hubs.calls().filter(call => call.request === 'POST /api/v1/users').length, 0);
  // A write names the page's origin.
  assert.equal((await f.post({ action: 'create', profile: 'team', displayName: '钱七', kind: 'machine', role: 'writer' }, {})).status, 403);

  const made = await f.post({ action: 'create', profile: 'team', displayName: ' 钱七 ', email: 'qian@example.test', kind: 'human', role: 'writer' });
  assert.equal(made.status, 200);
  assert.deepEqual(made.body, { ok: true, user: { id: 'usr_new3', displayName: '钱七', email: 'qian@example.test', kind: 'human', role: 'writer', keys: 0 } });
  assert.deepEqual(f.hubs.calls().find(call => call.request === 'POST /api/v1/users')?.body,
    { display_name: '钱七', email: 'qian@example.test', user_type: 'human', role: 'writer' });

  const key = await f.post({ action: 'key', profile: 'team', user: 'usr_new3' });
  assert.equal(key.status, 200);
  assert.deepEqual(key.body, { ok: true, key: { id: 'tok_1_usr_new3', name: '', plain: 'pf_secret_tok_1_usr_new3' } });
  assert.deepEqual(f.hubs.calls().find(call => call.request === 'POST /api/v1/api-keys')?.body, { user_id: 'usr_new3' });
  const listed = await f.get(`${api}/list?profile=team`);
  assert.equal(listed.body.users.find((row: any) => row.id === 'usr_new3').keys, 1);
  // A user AIHub does not know: refused, nothing written.
  const missing = await f.post({ action: 'key', profile: 'team', user: 'usr_gone' });
  assert.deepEqual([missing.status, missing.body.error, missing.body.outcome], [404, '用户不存在，请刷新后重试。', 'refused']);
});

test('a write AIHub may have taken (a server-class failure) says the outcome is unknown; a non-admin\'s write is refused', { timeout: 60_000 }, async t => {
  const f = await fixture(t, {
    cells: registryRows(['team', 'serving'], ['public', 'serving']), hubs: { team: hub('usr_admin'), public: hub('usr_zhang') },
    faults: { 'team/api-keys-create': { stderr: 'server exploded' } },
  });
  const unknown = await f.post({ action: 'key', profile: 'team', user: 'usr_zhang' });
  assert.equal(unknown.body.outcome, 'unknown');
  assert.equal(unknown.body.error, '无法确认操作是否已生效，请刷新核对。');
  const refused = await f.post({ action: 'create', profile: 'public', displayName: 'bot2', kind: 'machine', role: 'writer' });
  assert.deepEqual([refused.status, refused.body.error, refused.body.outcome], [403, '只有 AIHub 管理员能管理用户。', 'refused']);
});
