// carries: apps/workstation/service/projects.ts apps/workstation/service/pf-run.ts apps/workstation/service/test/pf-fixture.ts
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createProjectsRoute } from '../projects.ts';
import { fixturePf, offlinePf } from './pf-fixture.ts';
import { serveRoute } from './data-routes.ts';

const origin = new URL('https://station.test');
const api = '/api/settings/projects';
const users = [
  { id: 'usr_admin', display_name: '管理员甲', user_type: 'human', role: 'admin' },
  { id: 'usr_zhang', display_name: '张三', user_type: 'human', role: 'writer' },
  { id: 'usr_li', display_name: '李四', user_type: 'human', role: 'writer' },
  { id: 'usr_li2', display_name: '李四', user_type: 'human', role: 'writer' },
  { id: 'usr_wang', display_name: '王五', user_type: 'human', role: 'writer' },
  { id: 'usr_bot', display_name: 'build-bot', user_type: 'machine', role: 'writer' },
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
/** A hub per Cell: who the Cell's key is, and the AIHub world it sees. */
const hub = (me: string, extra: Record<string, unknown> = {}) => ({ me, users, projects: projects(), ...extra });

type Call = { argv: string[]; cwd: string; stdin?: string; leakedEnv: string[] };

async function fixture(t: TestContext, world: Record<string, any>) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pf-projects-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'workspace');
  const tools = join(base, 'tools');
  await mkdir(root);
  await mkdir(tools);
  const bin = join(tools, 'pf');
  await copyFile(new URL('./fixtures/pf-projects.mjs', import.meta.url), bin);
  await chmod(bin, 0o700);
  const stateFile = join(tools, 'hub.json');
  await writeFile(stateFile, JSON.stringify(world));
  const served = await serveRoute(t, createProjectsRoute({ pf: fixturePf(bin), cwd: root }));
  const calls = async (): Promise<Call[]> => {
    const text = await readFile(join(tools, 'calls.jsonl'), 'utf8').catch(() => '');
    return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  };
  const state = async () => JSON.parse(await readFile(stateFile, 'utf8'));
  const change = async (edit: (value: Record<string, any>) => void) => {
    const value = await state();
    edit(value);
    await writeFile(stateFile, JSON.stringify(value));
  };
  const post = (body: unknown, headers: Record<string, string> = { origin: origin.origin }) =>
    served.raw(api, { method: 'POST', body, headers });
  return { ...served, root, bin, tools, calls, state, change, post, get: (path: string) => served.raw(path) };
}

const cells = (...rows: [string, string][]) => rows.map(([profile, state]) => ({ profile, state, server: `https://${profile}.example.com:443` }));

test('lists each Cell\'s projects with my role, member count and rights; pf runs per Cell with --profile and --json only', async t => {
  const f = await fixture(t, {
    cells: cells(['public', 'serving'], ['team', 'degraded'], ['broken', 'invalid'], ['legacy', 'serving'], ['legacy-admin', 'serving']),
    hubs: {
      public: hub('usr_zhang'),
      team: hub('usr_admin'),
      legacy: hub('usr_zhang', { old: true }),
      'legacy-admin': hub('usr_admin', { old: true }),
    },
  });
  const { status, body } = await f.get(api);
  assert.equal(status, 200);
  const [pub, team, broken, legacy, legacyAdmin] = body.cells;

  assert.deepEqual(pub.me, { id: 'usr_zhang', displayName: '张三', kind: 'human', admin: false });
  assert.equal(pub.server, 'https://public.example.com');
  assert.equal(pub.canCreate, true);
  // A member sees the projects they belong to: maintainer, writer, viewer; a deactivated one comes last.
  assert.deepEqual(pub.projects.map((row: any) => [row.name, row.myRole, row.memberCount, row.canManage, row.status]), [
    ['polyforge', 'maintainer', 3, true, 'active'],
    ['workbench', 'writer', 3, false, 'active'],
    ['archive', 'viewer', 1, false, 'deactivated'],
  ]);
  assert.equal(pub.projects[0].description, '主仓库');

  // An admin sees every project and manages each, member or not.
  assert.equal(team.me.admin, true);
  assert.deepEqual(team.projects.map((row: any) => [row.name, row.myRole, row.canManage]),
    [['polyforge', null, true], ['secret', null, true], ['workbench', null, true], ['archive', null, true]]);

  assert.deepEqual(broken, { profile: 'broken', state: 'invalid', server: 'https://broken.example.com', canCreate: false,
    createBlock: '此 AIHub 当前未运行，无法读取项目。', issue: { reason: 'inactive', error: '此 AIHub 当前未运行，无法读取项目。' } });

  // An AIHub without project management: no /api/v1/me, and a member's list is refused (before polyforge#290).
  // Transition: deleted with projects.ts's old-AIHub reading at the v0.3.0 release. Its reason names the missing
  // whoami, as the team-messages page words it (projects.ts whoamiUnsupported).
  assert.equal(legacy.issue.reason, 'unsupported');
  assert.equal(legacy.issue.error, '这个 AIHub 版本不支持识别本人账号（缺 whoami），请升级 AIHub。');
  assert.equal(legacy.issue.code, 'HTTP-404');
  assert.equal(legacy.canCreate, false);
  assert.equal(legacy.projects, undefined);
  // Its admin still reads the list, shown read-only.
  assert.equal(legacyAdmin.issue.reason, 'unsupported');
  assert.deepEqual(legacyAdmin.projects.map((row: any) => [row.name, row.canManage, row.memberCount]),
    [['polyforge', false, 3], ['secret', false, 1], ['workbench', false, 3], ['archive', false, 1]]);

  const all = await f.calls();
  assert.deepEqual(all[0].argv, ['--json', 'cell', 'list']);
  for (const call of all.slice(1)) {
    assert.equal(call.argv[0], '--profile');
    assert.equal(call.argv[2], '--json');
    assert.notEqual(call.argv[1], 'broken', 'a Cell that is not serving is not asked');
  }
  assert.ok(all.every(call => call.cwd === f.root && call.leakedEnv.length === 0));
  assert.deepEqual(all.filter(call => call.argv[1] === 'public').map(call => call.argv.slice(3)).sort(),
    [['projects', 'list', '--show-deactivated'], ['whoami']]);
});

test('who may create a project: a human with an unscoped key; a machine or a scoped key is told why not', async t => {
  const f = await fixture(t, {
    cells: cells(['human', 'serving'], ['machine', 'serving'], ['scoped', 'serving']),
    hubs: { human: hub('usr_wang'), machine: hub('usr_bot'), scoped: hub('usr_zhang', { scope: 'prj_polyforge' }) },
  });
  const { body } = await f.get(api);
  const [human, machine, scoped] = body.cells;
  assert.equal(human.canCreate, true);
  assert.equal(machine.me.kind, 'machine');
  assert.equal(machine.canCreate, false);
  assert.equal(machine.createBlock, '机器账号不能新建项目。');
  assert.equal(scoped.canCreate, false);
  assert.equal(scoped.me.projectScope, 'prj_polyforge');
  assert.equal(scoped.createBlock, '此 AIHub 连接的密钥只限一个项目，不能新建项目。');
  assert.deepEqual(scoped.projects.map((row: any) => row.name), ['polyforge']);
});

test('a project\'s detail: members with display name, type and role, and what the page may offer by my role', async t => {
  const f = await fixture(t, {
    cells: cells(['public', 'serving'], ['legacy', 'serving']),
    hubs: { public: hub('usr_zhang'), legacy: hub('usr_admin', { old: true }) },
  });
  const detail = (profile: string, name: string) => f.get(`${api}/detail?profile=${profile}&project=${name}`);

  const maintainer = await detail('public', 'polyforge');
  assert.equal(maintainer.status, 200);
  assert.deepEqual(maintainer.body.project, { id: 'prj_polyforge', name: 'polyforge', status: 'active', description: '主仓库',
    myRole: 'maintainer', memberCount: 3, canManage: true });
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

  // An old AIHub: rows without names, read-only, and the reason.
  const old = await detail('legacy', 'polyforge');
  assert.equal(old.status, 200);
  assert.equal(old.body.project.canManage, false);
  assert.equal(old.body.issue.reason, 'unsupported');
  assert.deepEqual(old.body.members[0], { id: 'usr_zhang', displayName: 'usr_zhang', kind: 'unknown', role: 'maintainer', me: false });

  for (const query of ['', '?profile=public', '?profile=public&project=a&x=1', '?profile=BAD&project=a', '?profile=public&project=-x']) {
    assert.equal((await f.get(`${api}/detail${query}`)).status, 400, query);
  }
});

test('creates a project whose creator is its maintainer; names and rights are checked, refusals worded', async t => {
  const f = await fixture(t, {
    cells: cells(['public', 'serving'], ['machine', 'serving'], ['legacy', 'serving']),
    hubs: { public: hub('usr_li'), machine: hub('usr_bot'), legacy: hub('usr_li', { old: true }) },
  });
  const created = await f.post({ action: 'create', profile: 'public', name: 'demo', description: '  试验项目 ' });
  assert.equal(created.status, 200);
  assert.equal(created.body.ok, true);
  assert.deepEqual(created.body.detail.project, { id: 'prj_demo', name: 'demo', status: 'active', description: '试验项目',
    myRole: 'maintainer', memberCount: 1, canManage: true });
  const write = (await f.calls()).find(call => call.argv.includes('create'));
  assert.deepEqual(write?.argv, ['--profile', 'public', '--json', 'projects', 'create', '--name=demo', '--description=试验项目']);

  const taken = await f.post({ action: 'create', profile: 'public', name: 'demo' });
  assert.deepEqual([taken.status, taken.body.error, taken.body.code, taken.body.ok, taken.body.outcome],
    [409, '项目名已被占用，请换一个名称。', 'CORE-409', false, 'refused']);

  const machine = await f.post({ action: 'create', profile: 'machine', name: 'bots' });
  assert.deepEqual([machine.status, machine.body.error, machine.body.outcome],
    [403, '此 AIHub 账号不能新建项目（机器账号或只限一个项目的密钥）。', 'refused']);

  const legacy = await f.post({ action: 'create', profile: 'legacy', name: 'old-one' });
  assert.equal(legacy.status, 403);

  const before = (await f.calls()).length;
  for (const body of [
    { action: 'create', profile: 'public', name: 'Demo' },
    { action: 'create', profile: 'public', name: '-x' },
    { action: 'create', profile: 'public', name: 'x'.repeat(41) },
    { action: 'create', profile: 'public', name: 'ok', description: 'a\nb' },
    { action: 'create', profile: 'public', name: 'ok', extra: 1 },
    { action: 'delete', profile: 'public', project: 'demo' },
  ]) {
    const refused = await f.post(body);
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.equal(refused.body.outcome, 'refused');
  }
  assert.equal((await f.calls()).length, before, 'a malformed request never reaches pf');
});

test('adds a member, changes a role and removes one; only a maintainer or admin may, and the last maintainer stays', async t => {
  const f = await fixture(t, {
    cells: cells(['public', 'serving'], ['viewer', 'serving'], ['admin', 'serving']),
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
  const argv = (await f.calls()).filter(call => call.argv[4] === 'members').map(call => call.argv.slice(3));
  assert.deepEqual(argv, [
    ['projects', 'members', 'add', 'polyforge', '--user=usr_wang', '--role=viewer'],
    ['projects', 'members', 'set-role', 'polyforge', '--user=usr_wang', '--role=maintainer'],
    ['projects', 'members', 'remove', 'polyforge', '--user=usr_li'],
  ]);

  // A writer or viewer of the project may not manage it.
  const denied = await f.post({ action: 'member-add', profile: 'viewer', project: 'workbench', user: 'usr_bot', role: 'writer' });
  assert.deepEqual([denied.status, denied.body.error, denied.body.code, denied.body.outcome],
    [403, '只有项目维护者或管理员能管理成员。', 'AUTH-403', 'refused']);

  // The last maintainer can be neither demoted nor removed, by a maintainer or an admin.
  const solo = { profile: 'admin', project: 'secret', user: 'usr_wang' };
  for (const body of [{ action: 'member-role', ...solo, role: 'writer' }, { action: 'member-remove', ...solo }]) {
    const refused = await f.post(body);
    assert.deepEqual([refused.status, refused.body.error, refused.body.reason, refused.body.outcome],
      [409, '项目至少要保留一名维护者。', 'LAST_MAINTAINER', 'refused']);
    assert.match(refused.body.detail, /^CORE-409: project "secret" would be left without a maintainer/);
  }
  const secret = (await f.state()).hubs.admin.projects.find((row: any) => row.name === 'secret');
  assert.deepEqual(secret.members, [{ user_id: 'usr_wang', role: 'maintainer' }]);

  // pf's own refusal of a role change for someone no longer a member.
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

test('searches people by display name for the picker; a non-maintainer and an old AIHub are told why not', async t => {
  const f = await fixture(t, {
    cells: cells(['public', 'serving'], ['writer', 'serving'], ['legacy', 'serving']),
    hubs: { public: hub('usr_zhang'), writer: hub('usr_li'), legacy: hub('usr_admin', { old: true }) },
  });
  const found = await f.get(`${api}/users?profile=public&q=${encodeURIComponent(' 李 ')}`);
  assert.equal(found.status, 200);
  assert.deepEqual(found.body, { users: [{ id: 'usr_li', displayName: '李四' }, { id: 'usr_li2', displayName: '李四' }], total: 2 });
  // Only people: the machine user matches the text and is not listed.
  assert.deepEqual((await f.get(`${api}/users?profile=public&q=bot`)).body, { users: [], total: 0 });
  // A leading dash would read as a flag: pf gets the text without it.
  await f.get(`${api}/users?profile=public&q=--wang`);
  assert.deepEqual((await f.calls()).at(-1)?.argv.slice(3), ['users', 'search', 'wang']);

  const writer = await f.get(`${api}/users?profile=writer&q=a`);
  assert.deepEqual([writer.status, writer.body.error], [403, '只有项目维护者或管理员能搜索用户。']);
  const legacy = await f.get(`${api}/users?profile=legacy&q=a`);
  assert.deepEqual([legacy.status, legacy.body.error, legacy.body.unsupported], [501, 'AIHub 版本过旧，不支持项目管理。', true]);
  for (const q of ['', '%20', '---', 'x'.repeat(65)]) assert.equal((await f.get(`${api}/users?profile=public&q=${q}`)).status, 400, q);
});

test('pf failures: a daemon or pf that cannot answer, a write whose outcome is unknown, and a write without the host\'s Origin', async t => {
  const f = await fixture(t, { cells: cells(['public', 'serving']), hubs: { public: hub('usr_zhang') } });
  const add = { action: 'member-add', profile: 'public', project: 'polyforge', user: 'usr_wang', role: 'writer' };

  await f.change(world => { world.faults = { 'public/members-add': { refuse: 'DAEMON-410', detail: 'daemon not running' } }; });
  const daemon = await f.post(add);
  assert.deepEqual([daemon.status, daemon.body.error, daemon.body.outcome], [503, '无法连接 Polyforge 服务（pf daemon），请稍后重试。', 'refused']);

  await f.change(world => { world.faults = { 'public/members-add': { refuse: 'CORE-500', detail: 'database is locked', exit: 2 } }; });
  const server = await f.post(add);
  assert.deepEqual([server.status, server.body.error, server.body.outcome, server.body.detail],
    [502, '无法确认操作是否已生效，请刷新核对。', 'unknown', 'CORE-500: database is locked']);

  await f.change(world => { world.faults = { 'public/members-add': { garbage: true } }; });
  assert.equal((await f.post(add)).body.outcome, 'unknown');

  await f.change(world => { world.faults = { 'public/members-add': { refuse: 'AUTH-401', detail: 'invalid api key' } }; });
  const key = await f.post(add);
  assert.deepEqual([key.status, key.body.error], [502, 'AIHub 不接受此 AIHub 连接的密钥，请在「AIHub」标签更换 Token。']);

  // A Cell whose whoami fails for another reason keeps its list, without rights, and says why.
  await f.change(world => { world.faults = { 'public/whoami': { refuse: 'DAEMON-503', detail: 'upstream unreachable' } }; });
  const listed = (await f.get(api)).body.cells[0];
  assert.equal(listed.issue.error, '无法连接 Polyforge 服务（pf daemon），请稍后重试。');
  assert.equal(listed.canCreate, false);
  assert.ok(listed.projects.every((row: any) => row.canManage === false));

  await f.change(world => { world.faults = {}; });
  const before = (await f.calls()).length;
  const foreign = await f.post(add, {});
  assert.deepEqual([foreign.status, foreign.body.error, foreign.body.outcome], [403, '请求须来自本主机页面。', 'refused']);
  assert.equal((await f.post(add, { origin: 'https://elsewhere.test' })).status, 403);
  assert.equal((await f.raw(`${api}?x=1`, { method: 'POST', body: add, headers: { origin: origin.origin } })).status, 400);
  assert.equal((await f.calls()).length, before);
  assert.equal((await f.raw(api, { method: 'DELETE' })).status, 405);
});

test('one project write per Cell at a time; a login that ends during a write leaves its outcome unknown', async t => {
  const f = await fixture(t, { cells: cells(['public', 'serving'], ['other', 'serving']), hubs: { public: hub('usr_zhang'), other: hub('usr_admin') } });
  await f.change(world => { world.faults = { 'public/members-add': { wait: 'release' } }; });
  const add = { action: 'member-add', profile: 'public', project: 'polyforge', user: 'usr_wang', role: 'writer' };
  const first = f.post(add);
  while (!(await f.calls()).some(call => call.argv.includes('add'))) await delay(10);
  const second = await f.post({ ...add, user: 'usr_li' });
  assert.deepEqual([second.status, second.body.error, second.body.outcome], [409, '此 AIHub 正有一项项目操作进行中，请稍后再试。', 'refused']);
  // Another Cell is not held.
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
  const down = await serveRoute(t, createProjectsRoute({ pf: offlinePf(), cwd: f.root }));
  const listed = await down.raw(api);
  assert.deepEqual(listed.body, { cells: [], unavailable: '无法读取 AIHub 列表（the station engine is not running）' });
  const write = await down.raw(api, { method: 'POST', body: { action: 'create', profile: 'public', name: 'demo' }, headers: { origin: 'https://station.test' } });
  assert.deepEqual([write.status, write.body.code, write.body.outcome], [503, 'DAEMON-410', 'refused']);
});

// 仓库 (the project's task-repo inventory, AIHub projects.repos): read with `pf projects get`, changed with
// `pf projects patch <p> --repos-json=-` and the list as JSON on stdin, which replaces the whole list, descriptions
// included — so every change starts from a fresh read. `repos`: the list each patch wrote.
const patchArgv = ['projects', 'patch', 'polyforge', '--repos-json=-'];
const repoPatches = async (f: Awaited<ReturnType<typeof fixture>>) =>
  (await f.calls()).filter(call => call.argv[3] === 'projects' && call.argv[4] === 'patch')
    .map(call => ({ argv: call.argv.slice(3), repos: call.stdin === undefined ? undefined : JSON.parse(call.stdin) }));

test('a project\'s detail lists its repos; a maintainer or an admin may change them, a member reads them', async t => {
  const f = await fixture(t, {
    cells: cells(['public', 'serving'], ['admin', 'serving']),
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

  // An admin manages a project it is not a member of; a project without repos answers an empty list.
  const admin = await f.get(`${api}/detail?profile=admin&project=secret`);
  assert.deepEqual([admin.body.repos, admin.body.project.canManage], [[], true]);
});

test('adds, re-points and removes a repo: pf reads the project afresh and writes the whole list back', async t => {
  const f = await fixture(t, { cells: cells(['public', 'serving'], ['admin', 'serving']), hubs: { public: hub('usr_zhang'), admin: hub('usr_admin') } });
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
  // The read comes first (the list as AIHub has it now), then the one write naming every repo.
  const argv = (await f.calls()).map(call => call.argv.slice(3));
  const read = argv.findIndex(call => call[0] === 'projects' && call[1] === 'get' && call[2] === 'polyforge');
  const write = argv.findIndex(call => call[0] === 'projects' && call[1] === 'patch');
  assert.ok(read >= 0 && write > read, JSON.stringify(argv));

  // Someone adds a repo behind the page's back: the next write keeps it.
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
    // The last repo removed: an explicit empty list.
    { argv: patchArgv, repos: [] },
  ]);

  // An admin changes a project it is not a member of.
  assert.equal((await f.post({ action: 'repo-add', profile: 'admin', project: 'secret', name: 'secret', url: 'https://h/s.git' })).status, 200);
});

test('a repo write is checked against the fresh list and the input before pf writes; AIHub refuses a non-maintainer', async t => {
  const f = await fixture(t, { cells: cells(['public', 'serving'], ['writer', 'serving']), hubs: { public: hub('usr_zhang'), writer: hub('usr_li') } });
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
    // A description: one line of at most 500 characters, a string.
    [{ action: 'repo-add', ...target, name: 'ok', url: 'https://h/a.git', description: 'x'.repeat(501) }, 'description'],
    [{ action: 'repo-add', ...target, name: 'ok', url: 'https://h/a.git', description: '第一行\n第二行' }, 'description'],
    [{ action: 'repo-add', ...target, name: 'ok', url: 'https://h/a.git', description: 7 }, 'description'],
    [{ action: 'repo-edit', ...target, name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git', description: 'a\tb', wasDescription: '' }, 'description'],
    // A description change names the description the page showed; an edit changes the address or the description.
    [{ action: 'repo-edit', ...target, name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git', description: '主干' }, undefined],
    [{ action: 'repo-edit', ...target, name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git', wasDescription: '' }, undefined],
    [{ action: 'repo-edit', ...target, name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git', description: '主干', wasDescription: 7 }, undefined],
    [{ action: 'repo-edit', ...target, name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git', description: '主干', wasDescription: 'x'.repeat(2001) }, undefined],
    [{ action: 'repo-edit', ...target, name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git' }, undefined],
    [{ action: 'repo-edit', ...target, name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git', url: 'https://h/a.git', description: '主干', wasDescription: '' }, undefined],
    [{ action: 'repo-remove', ...target, name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git', description: '', wasDescription: '' }, undefined],
    // An edit or a removal names the address the page showed.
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

  // A writer of the project: AIHub refuses the write, in the host's words.
  const denied = await f.post({ action: 'repo-add', profile: 'writer', project: 'workbench', name: 'ok', url: 'https://h/a.git' });
  assert.deepEqual([denied.status, denied.body.error, denied.body.code, denied.body.outcome],
    [403, '只有项目维护者或管理员能管理仓库。', 'AUTH-403', 'refused']);
  assert.deepEqual((await f.state()).hubs.writer.projects[1].repos, []);
});

test('repo descriptions stay as AIHub holds them on every write, are added and edited here, and leave nothing read-only', async t => {
  const f = await fixture(t, { cells: cells(['public', 'serving']), hubs: { public: hub('usr_zhang') } });
  const target = { profile: 'public', project: 'polyforge' };
  // Descriptions written through the API: the page shows them on one line, a write keeps them byte for byte.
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

  // A new address keeps the repo's description as AIHub holds it, not as the page shows it.
  const moved = { ...polyforge, url: 'git@github.com:silgrid/polyforge.git' };
  assert.equal((await f.post({ action: 'repo-edit', ...target, name: 'polyforge', was: polyforge.url, url: moved.url })).status, 200);
  // A description is changed, and cleared, naming the one the page showed.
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
  // The list travels on stdin only: no argv names a repo.
  assert.ok((await f.calls()).every(call => !call.argv.some(arg => arg.startsWith('--repos='))));
});

test('a description another client changed since the page read it is not overwritten; a long one shown in full can be edited', async t => {
  const f = await fixture(t, { cells: cells(['public', 'serving']), hubs: { public: hub('usr_zhang') } });
  const target = { profile: 'public', project: 'polyforge', name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git' };
  await f.change(world => { world.hubs.public.projects[0].repos[0].description = '主干'; });
  assert.equal((await f.get(`${api}/detail?profile=public&project=polyforge`)).body.repos[0].description, '主干');
  await f.change(world => { world.hubs.public.projects[0].repos[0].description = '主干代码'; });
  const stale = await f.post({ action: 'repo-edit', ...target, description: '主仓库', wasDescription: '主干' });
  assert.deepEqual([stale.status, stale.body.error, stale.body.outcome], [409, '仓库「polyforge」的说明已被他人修改，请刷新后重试。', 'refused']);
  assert.deepEqual(await repoPatches(f), []);
  // A new address alone does not touch the description: the other client's stays.
  const moved = await f.post({ action: 'repo-edit', ...target, url: 'git@github.com:silgrid/polyforge.git' });
  assert.equal(moved.status, 200);
  assert.deepEqual((await f.state()).hubs.public.projects[0].repos,
    [{ name: 'polyforge', url: 'git@github.com:silgrid/polyforge.git', description: '主干代码' }]);

  // The page shows up to 2000 characters and names them back: a request well past the old 4 KiB.
  const long = '长'.repeat(2000);
  await f.change(world => { world.hubs.public.projects[0].repos[0].description = long; });
  const shown = await f.get(`${api}/detail?profile=public&project=polyforge`);
  assert.equal(shown.body.repos[0].description, long);
  const short = await f.post({ action: 'repo-edit', ...target, was: 'git@github.com:silgrid/polyforge.git', description: '短', wasDescription: long });
  assert.equal(short.status, 200);
  assert.equal((await f.state()).hubs.public.projects[0].repos[0].description, '短');
});

test('a comma, an equals sign or two repos of one name leave the list writable; blanks at an end or a blank name or address do not', async t => {
  const f = await fixture(t, { cells: cells(['public', 'serving']), hubs: { public: hub('usr_zhang') } });
  const target = { profile: 'public', project: 'polyforge' };
  const odd = { name: 'a=b,c', url: 'https://h/a,b.git' };
  const twinA = { name: 'twin', url: 'https://h/a.git' };
  const twinB = { name: 'twin', url: 'https://h/b.git', description: '备份' };
  await f.change(world => { world.hubs.public.projects[0].repos = [odd, twinA, twinB]; });
  const read = await f.get(`${api}/detail?profile=public&project=polyforge`);
  assert.deepEqual([read.body.repos, read.body.reposBlock], [[odd, twinA, twinB], undefined]);
  // Two repos of one name: the address the page showed tells them apart, so a change reaches that one only.
  assert.equal((await f.post({ action: 'repo-edit', ...target, name: 'twin', was: twinA.url, url: 'https://h/c.git' })).status, 200);
  assert.equal((await f.post({ action: 'repo-remove', ...target, name: 'twin', was: twinB.url })).status, 200);
  // An address with a comma is an address like any other now.
  assert.equal((await f.post({ action: 'repo-add', ...target, name: 'comma', url: 'https://h/x,y.git' })).status, 200);
  assert.deepEqual((await f.state()).hubs.public.projects[0].repos,
    [odd, { name: 'twin', url: 'https://h/c.git' }, { name: 'comma', url: 'https://h/x,y.git' }]);

  // Two repos alike in name and address cannot be told apart: changing either is refused before pf writes.
  await f.change(world => { world.hubs.public.projects[0].repos = [twinA, { ...twinA, description: '副本' }]; });
  const same = await f.post({ action: 'repo-remove', ...target, name: 'twin', was: twinA.url });
  assert.deepEqual([same.status, same.body.error, same.body.outcome],
    [409, '此项目有多个名称和地址都相同的仓库「twin」，无法确定要修改哪一个。', 'refused']);

  // pf trims a name and an address and refuses a blank one: such a list cannot be written back as it is.
  const unwritable = '此项目有仓库的名称或地址为空或带首尾空白，pf 无法原样写回，暂不能在此修改仓库。';
  for (const repos of [[{ name: 'odd', url: ' https://h/a.git' }], [{ name: 'odd ', url: 'https://h/a.git' }], [{ name: '', url: 'https://h/a.git' }]]) {
    await f.change(world => { world.hubs.public.projects[0].repos = repos; });
    const blocked = await f.get(`${api}/detail?profile=public&project=polyforge`);
    assert.equal(blocked.body.reposBlock, unwritable, JSON.stringify(repos));
    const refused = await f.post({ action: 'repo-add', ...target, name: 'ok', url: 'https://h/ok.git' });
    assert.deepEqual([refused.status, refused.body.error], [409, unwritable]);
  }
  // An entry that is not two strings and an optional string is not shown, and the list stays read-only.
  await f.change(world => { world.hubs.public.projects[0].repos = [{ name: 'x', url: 'https://h/x.git', description: 7 }]; });
  assert.equal((await f.get(`${api}/detail?profile=public&project=polyforge`)).body.reposBlock, '无法识别此项目的仓库列表，暂不能在此修改仓库。');
  assert.equal((await repoPatches(f)).length, 3);
});

test('a repo write whose read fails writes nothing; a patch whose outcome pf cannot tell says so', async t => {
  const f = await fixture(t, { cells: cells(['public', 'serving']), hubs: { public: hub('usr_zhang') } });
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
  const f = await fixture(t, { cells: cells(['public', 'serving']), hubs: { public: hub('usr_zhang') } });
  const target = { profile: 'public', project: 'polyforge', name: 'polyforge', was: 'https://github.com/silgrid/polyforge.git' };
  await f.change(world => { world.hubs.public.projects[0].repos[0].url = 'git@github.com:silgrid/polyforge.git'; });
  const stale = '仓库「polyforge」的地址已被他人修改，请刷新后重试。';
  const edit = await f.post({ action: 'repo-edit', ...target, url: 'https://git.example.com/mirror/polyforge.git' });
  assert.deepEqual([edit.status, edit.body.error, edit.body.outcome], [409, stale, 'refused']);
  const remove = await f.post({ action: 'repo-remove', ...target });
  assert.deepEqual([remove.status, remove.body.error, remove.body.outcome], [409, stale, 'refused']);
  assert.deepEqual(await repoPatches(f), []);
  assert.deepEqual((await f.state()).hubs.public.projects[0].repos, [{ name: 'polyforge', url: 'git@github.com:silgrid/polyforge.git' }]);
  // Read again, the page names the address AIHub holds now, and the change goes through.
  const fresh = await f.post({ action: 'repo-edit', ...target, was: 'git@github.com:silgrid/polyforge.git', url: 'https://git.example.com/mirror/polyforge.git' });
  assert.equal(fresh.status, 200);
  assert.deepEqual(fresh.body.detail.repos, [{ name: 'polyforge', url: 'https://git.example.com/mirror/polyforge.git' }]);
});
