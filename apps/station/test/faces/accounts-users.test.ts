// carries: packages/hub/src/users.ts apps/station/test/faces/accounts-projects-hub.ts apps/station/src/faces/accounts.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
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
    machines: [{ id: 'laptop', operator_id: 'usr_admin', stale: false, last_heartbeat_at: '2026-12-28T12:00:00Z' }] });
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

test('a member sees the machines of their own and names another one the primary', async t => {
  const f = await fixture(t, { cells: registryRows(['team', 'serving', 'desk']), hubs: { team: hub('usr_zhang', { primary: 'desk', memberMachines: ['desk', 'spare'] }) } });
  const view = async () => (await f.get(`${api}/list?profile=team&view=machines`)).body;
  const { machines, primary_machine_id } = await view();
  assert.deepEqual([primary_machine_id, machines.map(({ id }: { id: string }) => id)], ['desk', ['desk', 'spare']]);
  assert.deepEqual((await f.post({ profile: 'team', action: 'primary', machine: 'spare' })).body, { ok: true });
  assert.equal((await view()).primary_machine_id, 'spare');
  assert.equal((await f.post({ profile: 'team', action: 'primary', machine: 'laptop' })).status, 403);
});

test('an admin removes a lost machine; each refusal says why', async t => {
  const f = await fixture(t, { cells: registryRows(['team', 'serving'], ['public', 'serving']), hubs: { team: hub('usr_admin'), public: hub('usr_zhang') } });
  const remove = async (profile = 'team', extra: Record<string, unknown> = {}) => {
    const { status, body } = await f.post({ action: 'machine-remove', profile, machine: 'laptop', ...extra });
    return [status, body.error, body.outcome];
  };
  const answered = (code: string, reason?: string, extra: Record<string, unknown> = {}) => {
    f.hubs.world.faults = { 'team/machine-remove': { refuse: code, detail: 'said by AIHub', ...(reason && { extra: { reason, ...extra } }) } };
  };
  assert.deepEqual((await f.post({ action: 'machine-remove', profile: 'team', machine: 'laptop' })).body, { ok: true });
  assert.deepEqual(f.hubs.calls().at(-1), { profile: 'team', request: 'DELETE /api/v1/machines/laptop' });
  assert.equal((await f.post({ action: 'machine-remove', profile: 'team', machine: 'laptop' }, {})).status, 403);
  for (const extra of [{ machine: '' }, { machine: 7 }, { note: 1 }]) assert.equal((await remove('team', extra))[0], 400);

  assert.deepEqual(await remove('public'), [403, '没有权限管理这个 AIHub 的主机。', 'refused']);
  answered('CORE-409', 'MACHINE_ONLINE');
  assert.deepEqual(await remove(), [409, '这台机器又上线了，没有移除。', 'refused']);
  answered('CORE-404');
  assert.deepEqual(await remove(), [404, 'AIHub 里没有这台机器，请刷新。', 'refused']);
  answered('CORE-409', 'MACHINE_HOLDS_WORK', { held_slugs: 'web#212 web#214' });
  assert.deepEqual(await remove(), [409, '这台机器手上还有工单：web#212、web#214。先强制接管（在会话里让 AI 做），再来移除。', 'refused']);
  const many = Array.from({ length: 50 }, (_, index) => `${'long-project-name-'.repeat(2)}abcd#${1000 + index}`);
  answered('CORE-409', 'MACHINE_HOLDS_WORK', { held_slugs: many.join(' ') });
  const [, said] = await remove();
  assert.ok(many.join('、').length > 2000);
  assert.ok(said.includes(`：${many.join('、')}。`), said);
  for (const status of [404, 405]) {
    f.hubs.world.hubs.team.oldAihub = status;
    assert.deepEqual(await remove(), [501, 'AIHub 还没升级到能移除机器的版本。', 'refused']);
  }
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

test('anybody reads the Slack of an AIHub, takes a code and unbinds; only an admin connects or disconnects it', async t => {
  const f = await fixture(t, { cells: registryRows(['team', 'serving'], ['public', 'serving']), hubs: { team: hub('usr_admin'), public: hub('usr_zhang', { bound: true,
    slack: { connected: true, workspace: 'GMI', online: false, reason: 'App Token 不对（invalid_auth）' } }) } });
  const slack = async (profile: string) => (await f.get(`${api}/list?profile=${profile}&view=slack`)).body;
  assert.deepEqual(await slack('public'), { connected: true, workspace: 'GMI', online: false, reason: 'App Token 不对（invalid_auth）', bound: true });
  assert.deepEqual((await f.post({ action: 'slack-code', profile: 'public' })).body, { ok: true, code: '482913' });
  assert.deepEqual((await f.post({ action: 'slack-unbind', profile: 'public' })).body, { ok: true });
  assert.equal((await slack('public')).bound, false);
  for (const change of [{ action: 'slack-connect', botToken: 'xoxb-1', appToken: 'xapp-1' }, { action: 'slack-disconnect' }]) {
    const denied = await f.post({ profile: 'public', ...change });
    assert.deepEqual([denied.status, denied.body.error, denied.body.outcome], [403, '只有 AIHub 管理员能接上或断开 Slack。', 'refused']);
    assert.equal((await f.post({ profile: 'team', ...change }, {})).status, 403);
  }
  assert.deepEqual(await slack('team'), { connected: false, online: false, bound: false });
  assert.deepEqual((await f.post({ action: 'slack-connect', profile: 'team', botToken: 'xoxb-1', appToken: 'xapp-1' })).body, { ok: true });
  assert.deepEqual(f.hubs.calls().at(-1), { profile: 'team', request: 'PUT /api/v1/slack', body: { bot_token: 'xoxb-1', app_token: 'xapp-1' } });
  assert.deepEqual(await slack('team'), { connected: true, workspace: 'GMI', online: true, bound: false });
  assert.deepEqual((await f.post({ action: 'slack-disconnect', profile: 'team' })).body, { ok: true });
  assert.deepEqual(await slack('team'), { connected: false, online: false, bound: false });
});

test('anybody reads the Jira of an AIHub, links their own and unlinks it; only an admin connects or disconnects it', async t => {
  const broken = { connected: true, url: 'https://hub.example.com', client_id: 'app-1', name: '张三', broken: true };
  const f = await fixture(t, { cells: registryRows(['team', 'serving'], ['public', 'serving']), hubs: { team: hub('usr_admin'), public: hub('usr_zhang', { jira: broken }) } });
  const jira = async (profile: string) => (await f.get(`${api}/list?profile=${profile}&view=jira`)).body;
  assert.deepEqual([await jira('team'), await jira('public')], [{ connected: false }, broken]);
  assert.deepEqual((await f.post({ action: 'jira-link', profile: 'public' })).body, { ok: true, url: 'https://auth.atlassian.com/authorize?state=1' });
  assert.deepEqual((await f.post({ action: 'jira-unlink', profile: 'public' })).body, { ok: true });
  assert.equal(f.hubs.calls().at(-1)!.request, 'DELETE /api/v1/jira/link');
  const app = { url: 'https://hub.example.com', clientId: 'app-1', clientSecret: 'jira-secret' };
  for (const change of [{ action: 'jira-connect', ...app }, { action: 'jira-disconnect' }]) {
    const denied = await f.post({ profile: 'public', ...change });
    assert.deepEqual([denied.status, denied.body.error, denied.body.outcome], [403, '只有 AIHub 管理员能接上或断开 Jira。', 'refused']);
    assert.equal((await f.post({ profile: 'team', ...change }, {})).status, 403);
  }
  assert.deepEqual((await f.post({ action: 'jira-connect', profile: 'team', ...app })).body, { ok: true });
  assert.deepEqual(f.hubs.calls().at(-1), { profile: 'team', request: 'PUT /api/v1/jira',
    body: { url: 'https://hub.example.com', client_id: 'app-1', client_secret: 'jira-secret' } });
  assert.deepEqual((await f.post({ action: 'jira-disconnect', profile: 'team' })).body, { ok: true });
  assert.equal(f.hubs.calls().at(-1)!.request, 'DELETE /api/v1/jira');
  for (const extra of [{ clientSecret: 7 }, { note: 1 }]) assert.equal((await f.post({ action: 'jira-connect', profile: 'team', ...app, ...extra })).status, 400);
  f.hubs.world.faults = { 'team/jira': { refuse: 'CORE-409', detail: '连不上 Jira', extra: { reason: 'JIRA' } } };
  const refused = await f.post({ action: 'jira-link', profile: 'team' });
  assert.deepEqual([refused.status, refused.body.error, refused.body.outcome], [409, '连不上 Jira', 'refused']);
});

test('a Slack Token never reaches a log or an error', async t => {
  const said: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    t.mock.method(stream, 'write', (chunk: string | Uint8Array, ...rest: []) => { said.push(chunk.toString()); return write(chunk, ...rest); });
  }
  const f = await fixture(t, { cells: registryRows(['team', 'serving'], ['public', 'serving']), hubs: { team: hub('usr_admin'), public: hub('usr_zhang') } });
  const connect = (profile: string, extra: Record<string, unknown> = {}) =>
    f.post({ action: 'slack-connect', profile, botToken: 'xoxb-secret', appToken: 'xapp-secret', ...extra });
  const answers = [await connect('team'), await connect('public'), await connect('team', { appToken: 7 }), await connect('team', { note: 1 }), await connect('Bad')];
  f.hubs.world.faults = { 'team/slack': { refuse: 'CORE-400', detail: 'Bot Token 不对（invalid_auth）', extra: { reason: 'SLACK_TOKEN' } } };
  const refused = await connect('team');
  assert.deepEqual([refused.status, refused.body.error, refused.body.outcome], [400, 'Bot Token 不对（invalid_auth）', 'refused']);
  f.hubs.world.faults = { 'team/slack': { stderr: 'server exploded' } };
  const unknown = await connect('team');
  assert.equal(unknown.body.outcome, 'unknown');
  assert.deepEqual(answers.map(({ status }) => status), [200, 403, 400, 400, 400]);
  assert.doesNotMatch(JSON.stringify([answers, refused, unknown, said]), /secret/);
  for (const entry of await readdir(f.hubs.root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) assert.doesNotMatch(await readFile(join(entry.parentPath, entry.name), 'utf8'), /-secret/, entry.name);
  }
});
