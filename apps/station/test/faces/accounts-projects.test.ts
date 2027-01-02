// carries: packages/hub/src/projects.ts packages/hub/src/projects-lifecycle.ts apps/station/src/faces/accounts.ts apps/station/test/faces/accounts-projects-hub.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { accounts, Auth, createDevices, createWorkspaces, hubPages } from '../../src/faces/accounts.ts';
import { fakeStation, ok, refuse } from '../station-fake.ts';
import { offlinePf } from '../../src/assemble.ts';
import { withRegistry } from '../../src/assemble.ts';
import { serveRoute } from '../data-routes.ts';
import { signedIn } from './accounts-page.ts';
import { projectsHub } from './accounts-projects-hub.ts';

const origin = new URL('https://station.test');
const api = '/api/settings/projects';
const users = [
  { id: 'usr_admin', display_name: '管理员甲', user_type: 'human', role: 'admin' },
  { id: 'usr_zhang', display_name: '张三', user_type: 'human', role: 'writer' },
  { id: 'usr_li', display_name: '李四', user_type: 'human', role: 'writer' },
  { id: 'usr_li2', display_name: '李四', user_type: 'human', role: 'writer' },
  { id: 'usr_wang', display_name: '王五', user_type: 'human', role: 'writer' },
  { id: 'usr_bot', display_name: 'build-bot', user_type: 'machine', role: 'writer' },
  { id: 'usr_bot_admin', display_name: 'admin-bot', user_type: 'machine', role: 'admin' },
];
const project = (name: string, members: [string, string][], extra: Record<string, unknown> = {}) => ({
  id: `prj_${name}`, name, description: '', status: 'active', repos: [],
  members: members.map(([user_id, role]) => ({ user_id, role })), created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z', ...extra,
});
const projects = () => [
  project('polyforge', [['usr_zhang', 'maintainer'], ['usr_li', 'writer'], ['usr_bot', 'writer']],
    { description: '主仓库', repos: [{ name: 'polyforge', url: 'https://github.com/silgrid/polyforge.git' }] }),
  project('workbench', [['usr_zhang', 'writer'], ['usr_wang', 'maintainer'], ['usr_li', 'viewer']]),
  project('archive', [['usr_zhang', 'viewer']], { status: 'deactivated' }),
  project('secret', [['usr_wang', 'maintainer']]),
];
const hub = (me: string, extra: Record<string, unknown> = {}) => ({ me, users, projects: projects(), ...extra });

async function fixture(t: TestContext, world: Record<string, any>,
  projectDeleted?: (profile: string, project: string) => Promise<void> | void) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pf-projects-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'workspace');
  const tools = join(base, 'tools');
  await mkdir(root);
  await mkdir(tools);
  const hubs = projectsHub(tools, structuredClone(world));
  const deleteProject = projectDeleted
    ? async <T,>(profile: string, project: string, remote: () => Promise<{ committed: boolean; project?: string; value: T }>) => {
        const result = await remote();
        if (result.committed) await projectDeleted(profile, result.project ?? project);
        return result.value;
      }
    : undefined;
  const pages = hubPages(hubs.pf, root, undefined, undefined, deleteProject);
  const served = await serveRoute(t, signedIn(pages));
  const calls = async () => hubs.calls();
  const state = async () => hubs.world;
  const change = async (edit: (value: Record<string, any>) => void) => edit(hubs.world);
  const post = (body: unknown, headers: Record<string, string> = { origin: origin.origin }) =>
    served.raw(api, { method: 'POST', body, headers });
  return { ...served, root, tools, calls, state, change, post, get: (path: string) => served.raw(path) };
}

const registryRows = (...rows: [string, string][]) => rows.map(([profile, state]) => ({ profile, state, server: `https://${profile}.example.com:443` }));

test('lists each Cell\'s projects with my role, member count and rights; pf reads each serving Cell through its own AIHub', async t => {
  const f = await fixture(t, {
    cells: registryRows(['public', 'serving'], ['team', 'degraded'], ['broken', 'invalid']),
    hubs: {
      public: hub('usr_zhang'),
      team: hub('usr_admin'),
    },
  });
  const { status, body } = await f.get(api);
  assert.equal(status, 200);
  const [pub, team, broken] = body.cells;

  assert.deepEqual(pub.me, { id: 'usr_zhang', displayName: '张三', kind: 'human', admin: false });
  assert.equal(pub.server, 'https://public.example.com');
  assert.equal(pub.canCreate, true);
  assert.deepEqual(pub.projects.map((row: any) => [row.name, row.myRole, row.memberCount, row.canManage, row.status]), [
    ['polyforge', 'maintainer', 3, true, 'active'],
    ['workbench', 'writer', 3, false, 'active'],
    ['archive', 'viewer', 1, false, 'deactivated'],
  ]);
  assert.equal(pub.projects[0].description, '主仓库');

  assert.equal(team.me.admin, true);
  assert.deepEqual(team.projects.map((row: any) => [row.name, row.myRole, row.canManage]),
    [['polyforge', null, true], ['secret', null, true], ['workbench', null, true], ['archive', null, true]]);

  assert.deepEqual(broken, { profile: 'broken', state: 'invalid', server: 'https://broken.example.com', canCreate: false,
    createBlock: '此 AIHub 当前未运行，无法读取项目。', issue: { reason: 'inactive', error: '此 AIHub 当前未运行，无法读取项目。' } });

  const all = await f.calls();
  for (const call of all) assert.notEqual(call.profile, 'broken', 'a Cell that is not serving is not asked');
  assert.deepEqual(all.filter(call => call.profile === 'public').map(call => call.request).sort(),
    ['GET /api/v1/me', 'GET /api/v1/projects?include_deactivated=1']);
});

test('who may create a project: an admin or a human with an unscoped key; a non-admin machine or scoped key is told why not', async t => {
  const f = await fixture(t, {
    cells: registryRows(['human', 'serving'], ['machine-admin', 'serving'], ['scoped-admin', 'serving'], ['machine', 'serving'], ['scoped', 'serving']),
    hubs: {
      human: hub('usr_wang'),
      'machine-admin': hub('usr_bot_admin'),
      'scoped-admin': hub('usr_admin', { scope: 'prj_polyforge' }),
      machine: hub('usr_bot'),
      scoped: hub('usr_zhang', { scope: 'prj_polyforge' }),
    },
  });
  const { body } = await f.get(api);
  const [human, machineAdmin, scopedAdmin, machine, scoped] = body.cells;
  assert.equal(human.canCreate, true);
  assert.equal(human.createBlock, undefined);
  assert.equal(machineAdmin.me.kind, 'machine');
  assert.equal(machineAdmin.me.admin, true);
  assert.equal(machineAdmin.canCreate, true);
  assert.equal(machineAdmin.createBlock, undefined);
  assert.equal(scopedAdmin.me.admin, true);
  assert.equal(scopedAdmin.me.projectScope, 'prj_polyforge');
  assert.equal(scopedAdmin.canCreate, true);
  assert.equal(scopedAdmin.createBlock, undefined);
  assert.equal(machine.me.kind, 'machine');
  assert.equal(machine.me.admin, false);
  assert.equal(machine.canCreate, false);
  assert.equal(machine.createBlock, '机器账号不能新建项目。');
  assert.equal(scoped.canCreate, false);
  assert.equal(scoped.me.projectScope, 'prj_polyforge');
  assert.equal(scoped.createBlock, '此 AIHub 连接的密钥只限一个项目，不能新建项目。');
  assert.deepEqual(scoped.projects.map((row: any) => row.name), ['polyforge']);
});

test('a project\'s detail: members with display name, type and role, and what the page may offer by my role', async t => {
  const f = await fixture(t, {
    cells: registryRows(['public', 'serving']),
    hubs: { public: hub('usr_zhang') },
  });
  const detail = (profile: string, name: string) => f.get(`${api}/detail?profile=${profile}&project=${name}`);

  const maintainer = await detail('public', 'polyforge');
  assert.equal(maintainer.status, 200);
  assert.deepEqual(maintainer.body.project, { id: 'prj_polyforge', name: 'polyforge', status: 'active', description: '主仓库',
    myRole: 'maintainer', memberCount: 3, canManage: true, canDelete: false });
  assert.deepEqual(maintainer.body.members, [
    { id: 'usr_zhang', displayName: '张三', kind: 'human', role: 'maintainer', me: true },
    { id: 'usr_li', displayName: '李四', kind: 'human', role: 'writer', me: false },
    { id: 'usr_bot', displayName: 'build-bot', kind: 'machine', role: 'writer', me: false },
  ]);
  for (const [name, role] of [['workbench', 'writer'], ['archive', 'viewer']]) {
    const { body } = await detail('public', name);
    assert.equal(body.project.myRole, role);
    assert.equal(body.project.canManage, false, `${role} reads only`);
    assert.ok(body.members.length > 0);
  }

  const outsider = await detail('public', 'secret');
  assert.equal(outsider.status, 404);
  assert.equal(outsider.body.error, '项目不存在，或你已不是该项目的成员。');
  assert.equal(outsider.body.code, 'CORE-404');

  for (const query of ['', '?profile=public', '?profile=public&project=a&x=1', '?profile=BAD&project=a', '?profile=public&project=-x']) {
    assert.equal((await f.get(`${api}/detail${query}`)).status, 400, query);
  }
});

test('a member or a project with special characters in its name and a very long description are shown', async t => {
  const named = '张三\u0085（工程部）', long = `第一行\n${'长'.repeat(3000)}`;
  const f = await fixture(t, { cells: registryRows(['public', 'serving']), hubs: { public: hub('usr_zhang', {
    users: users.map(user => user.id === 'usr_li' ? { ...user, display_name: named } : user),
    projects: [...projects(), project('平台 组件', [['usr_zhang', 'writer']], { description: long })],
  }) } });
  const listed = (await f.get(api)).body.cells[0].projects.find((row: any) => row.name === '平台 组件');
  assert.equal(listed.description, `第一行 ${'长'.repeat(1996)}`);
  const { body } = await f.get(`${api}/detail?profile=public&project=polyforge`);
  assert.equal(body.members[1].displayName, '张三 （工程部）');
});

test('creates a project whose creator is its maintainer; names and rights are checked, refusals worded', async t => {
  const f = await fixture(t, {
    cells: registryRows(['public', 'serving'], ['machine-admin', 'serving'], ['machine', 'serving']),
    hubs: { public: hub('usr_li'), 'machine-admin': hub('usr_bot_admin'), machine: hub('usr_bot') },
  });
  const created = await f.post({ action: 'create', profile: 'public', name: 'demo', description: '  试验项目 ' });
  assert.equal(created.status, 200);
  assert.equal(created.body.ok, true);
  assert.deepEqual(created.body.detail.project, { id: 'prj_demo', name: 'demo', status: 'active', description: '试验项目',
    myRole: 'maintainer', memberCount: 1, canManage: true, canDelete: false });
  const write = (await f.calls()).find(call => call.request === 'POST /api/v1/projects');
  assert.deepEqual(write, { profile: 'public', request: 'POST /api/v1/projects', body: { name: 'demo', description: '试验项目' } });

  const taken = await f.post({ action: 'create', profile: 'public', name: 'demo' });
  assert.deepEqual([taken.status, taken.body.error, taken.body.code, taken.body.ok, taken.body.outcome],
    [409, '项目名已被占用，请换一个名称。', 'CORE-409', false, 'refused']);

  const machineAdmin = await f.post({ action: 'create', profile: 'machine-admin', name: 'bot-admin-demo', description: '管理员机器新建' });
  assert.equal(machineAdmin.status, 200);
  assert.equal(machineAdmin.body.ok, true);
  assert.deepEqual(machineAdmin.body.detail.project, { id: 'prj_bot-admin-demo', name: 'bot-admin-demo', status: 'active',
    description: '管理员机器新建', myRole: 'maintainer', memberCount: 1, canManage: true, canDelete: true });

  const machine = await f.post({ action: 'create', profile: 'machine', name: 'bots' });
  assert.deepEqual([machine.status, machine.body.error, machine.body.outcome],
    [403, '此 AIHub 账号不能新建项目（机器账号或只限一个项目的密钥）。', 'refused']);

  const before = (await f.calls()).length;
  for (const body of [
    { action: 'create', profile: 'public', name: 'Demo' },
    { action: 'create', profile: 'public', name: '-x' },
    { action: 'create', profile: 'public', name: 'x'.repeat(41) },
    { action: 'create', profile: 'public', name: 'ok', description: 'a\nb' },
    { action: 'create', profile: 'public', name: 'ok', extra: 1 },
    { action: 'delete', profile: 'public' },
    { action: 'delete', profile: 'public', project: 'demo', extra: 1 },
    { action: 'unknown', profile: 'public', project: 'demo' },
  ]) {
    const refused = await f.post(body);
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.equal(refused.body.outcome, 'refused');
  }
  assert.equal((await f.calls()).length, before, 'a malformed request never reaches pf');
});

test('adds a member, changes a role and removes one; only a maintainer or admin may, and the last maintainer stays', async t => {
  const f = await fixture(t, {
    cells: registryRows(['public', 'serving'], ['viewer', 'serving'], ['admin', 'serving']),
    hubs: { public: hub('usr_zhang'), viewer: hub('usr_li'), admin: hub('usr_admin') },
  });
  const added = await f.post({ action: 'member-add', profile: 'public', project: 'polyforge', user: 'usr_wang', role: 'viewer' });
  assert.equal(added.status, 200);
  assert.deepEqual(added.body.detail.members.find((row: any) => row.id === 'usr_wang'),
    { id: 'usr_wang', displayName: '王五', kind: 'human', role: 'viewer', me: false });
  assert.equal(added.body.detail.project.memberCount, 4);

  const role = await f.post({ action: 'member-role', profile: 'public', project: 'polyforge', user: 'usr_wang', role: 'maintainer' });
  assert.equal(role.status, 200);
  assert.equal(role.body.detail.members.find((row: any) => row.id === 'usr_wang').role, 'maintainer');

  const removed = await f.post({ action: 'member-remove', profile: 'public', project: 'polyforge', user: 'usr_li' });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.detail.members.some((row: any) => row.id === 'usr_li'), false);
  const writes = (await f.calls()).filter(call => call.request === 'PATCH /api/v1/projects/polyforge').map(call => call.body);
  assert.deepEqual(writes, [
    { members: [{ user_id: 'usr_wang', role: 'viewer' }] },
    { members: [{ user_id: 'usr_wang', role: 'maintainer' }] },
    { remove_members: ['usr_li'] },
  ]);

  const denied = await f.post({ action: 'member-add', profile: 'viewer', project: 'workbench', user: 'usr_bot', role: 'writer' });
  assert.deepEqual([denied.status, denied.body.error, denied.body.code, denied.body.outcome],
    [403, '只有项目维护者或管理员能管理成员。', 'AUTH-403', 'refused']);

  const solo = { profile: 'admin', project: 'secret', user: 'usr_wang' };
  for (const body of [{ action: 'member-role', ...solo, role: 'writer' }, { action: 'member-remove', ...solo }]) {
    const refused = await f.post(body);
    assert.deepEqual([refused.status, refused.body.error, refused.body.reason, refused.body.outcome],
      [409, '项目至少要保留一名维护者。', 'LAST_MAINTAINER', 'refused']);
    assert.match(refused.body.detail, /^CORE-409: project "secret" would be left without a maintainer/);
  }
  const secret = (await f.state()).hubs.admin.projects.find((row: any) => row.name === 'secret');
  assert.deepEqual(secret.members, [{ user_id: 'usr_wang', role: 'maintainer' }]);

  const gone = await f.post({ action: 'member-role', profile: 'public', project: 'polyforge', user: 'usr_li', role: 'writer' });
  assert.deepEqual([gone.status, gone.body.error, gone.body.outcome], [409, '该用户已不是此项目的成员，请刷新后重试。', 'refused']);
  const unknown = await f.post({ action: 'member-add', profile: 'public', project: 'polyforge', user: 'usr_nobody', role: 'writer' });
  assert.deepEqual([unknown.status, unknown.body.error], [404, '项目或用户不存在，请刷新后重试。']);

  for (const body of [
    { action: 'member-add', profile: 'public', project: 'polyforge', user: 'usr_wang' },
    { action: 'member-add', profile: 'public', project: 'polyforge', user: 'usr_wang', role: 'owner' },
    { action: 'member-remove', profile: 'public', project: 'polyforge', user: '--role=x' },
    { action: 'member-remove', profile: 'public', project: 'polyforge', user: 'usr_wang', role: 'writer' },
  ]) assert.equal((await f.post(body)).status, 400, JSON.stringify(body));
});

test('searches people by display name for the picker; a non-maintainer is told why not', async t => {
  const f = await fixture(t, {
    cells: registryRows(['public', 'serving'], ['writer', 'serving']),
    hubs: { public: hub('usr_zhang'), writer: hub('usr_li') },
  });
  const found = await f.get(`${api}/users?profile=public&q=${encodeURIComponent(' 李 ')}`);
  assert.equal(found.status, 200);
  assert.deepEqual(found.body, { users: [{ id: 'usr_li', displayName: '李四' }, { id: 'usr_li2', displayName: '李四' }], total: 2 });
  assert.deepEqual((await f.get(`${api}/users?profile=public&q=bot`)).body, { users: [], total: 0 });
  await f.get(`${api}/users?profile=public&q=--wang`);
  assert.deepEqual((await f.calls()).at(-1)?.request, 'GET /api/v1/users/search?q=wang');

  const writer = await f.get(`${api}/users?profile=writer&q=a`);
  assert.deepEqual([writer.status, writer.body.error], [403, '只有项目维护者或管理员能搜索用户。']);
  for (const q of ['', '%20', '---', 'x'.repeat(65)]) assert.equal((await f.get(`${api}/users?profile=public&q=${q}`)).status, 400, q);
});

test('pf failures: a daemon or pf that cannot answer, a write whose outcome is unknown, and a write without the host\'s Origin', async t => {
  const f = await fixture(t, { cells: registryRows(['public', 'serving']), hubs: { public: hub('usr_zhang') } });
  const add = { action: 'member-add', profile: 'public', project: 'polyforge', user: 'usr_wang', role: 'writer' };

  await f.change(world => { world.faults = { 'public/members-add': { refuse: 'DAEMON-410', detail: 'daemon not running' } }; });
  const daemon = await f.post(add);
  assert.deepEqual([daemon.status, daemon.body.error, daemon.body.outcome], [503, '无法连接 Polyforge 服务（pf daemon），请稍后重试。', 'refused']);

  await f.change(world => { world.faults = { 'public/members-add': { refuse: 'CORE-500', detail: 'database is locked', exit: 2 } }; });
  const server = await f.post(add);
  assert.deepEqual([server.status, server.body.error, server.body.outcome, server.body.detail],
    [502, '无法确认操作是否已生效，请刷新核对。', 'unknown', 'CORE-500: database is locked']);

  await f.change(world => { world.faults = { 'public/members-add': { garbage: true } }; });
  const garbage = await f.post(add);
  assert.deepEqual([garbage.status, garbage.body.outcome], [409, 'refused']);

  await f.change(world => { world.faults = { 'public/members-add': { refuse: 'AUTH-401', detail: 'invalid api key' } }; });
  const key = await f.post(add);
  assert.deepEqual([key.status, key.body.error], [502, 'AIHub 不接受此连接的 AIHub 密钥。']);

  await f.change(world => { world.faults = { 'public/whoami': { refuse: 'DAEMON-503', detail: 'upstream unreachable' } }; });
  const listed = (await f.get(api)).body.cells[0];
  assert.equal(listed.issue.error, '无法连接 Polyforge 服务（pf daemon），请稍后重试。');
  assert.equal(listed.canCreate, false);
  assert.ok(listed.projects.every((row: any) => row.canManage === false));
  await f.change(world => { world.faults = { 'public/whoami': { refuse: 'HTTP-404', detail: '404 page not found' } }; });
  assert.equal((await f.get(api)).body.cells[0].issue.reason, 'unavailable');

  await f.change(world => { world.faults = {}; });
  const before = (await f.calls()).length;
  const foreign = await f.post(add, {});
  assert.deepEqual([foreign.status, foreign.body.error, foreign.body.outcome], [403, '请求须来自本主机页面。', 'refused']);
  assert.equal((await f.post(add, { origin: 'https://elsewhere.test' })).status, 403);
  assert.equal((await f.raw(`${api}?x=1`, { method: 'POST', body: add, headers: { origin: origin.origin } })).status, 400);
  assert.equal((await f.calls()).length, before);
  assert.equal((await f.raw(api, { method: 'DELETE' })).status, 405);
});

test('a project\'s Jira: a member reads it, a maintainer picks from their own Jira, sets it and stops it, and Jira\'s refusal is shown as said', async t => {
  const plat = { cloud_id: 'cloud-1', site_url: 'https://example.atlassian.net', jira_id: '10000', jira_key: 'PLAT', jira_name: '平台组' };
  const f = await fixture(t, { cells: registryRows(['public', 'serving']), hubs: { public: hub('usr_zhang', { jiraProject: plat }) } });
  const read = (path: string) => f.get(`${api}/jira${path}`);
  const none = { cloud_id: '', site_url: '', jira_id: '', jira_key: '', jira_name: '', type_id: '', type_name: '', done_id: '', done_name: '' };
  assert.deepEqual((await read('?profile=public&project=polyforge')).body, none);
  assert.equal((await read('?profile=public&project=secret')).status, 404);
  assert.deepEqual((await read('/choices?profile=public')).body, { projects: [plat] });
  assert.deepEqual((await read('/choices?profile=public&jira=cloud-1/10000')).body, { types: [{ id: '10001', name: 'Task' }], done: [{ id: '41', name: 'Done' }] });
  assert.equal((await f.calls()).at(-1)!.request, 'GET /api/v1/jira/projects/cloud-1/10000');
  assert.equal((await read('/choices?profile=public&jira=cloud-1')).status, 400);

  const jira = { ...plat, type_id: '10001', type_name: 'Task', done_id: '', done_name: '' };
  const set = { action: 'jira-set', profile: 'public', project: 'polyforge', jira };
  assert.deepEqual((await f.post(set)).body, { ok: true });
  assert.deepEqual((await f.calls()).at(-1), { profile: 'public', request: 'PUT /api/v1/projects/polyforge/jira', body: jira });
  assert.deepEqual((await read('?profile=public&project=polyforge')).body, jira);
  for (const wrong of [{ ...jira, type_id: 1 }, { ...jira, note: 'x' }, undefined]) assert.equal((await f.post({ ...set, jira: wrong })).status, 400);
  assert.deepEqual((await f.post({ action: 'jira-unset', profile: 'public', project: 'polyforge' })).body, { ok: true });
  assert.equal((await f.calls()).at(-1)!.request, 'DELETE /api/v1/projects/polyforge/jira');
  const denied = await f.post({ ...set, project: 'workbench' });
  assert.deepEqual([denied.status, denied.body.error], [403, '只有项目维护者或管理员能改 Jira 的设置。']);

  await f.change(world => { world.faults = { 'public/jira': { refuse: 'CORE-409', detail: '先在设置里连接你的 Jira', extra: { reason: 'JIRA' } } }; });
  const unread = await read('/choices?profile=public');
  assert.deepEqual([unread.status, unread.body.error], [409, '先在设置里连接你的 Jira']);
  const refused = await f.post(set);
  assert.deepEqual([refused.status, refused.body.error, refused.body.outcome], [409, '先在设置里连接你的 Jira', 'refused']);
});

test('one project write per Cell at a time; a login that ends during a write leaves its outcome unknown', async t => {
  const f = await fixture(t, { cells: registryRows(['public', 'serving'], ['other', 'serving']), hubs: { public: hub('usr_zhang'), other: hub('usr_admin') } });
  await f.change(world => { world.faults = { 'public/members-add': { wait: 'release' } }; });
  const add = { action: 'member-add', profile: 'public', project: 'polyforge', user: 'usr_wang', role: 'writer' };
  const first = f.post(add);
  while (!(await f.calls()).some(call => call.request === 'PATCH /api/v1/projects/polyforge')) await delay(10);
  const second = await f.post({ ...add, user: 'usr_li' });
  assert.deepEqual([second.status, second.body.error, second.body.outcome], [409, '此 AIHub 正有一项项目操作进行中，请稍后再试。', 'refused']);
  assert.equal((await f.post({ ...add, profile: 'other', user: 'usr_li' })).status, 200);
  f.logout();
  await writeFile(join(f.tools, 'release'), '');
  const answered = await first;
  assert.deepEqual([answered.status, answered.body.outcome], [401, 'unknown']);
  const members = (await f.state()).hubs.public.projects[0].members;
  assert.ok(members.some((row: any) => row.user_id === 'usr_wang'), 'pf wrote it; only the answer was lost');
});

test('an unreadable Cell list or a station whose engine is not running answers an empty list with the reason', async t => {
  const f = await fixture(t, { cells: [], hubs: {} });
  await f.change(world => { world.faults = { 'cell-list': { stderr: 'boom', exit: 2 } }; });
  assert.deepEqual((await f.get(api)).body, { cells: [], unavailable: '无法读取 AIHub 列表（boom）' });
  const down = await serveRoute(t, signedIn(hubPages(withRegistry(offlinePf()), f.root)));
  const listed = await down.raw(api);
  assert.deepEqual(listed.body, { cells: [], unavailable: '无法读取 AIHub 列表（the station engine is not running）' });
  const write = await down.raw(api, { method: 'POST', body: { action: 'create', profile: 'public', name: 'demo' }, headers: { origin: 'https://station.test' } });
  assert.deepEqual([write.status, write.body.code, write.body.outcome], [503, 'DAEMON-410', 'refused']);
});

const patchArgv = 'PATCH /api/v1/projects/polyforge';
const repoPatches = async (f: Awaited<ReturnType<typeof fixture>>) =>
  (await f.calls()).filter(call => call.request === patchArgv && call.body?.repos !== undefined)
    .map(call => ({ argv: call.request, repos: call.body.repos }));

test('a project\'s detail lists its repos; a maintainer or an admin may change them, a member reads them', async t => {
  const f = await fixture(t, {
    cells: registryRows(['public', 'serving'], ['admin', 'serving']),
    hubs: { public: hub('usr_zhang'), admin: hub('usr_admin') },
  });
  await f.change(world => {
    world.hubs.public.projects[1].repos = [{ name: 'workbench', url: 'git@git.example.com:team/workbench.git' }];
  });
  const maintainer = await f.get(`${api}/detail?profile=public&project=polyforge`);
  assert.equal(maintainer.status, 200);
  assert.deepEqual(maintainer.body.repos, [{ name: 'polyforge', url: 'https://github.com/silgrid/polyforge.git' }]);
  assert.equal(maintainer.body.project.canManage, true);
  assert.equal(maintainer.body.reposBlock, undefined);

  const writer = await f.get(`${api}/detail?profile=public&project=workbench`);
  assert.deepEqual(writer.body.repos, [{ name: 'workbench', url: 'git@git.example.com:team/workbench.git' }]);
  assert.equal(writer.body.project.canManage, false);

  const admin = await f.get(`${api}/detail?profile=admin&project=secret`);
  assert.deepEqual([admin.body.repos, admin.body.project.canManage], [[], true]);
});

test('adds, re-points and removes a repo: pf reads the project afresh and writes the whole list back', async t => {
  const f = await fixture(t, { cells: registryRows(['public', 'serving'], ['admin', 'serving']), hubs: { public: hub('usr_zhang'), admin: hub('usr_admin') } });
  const target = { profile: 'public', project: 'polyforge' };
  const repos = async () => (await f.state()).hubs.public.projects[0].repos;

  const added = await f.post({ action: 'repo-add', ...target, name: 'pi-web', url: ' https://git.example.com/team/pi-web.git ' });
  assert.equal(added.status, 200);
  assert.equal(added.body.ok, true);
  assert.deepEqual(added.body.detail.repos, [
    { name: 'polyforge', url: 'https://github.com/silgrid/polyforge.git' },
    { name: 'pi-web', url: 'https://git.example.com/team/pi-web.git' },
  ]);
  assert.equal(added.body.detail.project.canManage, true);
  const requests = (await f.calls()).map(call => call.request);
  const read = requests.indexOf('GET /api/v1/projects/polyforge');
  const write = requests.indexOf(patchArgv);
  assert.ok(read >= 0 && write > read, JSON.stringify(requests));

  await f.change(world => { world.hubs.public.projects[0].repos.push({ name: 'docs', url: 'file:///srv/git/docs.git' }); });
  const edited = await f.post({ action: 'repo-edit', ...target, name: 'pi-web', was: 'https://git.example.com/team/pi-web.git',
    url: 'git@git.example.com:team/pi-web.git' });
  assert.equal(edited.status, 200);
  assert.deepEqual(await repos(), [
    { name: 'polyforge', url: 'https://github.com/silgrid/polyforge.git' },
    { name: 'pi-web', url: 'git@git.example.com:team/pi-web.git' },
    { name: 'docs', url: 'file:///srv/git/docs.git' },
  ]);

  const removed = await f.post({ action: 'repo-remove', ...target, name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git' });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body.detail.repos.map((row: any) => row.name), ['pi-web', 'docs']);
  for (const [name, was] of [['pi-web', 'git@git.example.com:team/pi-web.git'], ['docs', 'file:///srv/git/docs.git']]) {
    assert.equal((await f.post({ action: 'repo-remove', ...target, name, was })).status, 200);
  }
  assert.deepEqual(await repos(), []);

  const polyforge = { name: 'polyforge', url: 'https://github.com/silgrid/polyforge.git' };
  const docs = { name: 'docs', url: 'file:///srv/git/docs.git' };
  const piWeb = { name: 'pi-web', url: 'git@git.example.com:team/pi-web.git' };
  assert.deepEqual(await repoPatches(f), [
    { argv: patchArgv, repos: [polyforge, { name: 'pi-web', url: 'https://git.example.com/team/pi-web.git' }] },
    { argv: patchArgv, repos: [polyforge, piWeb, docs] },
    { argv: patchArgv, repos: [piWeb, docs] },
    { argv: patchArgv, repos: [docs] },
    { argv: patchArgv, repos: [] },
  ]);

  assert.equal((await f.post({ action: 'repo-add', profile: 'admin', project: 'secret', name: 'secret', url: 'https://h/s.git' })).status, 200);
});

test('a repo write is checked against the fresh list and the input before pf writes; AIHub refuses a non-maintainer', async t => {
  const f = await fixture(t, { cells: registryRows(['public', 'serving'], ['writer', 'serving']), hubs: { public: hub('usr_zhang'), writer: hub('usr_li') } });
  const target = { profile: 'public', project: 'polyforge' };

  const taken = await f.post({ action: 'repo-add', ...target, name: 'polyforge', url: 'https://h/other.git' });
  assert.deepEqual([taken.status, taken.body.error, taken.body.outcome, taken.body.field], [409, '此项目已有名为「polyforge」的仓库。', 'refused', 'name']);
  for (const action of ['repo-edit', 'repo-remove']) {
    const gone = await f.post({ action, ...target, name: 'nope', was: 'https://h/n.git', ...(action === 'repo-edit' ? { url: 'https://h/m.git' } : {}) });
    assert.deepEqual([gone.status, gone.body.error, gone.body.outcome], [409, '仓库「nope」已不在此项目中，请刷新后重试。', 'refused'], action);
  }
  assert.deepEqual(await repoPatches(f), [], 'nothing reached pf patch');

  const before = (await f.calls()).length;
  for (const [body, field] of [
    [{ action: 'repo-add', ...target, name: '', url: 'https://h/a.git' }, 'name'],
    [{ action: 'repo-add', ...target, name: '-x', url: 'https://h/a.git' }, 'name'],
    [{ action: 'repo-add', ...target, name: 'a/b', url: 'https://h/a.git' }, 'name'],
    [{ action: 'repo-add', ...target, name: 'a b', url: 'https://h/a.git' }, 'name'],
    [{ action: 'repo-add', ...target, name: 'a,b', url: 'https://h/a.git' }, 'name'],
    [{ action: 'repo-add', ...target, name: 'a=b', url: 'https://h/a.git' }, 'name'],
    [{ action: 'repo-add', ...target, name: 'a..b', url: 'https://h/a.git' }, 'name'],
    [{ action: 'repo-add', ...target, name: 'x.lock', url: 'https://h/a.git' }, 'name'],
    [{ action: 'repo-add', ...target, name: 'x'.repeat(65), url: 'https://h/a.git' }, 'name'],
    [{ action: 'repo-add', ...target, name: 'ok', url: '' }, 'url'],
    [{ action: 'repo-add', ...target, name: 'ok', url: '   ' }, 'url'],
    [{ action: 'repo-add', ...target, name: 'ok', url: 'https://h/a b.git' }, 'url'],
    [{ action: 'repo-add', ...target, name: 'ok', url: 'https://h/a\n.git' }, 'url'],
    [{ action: 'repo-add', ...target, name: 'ok', url: '-oProxyCommand=x' }, 'url'],
    [{ action: 'repo-add', ...target, name: 'ok', url: 'https://user:token@h/a.git' }, 'url'],
    [{ action: 'repo-add', ...target, name: 'ok', url: `https://h/${'x'.repeat(2048)}` }, 'url'],
    [{ action: 'repo-edit', ...target, name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git', url: 'https://h/a b.git' }, 'url'],
    [{ action: 'repo-add', ...target, name: 'ok', url: 'https://h/a.git', description: 'x'.repeat(501) }, 'description'],
    [{ action: 'repo-add', ...target, name: 'ok', url: 'https://h/a.git', description: '第一行\n第二行' }, 'description'],
    [{ action: 'repo-add', ...target, name: 'ok', url: 'https://h/a.git', description: 7 }, 'description'],
    [{ action: 'repo-edit', ...target, name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git', description: 'a\tb', wasDescription: '' }, 'description'],
    [{ action: 'repo-edit', ...target, name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git', description: '主干' }, undefined],
    [{ action: 'repo-edit', ...target, name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git', wasDescription: '' }, undefined],
    [{ action: 'repo-edit', ...target, name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git', description: '主干', wasDescription: 7 }, undefined],
    [{ action: 'repo-edit', ...target, name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git', description: '主干', wasDescription: 'x'.repeat(2001) }, undefined],
    [{ action: 'repo-edit', ...target, name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git' }, undefined],
    [{ action: 'repo-edit', ...target, name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git', url: 'https://h/a.git', description: '主干', wasDescription: '' }, undefined],
    [{ action: 'repo-remove', ...target, name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git', description: '', wasDescription: '' }, undefined],
    [{ action: 'repo-edit', ...target, name: 'polyforge', url: 'https://h/a.git' }, undefined],
    [{ action: 'repo-remove', ...target, name: 'polyforge' }, undefined],
    [{ action: 'repo-remove', ...target, name: 'polyforge', was: 7 }, undefined],
    [{ action: 'repo-add', ...target, name: 'ok' }, undefined],
    [{ action: 'repo-remove', ...target, name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git', url: 'https://h/a.git' }, undefined],
    [{ action: 'repo-add', profile: 'public', project: '-x', name: 'ok', url: 'https://h/a.git' }, undefined],
  ] as const) {
    const refused = await f.post(body);
    assert.deepEqual([refused.status, refused.body.outcome, refused.body.field], [400, 'refused', field], JSON.stringify(body));
  }
  assert.equal((await f.calls()).length, before, 'a malformed request never reaches pf');

  const denied = await f.post({ action: 'repo-add', profile: 'writer', project: 'workbench', name: 'ok', url: 'https://h/a.git' });
  assert.deepEqual([denied.status, denied.body.error, denied.body.code, denied.body.outcome],
    [403, '只有项目维护者或管理员能管理仓库。', 'AUTH-403', 'refused']);
  assert.deepEqual((await f.state()).hubs.writer.projects[1].repos, []);
});

test('repo descriptions stay as AIHub holds them on every write, are added and edited here, and leave nothing read-only', async t => {
  const f = await fixture(t, { cells: registryRows(['public', 'serving']), hubs: { public: hub('usr_zhang') } });
  const target = { profile: 'public', project: 'polyforge' };
  const polyforge = { name: 'polyforge', url: 'https://github.com/silgrid/polyforge.git', description: '主干\n代码' };
  const docs = { name: 'docs', url: 'file:///srv/git/docs.git', description: '  文档  ' };
  await f.change(world => { world.hubs.public.projects[0].repos = [polyforge, docs]; });
  const read = await f.get(`${api}/detail?profile=public&project=polyforge`);
  assert.deepEqual(read.body.repos, [{ ...polyforge, description: '主干 代码' }, { ...docs, description: '文档' }]);
  assert.equal(read.body.reposBlock, undefined);

  const added = await f.post({ action: 'repo-add', ...target, name: 'pi-web', url: 'https://h/pi-web.git', description: ' 前端 ' });
  assert.equal(added.status, 200);
  assert.deepEqual(added.body.detail.repos.at(-1), { name: 'pi-web', url: 'https://h/pi-web.git', description: '前端' });
  const piWeb = { name: 'pi-web', url: 'https://h/pi-web.git', description: '前端' };

  const moved = { ...polyforge, url: 'git@github.com:silgrid/polyforge.git' };
  assert.equal((await f.post({ action: 'repo-edit', ...target, name: 'polyforge', was: polyforge.url, url: moved.url })).status, 200);
  const edited = await f.post({ action: 'repo-edit', ...target, name: 'docs', was: docs.url, description: '文档仓库', wasDescription: '文档' });
  assert.equal(edited.status, 200);
  assert.deepEqual(edited.body.detail.repos[1], { ...docs, description: '文档仓库' });
  const cleared = await f.post({ action: 'repo-edit', ...target, name: 'pi-web', was: piWeb.url, description: '', wasDescription: '前端' });
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.body.detail.repos[2], { name: 'pi-web', url: 'https://h/pi-web.git' });
  assert.equal((await f.post({ action: 'repo-remove', ...target, name: 'docs', was: docs.url })).status, 200);

  assert.deepEqual(await repoPatches(f), [
    { argv: patchArgv, repos: [polyforge, docs, piWeb] },
    { argv: patchArgv, repos: [moved, docs, piWeb] },
    { argv: patchArgv, repos: [moved, { ...docs, description: '文档仓库' }, piWeb] },
    { argv: patchArgv, repos: [moved, { ...docs, description: '文档仓库' }, { name: 'pi-web', url: 'https://h/pi-web.git' }] },
    { argv: patchArgv, repos: [moved, { name: 'pi-web', url: 'https://h/pi-web.git' }] },
  ]);
  assert.deepEqual((await f.state()).hubs.public.projects[0].repos, [moved, { name: 'pi-web', url: 'https://h/pi-web.git' }]);
  assert.ok((await f.calls()).every(call => !call.request.includes('repos')));
});

test('a description another client changed since the page read it is not overwritten; a long one shown in full can be edited', async t => {
  const f = await fixture(t, { cells: registryRows(['public', 'serving']), hubs: { public: hub('usr_zhang') } });
  const target = { profile: 'public', project: 'polyforge', name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git' };
  await f.change(world => { world.hubs.public.projects[0].repos[0].description = '主干'; });
  assert.equal((await f.get(`${api}/detail?profile=public&project=polyforge`)).body.repos[0].description, '主干');
  await f.change(world => { world.hubs.public.projects[0].repos[0].description = '主干代码'; });
  const stale = await f.post({ action: 'repo-edit', ...target, description: '主仓库', wasDescription: '主干' });
  assert.deepEqual([stale.status, stale.body.error, stale.body.outcome], [409, '仓库「polyforge」的说明已被他人修改，请刷新后重试。', 'refused']);
  assert.deepEqual(await repoPatches(f), []);
  const moved = await f.post({ action: 'repo-edit', ...target, url: 'git@github.com:silgrid/polyforge.git' });
  assert.equal(moved.status, 200);
  assert.deepEqual((await f.state()).hubs.public.projects[0].repos,
    [{ name: 'polyforge', url: 'git@github.com:silgrid/polyforge.git', description: '主干代码' }]);

  const long = '长'.repeat(2000);
  await f.change(world => { world.hubs.public.projects[0].repos[0].description = long; });
  const shown = await f.get(`${api}/detail?profile=public&project=polyforge`);
  assert.equal(shown.body.repos[0].description, long);
  const short = await f.post({ action: 'repo-edit', ...target, was: 'git@github.com:silgrid/polyforge.git', description: '短', wasDescription: long });
  assert.equal(short.status, 200);
  assert.equal((await f.state()).hubs.public.projects[0].repos[0].description, '短');
});

test('a comma, an equals sign or two repos of one name leave the list writable; blanks at an end or a blank name or address do not', async t => {
  const f = await fixture(t, { cells: registryRows(['public', 'serving']), hubs: { public: hub('usr_zhang') } });
  const target = { profile: 'public', project: 'polyforge' };
  const odd = { name: 'a=b,c', url: 'https://h/a,b.git' };
  const twinA = { name: 'twin', url: 'https://h/a.git' };
  const twinB = { name: 'twin', url: 'https://h/b.git', description: '备份' };
  await f.change(world => { world.hubs.public.projects[0].repos = [odd, twinA, twinB]; });
  const read = await f.get(`${api}/detail?profile=public&project=polyforge`);
  assert.deepEqual([read.body.repos, read.body.reposBlock], [[odd, twinA, twinB], undefined]);
  assert.equal((await f.post({ action: 'repo-edit', ...target, name: 'twin', was: twinA.url, url: 'https://h/c.git' })).status, 200);
  assert.equal((await f.post({ action: 'repo-remove', ...target, name: 'twin', was: twinB.url })).status, 200);
  assert.equal((await f.post({ action: 'repo-add', ...target, name: 'comma', url: 'https://h/x,y.git' })).status, 200);
  assert.deepEqual((await f.state()).hubs.public.projects[0].repos,
    [odd, { name: 'twin', url: 'https://h/c.git' }, { name: 'comma', url: 'https://h/x,y.git' }]);

  await f.change(world => { world.hubs.public.projects[0].repos = [twinA, { ...twinA, description: '副本' }]; });
  const same = await f.post({ action: 'repo-remove', ...target, name: 'twin', was: twinA.url });
  assert.deepEqual([same.status, same.body.error, same.body.outcome],
    [409, '此项目有多个名称和地址都相同的仓库「twin」，无法确定要修改哪一个。', 'refused']);

  const unwritable = '此项目有仓库的名称或地址为空或带首尾空白，pf 无法原样写回，暂不能在此修改仓库。';
  for (const repos of [[{ name: 'odd', url: ' https://h/a.git' }], [{ name: 'odd ', url: 'https://h/a.git' }], [{ name: '', url: 'https://h/a.git' }]]) {
    await f.change(world => { world.hubs.public.projects[0].repos = repos; });
    const blocked = await f.get(`${api}/detail?profile=public&project=polyforge`);
    assert.equal(blocked.body.reposBlock, unwritable, JSON.stringify(repos));
    const refused = await f.post({ action: 'repo-add', ...target, name: 'ok', url: 'https://h/ok.git' });
    assert.deepEqual([refused.status, refused.body.error], [409, unwritable]);
  }
  await f.change(world => { world.hubs.public.projects[0].repos = [{ name: 'x', url: 'https://h/x.git', description: 7 }]; });
  assert.equal((await f.get(`${api}/detail?profile=public&project=polyforge`)).body.reposBlock, '无法识别此项目的仓库列表，暂不能在此修改仓库。');
  assert.equal((await repoPatches(f)).length, 3);
});

test('a repo write whose read fails writes nothing; a patch whose outcome pf cannot tell says so', async t => {
  const f = await fixture(t, { cells: registryRows(['public', 'serving']), hubs: { public: hub('usr_zhang') } });
  const add = { action: 'repo-add', profile: 'public', project: 'polyforge', name: 'pi-web', url: 'https://h/pi-web.git' };
  await f.change(world => { world.faults = { 'public/projects-get': { refuse: 'DAEMON-410', detail: 'daemon not running' } }; });
  const daemon = await f.post(add);
  assert.deepEqual([daemon.status, daemon.body.error, daemon.body.outcome], [503, '无法连接 Polyforge 服务（pf daemon），请稍后重试。', 'refused']);
  assert.deepEqual(await repoPatches(f), []);

  await f.change(world => { world.faults = { 'public/projects-patch': { refuse: 'CORE-500', detail: 'database is locked', exit: 2 } }; });
  const server = await f.post(add);
  assert.deepEqual([server.status, server.body.error, server.body.outcome], [502, '无法确认操作是否已生效，请刷新核对。', 'unknown']);
});

test('an edit or a removal of a repo someone re-pointed since the page read it writes nothing and asks for a refresh', async t => {
  const f = await fixture(t, { cells: registryRows(['public', 'serving']), hubs: { public: hub('usr_zhang') } });
  const target = { profile: 'public', project: 'polyforge', name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git' };
  await f.change(world => { world.hubs.public.projects[0].repos[0].url = 'git@github.com:silgrid/polyforge.git'; });
  const stale = '仓库「polyforge」的地址已被他人修改，请刷新后重试。';
  const edit = await f.post({ action: 'repo-edit', ...target, url: 'https://git.example.com/mirror/polyforge.git' });
  assert.deepEqual([edit.status, edit.body.error, edit.body.outcome], [409, stale, 'refused']);
  const remove = await f.post({ action: 'repo-remove', ...target });
  assert.deepEqual([remove.status, remove.body.error, remove.body.outcome], [409, stale, 'refused']);
  assert.deepEqual(await repoPatches(f), []);
  assert.deepEqual((await f.state()).hubs.public.projects[0].repos, [{ name: 'polyforge', url: 'git@github.com:silgrid/polyforge.git' }]);
  const fresh = await f.post({ action: 'repo-edit', ...target, was: 'git@github.com:silgrid/polyforge.git', url: 'https://git.example.com/mirror/polyforge.git' });
  assert.equal(fresh.status, 200);
  assert.deepEqual(fresh.body.detail.repos, [{ name: 'polyforge', url: 'https://git.example.com/mirror/polyforge.git' }]);
});

test('deactivates and restores a project: admin and maintainer may, status updates and duplicate transitions are refused', async t => {
  const f = await fixture(t, {
    cells: registryRows(['public', 'serving'], ['admin', 'serving']),
    hubs: { public: hub('usr_zhang'), admin: hub('usr_admin') },
  });
  const deactivated = await f.post({ action: 'deactivate', profile: 'public', project: 'polyforge' });
  assert.equal(deactivated.status, 200);
  assert.equal(deactivated.body.ok, true);
  assert.equal(deactivated.body.detail.project.status, 'deactivated');
  assert.ok((await f.calls()).some(call => call.profile === 'public' && call.request === 'POST /api/v1/projects/polyforge/deactivate'));

  const again = await f.post({ action: 'deactivate', profile: 'public', project: 'polyforge' });
  assert.deepEqual([again.status, again.body.error, again.body.code, again.body.reason, again.body.outcome],
    [409, '此项目已停用。', 'CORE-409', 'ALREADY_DEACTIVATED', 'refused']);

  const restored = await f.post({ action: 'restore', profile: 'public', project: 'polyforge' });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.ok, true);
  assert.equal(restored.body.detail.project.status, 'active');
  assert.ok((await f.calls()).some(call => call.profile === 'public' && call.request === 'POST /api/v1/projects/polyforge/restore'));

  const active = await f.post({ action: 'restore', profile: 'public', project: 'polyforge' });
  assert.deepEqual([active.status, active.body.error, active.body.code, active.body.reason, active.body.outcome],
    [409, '此项目当前处于启用状态，无需恢复。', 'CORE-409', 'NOT_DEACTIVATED', 'refused']);

  const adminDeactivate = await f.post({ action: 'deactivate', profile: 'admin', project: 'secret' });
  assert.equal(adminDeactivate.status, 200);
  assert.equal(adminDeactivate.body.detail.project.status, 'deactivated');
  const adminRestore = await f.post({ action: 'restore', profile: 'admin', project: 'secret' });
  assert.equal(adminRestore.status, 200);
  assert.equal(adminRestore.body.detail.project.status, 'active');

  const missing = await f.post({ action: 'deactivate', profile: 'public', project: 'no-such' });
  assert.deepEqual([missing.status, missing.body.error, missing.body.code, missing.body.outcome],
    [404, '项目不存在，或你已不是该项目的成员，请刷新后重试。', 'CORE-404', 'refused']);

  const before = (await f.calls()).length;
  for (const body of [
    { action: 'deactivate', profile: 'public' },
    { action: 'deactivate', profile: 'public', project: '-bad' },
    { action: 'deactivate', profile: 'public', project: 'polyforge', extra: true },
    { action: 'restore', profile: 'public', project: '-bad' },
    { action: 'restore', profile: 'public', project: 'polyforge', extra: true },
  ]) {
    const bad = await f.post(body);
    assert.deepEqual([bad.status, bad.body.outcome], [400, 'refused'], JSON.stringify(body));
  }
  assert.equal((await f.calls()).length, before, 'malformed lifecycle requests never reach pf');
});

test('deactivating a project with non-terminal work items is refused with every open work item listed', async t => {
  const f = await fixture(t, {
    cells: registryRows(['public', 'serving']),
    hubs: { public: hub('usr_zhang') },
  });
  await f.change(world => {
    world.hubs.public.projects[0].openWorkItems = ['polyforge#12', 'polyforge#15'];
  });
  const refused = await f.post({ action: 'deactivate', profile: 'public', project: 'polyforge' });
  assert.deepEqual([refused.status, refused.body.code, refused.body.reason, refused.body.outcome],
    [409, 'CORE-409', 'NON_TERMINAL_WORK_ITEMS', 'refused']);
  assert.equal(refused.body.error, '还有未结束的工单（polyforge#12、polyforge#15），请先处理完再停用。');
  assert.equal((await f.state()).hubs.public.projects[0].status, 'active');
});

test('writer and viewer are refused when deactivating or restoring a project', async t => {
  const f = await fixture(t, {
    cells: registryRows(['public', 'serving'], ['li', 'serving']),
    hubs: { public: hub('usr_zhang'), li: hub('usr_li') },
  });
  await f.change(world => {
    world.hubs.li.projects.find((row: any) => row.name === 'archive').members.push({ user_id: 'usr_li', role: 'writer' });
  });
  const writerDeactivate = await f.post({ action: 'deactivate', profile: 'public', project: 'workbench' });
  assert.deepEqual([writerDeactivate.status, writerDeactivate.body.error, writerDeactivate.body.code, writerDeactivate.body.outcome],
    [403, '只有项目维护者或管理员能停用项目。', 'AUTH-403', 'refused']);

  const viewerDeactivate = await f.post({ action: 'deactivate', profile: 'li', project: 'workbench' });
  assert.deepEqual([viewerDeactivate.status, viewerDeactivate.body.error, viewerDeactivate.body.code, viewerDeactivate.body.outcome],
    [403, '只有项目维护者或管理员能停用项目。', 'AUTH-403', 'refused']);

  const writerRestore = await f.post({ action: 'restore', profile: 'li', project: 'archive' });
  assert.deepEqual([writerRestore.status, writerRestore.body.error, writerRestore.body.code, writerRestore.body.outcome],
    [403, '只有项目维护者或管理员能恢复项目。', 'AUTH-403', 'refused']);

  const viewerRestore = await f.post({ action: 'restore', profile: 'public', project: 'archive' });
  assert.deepEqual([viewerRestore.status, viewerRestore.body.error, viewerRestore.body.code, viewerRestore.body.outcome],
    [403, '只有项目维护者或管理员能恢复项目。', 'AUTH-403', 'refused']);
});

test('admin lists deletedProjects and canDelete; non-admin and scoped keys never query deleted projects; old AIHub never leaks active rows', async t => {
  const f = await fixture(t, {
    cells: registryRows(['admin', 'serving'], ['member', 'serving'], ['scoped', 'serving'], ['old', 'serving']),
    hubs: {
      admin: hub('usr_admin', {
        projects: [...projects(), project('gone', [['usr_zhang', 'maintainer']], { status: 'deactivated', deleted_at: '2026-12-20T00:00:00Z' })],
      }),
      member: hub('usr_zhang', {
        projects: [...projects(), project('gone', [['usr_zhang', 'maintainer']], { status: 'deactivated', deleted_at: '2026-12-20T00:00:00Z' })],
      }),
      scoped: hub('usr_admin', { scope: 'prj_polyforge' }),
      old: hub('usr_admin', { oldAihub: 404 }),
    },
  });
  const { status, body } = await f.get(api);
  assert.equal(status, 200);
  const [adminCell, memberCell, scopedCell, oldCell] = body.cells;

  assert.ok(adminCell.projects.every((row: any) => row.canDelete === true));
  assert.equal(adminCell.projects.some((row: any) => row.name === 'gone'), false);
  assert.deepEqual(adminCell.deletedProjects.map((row: any) => [row.name, row.deletedAt, row.canDelete]), [
    ['gone', '2026-12-20T00:00:00Z', true],
  ]);

  assert.ok(memberCell.projects.every((row: any) => row.canDelete === false));
  assert.equal(memberCell.deletedProjects, undefined);

  assert.ok(scopedCell.projects.every((row: any) => row.canDelete === false));
  assert.equal(scopedCell.deletedProjects, undefined);

  assert.deepEqual(oldCell.deletedProjects, []);
  assert.equal(oldCell.projects.length, 4);

  const calls = await f.calls();
  assert.equal(calls.some(call => call.profile === 'member' && call.request.includes('deleted=1')), false);
  assert.equal(calls.some(call => call.profile === 'scoped' && call.request.includes('deleted=1')), false);
  assert.equal(calls.some(call => call.profile === 'admin' && call.request === 'GET /api/v1/projects?deleted=1'), true);
});

test('admin soft-deletes via POST /delete only, triggers workspace unbind, refuses old AIHub with 501, and restores deleted projects', async t => {
  const unbound: [string, string][] = [];
  const f = await fixture(t, {
    cells: registryRows(['admin', 'serving'], ['old404', 'serving'], ['old405', 'serving'], ['member', 'serving']),
    hubs: {
      admin: hub('usr_admin'),
      old404: hub('usr_admin', { oldAihub: 404 }),
      old405: hub('usr_admin', { oldAihub: 405 }),
      member: hub('usr_zhang'),
    },
  }, (profile, name) => { unbound.push([profile, name]); });

  const deleted = await f.post({ action: 'delete', profile: 'admin', project: 'secret' });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.ok, true);
  assert.deepEqual(unbound, [['admin', 'secret']]);
  const adminCalls = (await f.calls()).filter(call => call.profile === 'admin');
  assert.equal(adminCalls.some(call => call.request === 'POST /api/v1/projects/secret/delete'), true);
  assert.equal(adminCalls.some(call => call.request.startsWith('DELETE ')), false);

  const conflict = await f.post({ action: 'create', profile: 'admin', name: 'secret' });
  assert.deepEqual([conflict.status, conflict.body.code, conflict.body.reason, conflict.body.error, conflict.body.outcome], [
    409, 'CORE-409', 'PROJECT_DELETED', '这个名字属于一个已删除的项目，可以恢复它。', 'refused',
  ]);

  const restored = await f.post({ action: 'restore', profile: 'admin', project: 'secret' });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.detail.project.status, 'active');

  for (const profile of ['old404', 'old405']) {
    const oldReply = await f.post({ action: 'delete', profile, project: 'secret' });
    assert.deepEqual([oldReply.status, oldReply.body.error, oldReply.body.outcome], [
      501, '这台 AIHub 版本太旧，还不能删除项目，请先升级。', 'refused',
    ], profile);
  }
  assert.deepEqual(unbound, [['admin', 'secret']]);
  assert.equal((await f.calls()).some(call => call.request.startsWith('DELETE ')), false);

  const denied = await f.post({ action: 'delete', profile: 'member', project: 'polyforge' });
  assert.deepEqual([denied.status, denied.body.error, denied.body.code, denied.body.outcome], [
    403, '只有 AIHub 管理员能删除项目。', 'AUTH-403', 'refused',
  ]);

  await f.change(world => { world.hubs.admin.projects[0].openWorkItems = ['polyforge#1', 'polyforge#2']; });
  const blocked = await f.post({ action: 'delete', profile: 'admin', project: 'polyforge' });
  assert.deepEqual([blocked.status, blocked.body.code, blocked.body.reason, blocked.body.error, blocked.body.outcome], [
    409, 'CORE-409', 'NON_TERMINAL_WORK_ITEMS', '还有未结束的工单（polyforge#1、polyforge#2），请先处理完再删除。', 'refused',
  ]);
  assert.deepEqual(unbound, [['admin', 'secret']]);
});

async function coordinatedFixture(t: TestContext, initialProjects: string[] = ['lib']) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pf-projects-coord-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const ws = join(base, 'work');
  const home = join(base, 'host');
  const state = join(base, 'state');
  for (const dir of [ws, home, state]) await mkdir(dir);
  const station = fakeStation({ root: base, cells: { default: { workspaces: { [ws]: initialProjects } } } });
  const service = createWorkspaces({ pf: station.pf, root: home, state });
  const auth = new Auth('pw', state);
  const devices = createDevices({ state, password: 'pw', auth, primary: origin, revoked: () => {} });
  const pages = accounts(station.pf, home, async () => ({}), service, devices, () => {});
  const served = await serveRoute(t, signedIn(pages));
  let deleted = false;
  const projectRow = { id: 'prj_l7Q1abcdefgh', name: 'lib', work_items: 0, dry_run: false };
  station.hub('GET', '/api/v1/me', ok({ id: 'usr_admin', role: 'admin', user_type: 'human' }));
  station.hub('GET', '/api/v1/projects/{id}', req => {
    const key = req.path.split('/')[4];
    if (![projectRow.name, projectRow.id].includes(key) || deleted) return refuse('CORE-404', 'project not found');
    return ok({ id: projectRow.id, name: projectRow.name, status: 'active' });
  });
  station.hub('GET', '/api/v1/projects', req => ok({
    items: deleted === req.query.has('deleted')
      ? [{ ...projectRow, ...(deleted ? { status: 'deactivated', deleted_at: '2026-12-20T00:00:00Z' } : { status: 'active' }) }]
      : [],
    total: deleted === req.query.has('deleted') ? 1 : 0,
  }));
  station.hub('POST', '/api/v1/projects/{id}/restore', () => {
    deleted = false;
    return ok({ id: projectRow.id, name: projectRow.name, status: 'active' });
  });
  station.hub('POST', '/api/v1/projects/{id}/delete', req => {
    if (![projectRow.name, projectRow.id].includes(req.path.split('/')[4]) || deleted) {
      return refuse('CORE-404', 'project not found');
    }
    deleted = true;
    return ok(projectRow);
  });
  const del = (project = 'lib') =>
    served.raw(api, { method: 'POST', headers: { origin: origin.origin }, body: { profile: 'default', project, action: 'delete' } });
  const snapshot = () => ({
    deleted,
    projects: service.pairs().map(pair => pair.project),
    reloads: station.seen.filter(entry => entry.includes('/config/reload')).length,
  });
  return { base, ws, home, state, station, service, served, del, snapshot, projectRow, markDeleted: (value: boolean) => { deleted = value; } };
}

test('concurrent workspace bind refuses project delete before remote mutation and retry preserves unrelated bindings', async t => {
  const f = await coordinatedFixture(t, ['lib']);
  const { resolve: enter, promise: entered } = Promise.withResolvers<void>();
  const { resolve: release, promise: released } = Promise.withResolvers<void>();
  f.station.hub('GET', '/api/v1/projects/lib', ok({ name: 'lib' }));
  f.station.hub('GET', '/api/v1/projects/additional', async () => {
    enter();
    await released;
    return ok({ name: 'additional' });
  });
  const listed = await f.served.raw('/api/workspaces');
  const expectHash = listed.body.cells[0].configHash;
  const pendingBind = f.served.raw('/api/workspaces/binding', {
    method: 'PUT',
    headers: { origin: origin.origin },
    body: { path: f.ws, profile: 'default', projects: ['lib', 'additional'], expectHash },
  });
  await Promise.race([entered, pendingBind]);

  const busy = await f.del('lib');
  assert.deepEqual([busy.status, busy.body.outcome], [409, 'refused']);
  assert.equal(f.snapshot().deleted, false);

  release();
  const bound = await pendingBind;
  assert.equal(bound.status, 200);
  assert.deepEqual(f.snapshot().projects.sort(), ['additional', 'lib']);

  const retried = await f.del('lib');
  assert.equal(retried.status, 200);
  assert.deepEqual(f.snapshot(), { deleted: true, projects: ['additional'], reloads: 2 });
});

test('logout in flight during project delete still returns 401 while completing local unbind and Cell reload', async t => {
  const f = await coordinatedFixture(t, ['lib']);
  f.station.hub('POST', '/api/v1/projects/{id}/delete', () => {
    f.served.logout();
    f.markDeleted(true);
    return ok(f.projectRow);
  });
  const response = await f.del('lib');
  assert.equal(response.status, 401);
  assert.deepEqual(f.snapshot(), { deleted: true, projects: [], reloads: 1 });
});

test('restart reconciles pending project unbinds and deleting markers without misreading 404 or old hubs', async t => {
  const f = await coordinatedFixture(t, ['lib', 'keep']);
  const pendingPath = join(f.state, 'pending-project-unbinds.json');
  await writeFile(pendingPath, JSON.stringify([{ profile: 'default', project: 'lib', state: 'unbind' }]));
  const restarted = createWorkspaces({ pf: f.station.pf, root: f.home, state: f.state });
  const user = { kind: 'user' as const };
  const signal = new AbortController().signal;
  await restarted.list(user, {}, signal);
  assert.deepEqual(restarted.pairs().map(pair => pair.project), ['keep']);
  assert.equal(f.station.seen.filter(entry => entry.includes('/config/reload')).length, 1);

  await writeFile(pendingPath, JSON.stringify([{ profile: 'default', project: 'keep', state: 'deleting' }]));
  f.station.hub('GET', '/api/v1/projects', () => refuse('CORE-404', 'not found'));
  const on404 = createWorkspaces({ pf: f.station.pf, root: f.home, state: f.state });
  await on404.list(user, {}, signal);
  assert.deepEqual(on404.pairs().map(pair => pair.project), ['keep']);

  f.station.hub('GET', '/api/v1/projects', () => ok({ items: [{ id: 'prj_keep', name: 'keep', status: 'active' }], total: 1 }));
  const onOldHub = createWorkspaces({ pf: f.station.pf, root: f.home, state: f.state });
  await onOldHub.list(user, {}, signal);
  assert.deepEqual(onOldHub.pairs().map(pair => pair.project), ['keep']);

  await writeFile(pendingPath, JSON.stringify([{ profile: 'default', project: 'prj_keep', state: 'deleting' }]));
  f.station.hub('GET', '/api/v1/projects', req =>
    req.query.get('deleted') === '1'
      ? ok({ items: [{ id: 'prj_keep', name: 'keep', status: 'deactivated', deleted_at: '2026-12-20T00:00:00Z' }], total: 1 })
      : ok({ items: [], total: 0 }));
  const confirmed = createWorkspaces({ pf: f.station.pf, root: f.home, state: f.state });
  await confirmed.list(user, {}, signal);
  assert.deepEqual(confirmed.pairs().map(pair => pair.project), []);
  assert.equal(f.station.seen.filter(entry => entry.includes('/config/reload')).length, 2);
});

test('project delete respects Cell preflight refusal before remote delete and retries pending reload without reporting refusal', async t => {
  const f = await coordinatedFixture(t, ['lib']);
  let checkRefuses = true;
  f.station.route('POST', '/config/check', () => checkRefuses ? refuse('DAEMON-409', 'one task is running') : ok({ ok: true }));
  const preflight = await f.del('lib');
  assert.deepEqual([preflight.status, preflight.body.outcome], [409, 'refused']);
  assert.deepEqual(f.snapshot(), { deleted: false, projects: ['lib'], reloads: 0 });

  checkRefuses = false;
  let reloadFails = true;
  f.station.route('POST', '/config/reload', () => reloadFails ? refuse('DAEMON-409', 'one task is running') : ok({ outcomes: [] }));
  const partial = await f.del('lib');
  assert.equal(partial.status, 503);
  assert.notEqual(partial.body.outcome, 'refused');
  assert.equal(partial.body.outcome, 'unknown');
  assert.equal(partial.body.deleted, true);
  assert.equal(partial.body.unbound, true);
  assert.deepEqual(f.service.pairs().map(pair => pair.project), []);

  reloadFails = false;
  const beforeReloads = f.station.seen.filter(entry => entry.includes('/config/reload')).length;
  const afterList = await f.served.raw('/api/workspaces');
  assert.equal(afterList.status, 200);
  assert.equal(f.station.seen.filter(entry => entry.includes('/config/reload')).length, beforeReloads + 1);
});

test('deleting a project by ID unbinds its returned canonical name without touching unrelated projects', async t => {
  const f = await coordinatedFixture(t, ['lib', 'keep']);
  const response = await f.del('prj_l7Q1abcdefgh');
  assert.equal(response.status, 200);
  assert.deepEqual(f.snapshot(), { deleted: true, projects: ['keep'], reloads: 1 });
});

test('deactivate and delete refusals preserve all 180 non-terminal work item IDs in structured work_items', async t => {
  const f = await fixture(t, {
    cells: registryRows(['admin', 'serving']),
    hubs: { admin: hub('usr_admin') },
  });
  const many = Array.from({ length: 180 }, (_, index) => `polyforge#${index + 1}`);
  await f.change(world => { world.hubs.admin.projects[0].openWorkItems = many; });
  for (const action of ['deactivate', 'delete'] as const) {
    const refused = await f.post({ action, profile: 'admin', project: 'polyforge' });
    assert.deepEqual([refused.status, refused.body.code, refused.body.reason, refused.body.outcome],
      [409, 'CORE-409', 'NON_TERMINAL_WORK_ITEMS', 'refused']);
    assert.deepEqual(refused.body.work_items, many);
  }
});

test('admin receives deletedIssue when deleted-list read fails while active projects stay usable', async t => {
  const f = await fixture(t, {
    cells: registryRows(['admin', 'serving']),
    hubs: { admin: hub('usr_admin') },
    faults: { 'admin/projects-list-deleted': { refuse: 'DAEMON-503', detail: 'hub unavailable' } },
  });
  const { status, body } = await f.get(api);
  assert.equal(status, 200);
  const [cell] = body.cells;
  assert.equal(cell.projects.length, 4);
  assert.equal(cell.deletedProjects, undefined);
  assert.equal(cell.deletedIssue?.reason, 'unavailable');
  assert.equal(cell.deletedIssue?.code, 'DAEMON-503');
});

test('timed-out project delete keeps recovery intent across an early refresh until AIHub commits after restart', async t => {
  const f = await coordinatedFixture(t, ['lib']);
  const user = { kind: 'user' as const };
  const signal = new AbortController().signal;
  let committed = false;
  f.station.hub('POST', '/api/v1/projects/{id}/delete', () => refuse('HTTP-504', 'gateway timed out', {}, 504));
  f.station.hub('GET', '/api/v1/projects', req => ok({
    items: req.query.has('deleted') && committed
      ? [{ id: f.projectRow.id, name: 'lib', status: 'deactivated', deleted_at: '2026-12-20T00:00:00Z' }]
      : [],
    total: req.query.has('deleted') && committed ? 1 : 0,
  }));

  const timedOut = await f.del('lib');
  assert.equal(timedOut.body.outcome, 'unknown');
  await f.service.list(user, {}, signal);
  assert.deepEqual(f.snapshot().projects, ['lib']);
  assert.equal(f.snapshot().reloads, 0);

  committed = true;
  const restarted = createWorkspaces({ pf: f.station.pf, root: f.home, state: f.state });
  await restarted.list(user, {}, signal);
  assert.deepEqual(restarted.pairs().map(pair => pair.project), []);
  assert.equal(f.snapshot().reloads, 1);
});

test('deleting by project ID enforces Cell preflight and post-commit journal failures never report refused', async t => {
  const f = await coordinatedFixture(t, ['lib']);
  f.station.route('POST', '/config/check', refuse('DAEMON-409', 'one task is running'));
  const blocked = await f.del(f.projectRow.id);
  assert.deepEqual([blocked.status, blocked.body.outcome], [409, 'refused']);
  assert.deepEqual(f.snapshot(), { deleted: false, projects: ['lib'], reloads: 0 });

  for (const nth of [2, 3, 4]) {
    const g = await coordinatedFixture(t, ['lib']);
    let writes = 0;
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (String(to) === join(g.state, 'pending-project-unbinds.json') && ++writes === nth) {
        throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    let res;
    try {
      res = await g.del('lib');
    } finally {
      fs.renameSync = rename;
      syncBuiltinESMExports();
    }
    assert.equal(g.snapshot().deleted, true, `journal failure ${nth}`);
    assert.equal(res.status, 503, `journal failure ${nth}`);
    assert.notEqual(res.body.outcome, 'refused', `journal failure ${nth}`);
    assert.equal(res.body.outcome, 'unknown', `journal failure ${nth}`);

    const user = { kind: 'user' as const };
    const signal = new AbortController().signal;
    const restarted = createWorkspaces({ pf: g.station.pf, root: g.home, state: g.state });
    await restarted.list(user, {}, signal);
    assert.deepEqual(restarted.pairs().map(pair => pair.project), [], `reconcile after journal failure ${nth}`);
  }
});

test('pending Cell reload after project unbind preserves a fresh binding after explicit restoration', async t => {
  const f = await coordinatedFixture(t, ['lib', 'keep']);
  f.station.hub('GET', '/api/v1/projects/keep', ok({ id: 'prj_keep', name: 'keep', status: 'active' }));
  const user = { kind: 'user' as const };
  const signal = new AbortController().signal;
  let busy = true;
  f.station.route('POST', '/config/reload', () => busy ? refuse('DAEMON-409', 'one task is running') : ok({ outcomes: [] }));

  const partial = await f.del('lib');
  assert.equal(partial.status, 503);
  assert.equal(partial.body.outcome, 'unknown');
  assert.deepEqual(f.snapshot().projects, ['keep']);

  const restored = await f.served.raw(api, {
    method: 'POST',
    headers: { origin: origin.origin },
    body: { profile: 'default', project: 'lib', action: 'restore' },
  });
  assert.equal(restored.status, 200);
  assert.equal(f.snapshot().deleted, false);

  const expectHash = (await f.service.list(user, {}, signal)).cells[0].configHash;
  busy = false;
  await f.service.bind(user, { body: { path: f.ws, profile: 'default', projects: ['keep', 'lib'], expectHash }, verify() {} }, signal);
  assert.deepEqual(f.snapshot().projects.sort(), ['keep', 'lib']);

  await f.service.list(user, {}, signal);
  assert.deepEqual(f.snapshot().projects.sort(), ['keep', 'lib']);

  const reloadOnlyPath = join(f.state, 'pending-project-unbinds.json');
  await writeFile(reloadOnlyPath, JSON.stringify([{ profile: 'default', project: 'lib', state: 'reload' }]));
  const beforeReloads = f.snapshot().reloads;
  const restarted = createWorkspaces({ pf: f.station.pf, root: f.home, state: f.state });
  await restarted.list(user, {}, signal);
  assert.deepEqual(restarted.pairs().map(pair => pair.project).sort(), ['keep', 'lib']);
  assert.equal(f.snapshot().reloads, beforeReloads + 1);
});

test('logout while Cell preflight is in flight aborts before dispatching remote project delete', async t => {
  const f = await coordinatedFixture(t, ['lib']);
  f.station.route('POST', '/config/check', () => {
    f.served.logout();
    return ok({ ok: true });
  });
  const response = await f.del('lib');
  assert.equal(response.status, 401);
  assert.equal(response.body.accepted, false);
  assert.equal(response.body.outcome, 'refused');
  assert.deepEqual(f.snapshot(), { deleted: false, projects: ['lib'], reloads: 0 });
});

test('declined retry, unrelated workspace bind and explicit restore preserve or clear pending delete markers accurately', async t => {
  const user = { kind: 'user' as const };
  const signal = new AbortController().signal;

  const f1 = await coordinatedFixture(t, ['lib']);
  let committed1 = false;
  f1.station.hub('GET', '/api/v1/projects/{id}', () =>
    committed1 ? refuse('CORE-404', 'project not found') : ok({ id: f1.projectRow.id, name: 'lib', status: 'active' }));
  f1.station.hub('POST', '/api/v1/projects/{id}/delete', () =>
    committed1 ? refuse('CORE-404', 'project not found') : refuse('HTTP-504', 'gateway timed out', {}, 504));
  f1.station.hub('GET', '/api/v1/projects', req => ok({
    items: req.query.has('deleted') && committed1
      ? [{ id: f1.projectRow.id, name: 'lib', status: 'deactivated', deleted_at: '2026-12-20T00:00:00Z' }]
      : [],
    total: req.query.has('deleted') && committed1 ? 1 : 0,
  }));
  const first = await f1.del('lib');
  assert.equal(first.body.outcome, 'unknown');
  await f1.service.list(user, {}, signal);
  assert.deepEqual(f1.snapshot().projects, ['lib']);
  committed1 = true;
  const retry = await f1.del('lib');
  assert.deepEqual([retry.status, retry.body.outcome], [404, 'refused']);
  const restarted1 = createWorkspaces({ pf: f1.station.pf, root: f1.home, state: f1.state });
  await restarted1.list(user, {}, signal);
  assert.deepEqual(restarted1.pairs().map(pair => pair.project), []);
  assert.equal(f1.snapshot().reloads, 1);

  const f2 = await coordinatedFixture(t, ['lib']);
  let committed2 = false;
  f2.station.hub('POST', '/api/v1/projects/{id}/delete', () => refuse('HTTP-504', 'gateway timed out', {}, 504));
  f2.station.hub('GET', '/api/v1/projects/additional', ok({ id: 'prj_additional', name: 'additional', status: 'active' }));
  f2.station.hub('GET', '/api/v1/projects', req => ok({
    items: req.query.has('deleted') && committed2
      ? [{ id: f2.projectRow.id, name: 'lib', status: 'deactivated', deleted_at: '2026-12-20T00:00:00Z' }]
      : [],
    total: req.query.has('deleted') && committed2 ? 1 : 0,
  }));
  const timedOut2 = await f2.del('lib');
  assert.equal(timedOut2.body.outcome, 'unknown');
  const expectHash = (await f2.service.list(user, {}, signal)).cells[0].configHash;
  await f2.service.bind(user, {
    body: { path: f2.ws, profile: 'default', projects: ['lib', 'additional'], expectHash },
    verify() {},
  }, signal);
  assert.deepEqual(f2.snapshot().projects.sort(), ['additional', 'lib']);
  committed2 = true;
  const restarted2 = createWorkspaces({ pf: f2.station.pf, root: f2.home, state: f2.state });
  await restarted2.list(user, {}, signal);
  assert.deepEqual(restarted2.pairs().map(pair => pair.project), ['additional']);

  const f3 = await coordinatedFixture(t, ['lib']);
  await writeFile(join(f3.state, 'pending-project-unbinds.json'), JSON.stringify([
    { profile: 'default', project: 'lib', state: 'unbind' },
    { profile: 'default', project: 'other', state: 'reload' },
  ]));
  const svc3 = createWorkspaces({ pf: f3.station.pf, root: f3.home, state: f3.state });
  const auth3 = new Auth('pw', f3.state);
  const dev3 = createDevices({ state: f3.state, password: 'pw', auth: auth3, primary: origin, revoked: () => {} });
  const served3 = await serveRoute(t, signedIn(accounts(f3.station.pf, f3.home, async () => ({}), svc3, dev3, () => {})));
  const restored = await served3.raw(api, {
    method: 'POST',
    headers: { origin: origin.origin },
    body: { profile: 'default', project: 'lib', action: 'restore' },
  });
  assert.equal(restored.status, 200);
  await svc3.list(user, {}, signal);
  assert.deepEqual(svc3.pairs().map(pair => pair.project), ['lib']);
  assert.equal(f3.station.seen.filter(entry => entry.includes('/config/reload')).length, 1);
});

test('rate-limited or unreadable ID lookup refuses before delete while missing IDs and old AIHub keep their errors', async t => {
  const f1 = await coordinatedFixture(t, ['lib']);
  let lookups = 0;
  f1.station.hub('GET', '/api/v1/projects/{id}', () =>
    ++lookups === 1 ? { status: 429, text: 'Too Many Requests' } : ok({ id: f1.projectRow.id, name: 'lib', status: 'active' }));
  f1.station.route('POST', '/config/check', refuse('DAEMON-409', 'one task is running'));
  const limited = await f1.del(f1.projectRow.id);
  assert.deepEqual([limited.status, limited.body.outcome], [429, 'refused']);
  assert.deepEqual(f1.snapshot(), { deleted: false, projects: ['lib'], reloads: 0 });
  assert.equal(f1.station.seen.some(entry => entry.includes('/delete')), false);

  const f2 = await coordinatedFixture(t, ['lib']);
  f2.station.hub('GET', '/api/v1/projects/{id}', ok({ id: f2.projectRow.id }));
  const unreadable = await f2.del(f2.projectRow.id);
  assert.deepEqual([unreadable.status, unreadable.body.outcome], [502, 'refused']);
  assert.deepEqual(f2.snapshot(), { deleted: false, projects: ['lib'], reloads: 0 });

  const f3 = await coordinatedFixture(t, ['lib']);
  const missing = await f3.del('prj_missing00000');
  assert.deepEqual([missing.status, missing.body.code, missing.body.outcome], [404, 'CORE-404', 'refused']);

  const f4 = await coordinatedFixture(t, ['lib']);
  f4.station.hub('GET', '/api/v1/projects/{id}', () => ok({ id: 'prj_unbound0000', name: 'unbound', status: 'active' }));
  f4.station.hub('POST', '/api/v1/projects/{id}/delete', () => ({ status: 404, text: '404 page not found\n' }));
  const oldHub = await f4.del('prj_unbound0000');
  assert.deepEqual([oldHub.status, oldHub.body.outcome], [501, 'refused']);
  assert.deepEqual(f4.snapshot(), { deleted: false, projects: ['lib'], reloads: 0 });
});
