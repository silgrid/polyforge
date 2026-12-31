// carries: packages/workitem/src/dashboard.ts packages/contract/src/dashboard.ts apps/station/src/assemble.ts packages/hub/src/verbs/fleet/ops.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { hubPages } from '../../src/faces/accounts.ts';
import { serveRoute, stubScope } from '../data-routes.ts';
import { signedIn } from './accounts-page.ts';
import { serveItems } from './items-fixture.ts';
import type { RowLive } from '@polyforge/contract';
import type { api } from '@polyforge/contract/host';
import { builtinLanes, fakeStation, ok, refuse, type FakeReply } from '../station-fake.ts';
import { machineRemovals, type DefaultHub } from '@polyforge/hub/host';

const now = Date.parse('2026-12-05T12:00:00Z');
const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString().replace('.000Z', 'Z');
const me = { id: 'usr_lin', display_name: '林', user_type: 'human', role: 'writer' };
const admin = { ...me, role: 'admin' };

type Item = Record<string, any>;
let seq = 0;
function wi(status: string, extra: Item = {}): Item {
  seq++;
  const project = extra.project ?? 'polyforge';
  return { id: `wi_${project}${seq}`, slug: `${project}#${seq}`, seq, project_id: `prj_${project}`, project, goal: `目标 ${seq}`, status,
    priority: 'normal', bundle_name: 'develop', reporter: 'usr_other', assignee: null, created_at: ago(500_000 - seq),
    updated_at: ago(600), content: '# 正文', labels: [], attrs: {}, comments: [], ...extra };
}
const summaryOf = ({ content: _c, attrs: _a, labels: _l, comments: _m, project_id: _p, ...kept }: Item) => ({ ...kept, child_count: 0, content_facts: {} });
const cursorOf = (item: Item) => Buffer.from(`${item.created_at}|${item.id}`).toString('base64url');
const before = (a: Item, b: Item) => a.created_at !== b.created_at ? a.created_at > b.created_at : a.id > b.id;

type World = {
  me: Item; items: Item[]; machines?: Item[]; users?: Item[]; jobs?: Item[];
  faults?: Record<string, FakeReply>;
  fleet?: Item[];
};

async function fixture(t: TestContext, world: World,
  options: { pairs?: { workspace: string; profile: string; project: string }[]; builtin?: () => Promise<DefaultHub>; machinesRevision?: (profile: string) => number } = {}) {
  const s = fakeStation({ cells: { default: {}, public: { server: 'http://public-hub.invalid:1' } } });
  t.after(() => s.close());
  const fault = (op: string) => world.faults?.[op];
  s.hub('GET', '/api/v1/me', () => fault('me') ?? ok(world.me));
  s.hub('GET', '/api/v1/work-items/{ref}', req => {
    const ref = decodeURIComponent(req.path.split('/')[4]!);
    const found = world.items.find(item => item.id === ref || item.slug === ref);
    return fault('item') ?? (found ? ok(found) : refuse('CORE-404', `work item ${ref}`));
  });
  const list = (summary: boolean) => (req: { query: URLSearchParams }) => {
    const q = req.query;
    const status = q.get('status') ?? '';
    const faulted = fault(`${summary ? 'summary' : 'list'}:${status}`);
    if (faulted) return faulted;
    const after = q.get('after');
    const from = after ? Buffer.from(after, 'base64url').toString('utf8').split('|') : undefined;
    const mine = q.get('mine');
    if (mine && !['any', 'reported', 'assigned', 'ran'].includes(mine)) return refuse('CORE-400', `invalid mine ${mine}`);
    const operated = new Set((world.machines ?? []).filter(machine => machine.operator_id === world.me.id).map(machine => machine.id));
    const owned = (item: Item) => !mine ||
      ((mine === 'reported' || mine === 'any') && item.reporter === world.me.id) ||
      ((mine === 'assigned' || mine === 'any') && item.assignee === world.me.id) ||
      ((mine === 'ran' || mine === 'any') && operated.has(item.session_machine));
    const rows = world.items.filter(item => (!status || item.status === status) && (!q.get('project') || item.project === q.get('project')) &&
      (!q.get('bundle') || item.bundle_name === q.get('bundle')) && owned(item) && (!from || before({ created_at: from[0], id: from[1] }, item)))
      .sort((a, b) => before(a, b) ? -1 : 1);
    const page = rows.slice(0, Number(q.get('limit') || 50));
    return ok({ items: page.map(item => summary ? summaryOf(item) : item), total: page.length,
      next_cursor: rows.length > page.length ? cursorOf(page.at(-1)!) : '', ...(mine ? { mine } : {}) });
  };
  s.hub('GET', '/api/v1/work-items', list(false));
  s.hub('GET', '/api/v1/work-items/summary', list(true));
  s.hub('GET', '/api/v1/fleet/live', req => {
    const faulted = fault('fleet');
    if (faulted) return faulted;
    const q = req.query;
    const mine = q.get('mine') ?? '';
    const adminView = world.me.role === 'admin';
    const machines = (world.fleet ?? []).flatMap(({ jobs = [], operator_id, slots, drain, ...machine }: Item) => {
      const shown = (jobs as Item[]).filter(job => (!q.get('project') || job.project === q.get('project')) &&
        (!mine || world.items.some(item => item.id === job.wi && (item.reporter === world.me.id || item.assignee === world.me.id))));
      if (!adminView && !shown.length) return [];
      if (q.get('machine') && machine.machine_id !== q.get('machine')) return [];
      return [{ received_at: ago(10), as_of: ago(10), age_seconds: 10, stale: false, ...machine, jobs: shown,
        ...(adminView ? { operator_id, slots, drain: drain ?? '' } : {}) }];
    });
    return ok({ as_of: ago(0), ...(mine ? { mine } : {}), stale_after_seconds: 120, drop_after_seconds: 300, admin_view: adminView, machines });
  });
  s.hub('GET', '/api/v1/machines', () => fault('machines') ?? (world.me.role === 'admin'
    ? ok({ count: world.machines?.length ?? 0, machines: world.machines ?? [], stale_after_seconds: 300 })
    : refuse('AUTH-403', 'admin role required')));
  s.hub('GET', '/api/v1/users', () => fault('users') ?? ok({ items: world.users ?? [] }));
  s.route('GET', '/status', () => ok({ version: 'dev', daemon_id: 'fake', workflows_dir: builtinLanes, custom_workflows_dir: join(s.root, 'custom-workflows'), queue: {}, jobs: world.jobs ?? [] }), 'cell');
  let clock = now;
  const { scope } = stubScope(options.pairs ?? [{ workspace: '/workspace/pf', profile: 'public', project: 'polyforge' }]);
  const served = await serveItems(t, s.pf, s.root, scope, { now: () => clock, builtin: options.builtin, machinesRevision: options.machinesRevision });
  const hubCalls = () => {
    const lines = s.seen.filter(line => line.includes(' /aihub/'));
    for (const line of lines) assert.match(line, /^[a-z0-9-]*\|GET \/aihub\//, line);
    const calls = lines.map(line => {
      const url = new URL(line.slice(line.indexOf('/aihub/') + 6), 'http://x');
      return { path: url.pathname, query: Object.fromEntries(url.searchParams) };
    });
    s.reset();
    return calls;
  };
  const get = async (path: string) => served.raw(path);
  return { s, get, hubCalls, raw: served.raw, advance(ms: number) { clock += ms; } };
}

test('item reads one work item with its content, jira, local mark and live summary', async t => {
  const jira = { key: 'PLAT-128', url: 'https://example.atlassian.net/browse/PLAT-128', error: '' };
  const local = wi('running', { reporter: 'usr_lin', assignee: 'usr_ci', session_machine: 'm-here', session_started_at: ago(60), jira });
  const live: RowLive = { state: 'running', step: 'build', round: 2, harness: 'claude', model: 'opus', effort: 'high', stepStartedAt: ago(30), throttled: false };
  const f = await fixture(t, {
    me, items: [local],
    jobs: [{ work_item_id: local.id, slug: local.slug, status: 'running' }],
    fleet: [{ machine_id: 'm-here', jobs: [{ wi: local.id, state: 'running', step: 'build', round: 2, harness: 'claude', model: 'opus', effort: 'high',
      step_started_at: ago(30), throttled: false, project: 'polyforge', slug: local.slug }] }],
  });
  const item = await f.get(`/api/dashboard/item?profile=public&wi=${local.id}`);
  assert.equal(item.status, 200);
  assert.equal(item.body.item.content, '# 正文');
  assert.equal(item.body.item.reporter, 'usr_lin');
  assert.equal(item.body.item.assignee, 'usr_ci');
  assert.deepEqual(item.body.item.jira, jira);
  assert.deepEqual(item.body.item.local, {});
  assert.deepEqual(item.body.item.live, live);
  assert.equal((await f.get('/api/dashboard/item?profile=public&wi=wi_missing')).status, 404);
});

test('执行池: an admin reads every machine, its operator by name; anyone else the machines that hold what they may read', async t => {
  const held = wi('running', { session_machine: 'm-1' });
  const parked = wi('paused', { session_machine: 'm-1' });
  const items = [held, parked, wi('running', { session_machine: 'm-2' }), wi('ready')];
  const machines = [{ id: 'm-1', operator_id: 'usr_lin', role: 'interactive', launcher: 'station', runtime_version: '0.3.0-dev.30',
    live_wi_ids: [held.id, 'wi_unreadable'], last_heartbeat_at: ago(20), heartbeat_age_seconds: 20, stale: false }];
  const slots = { max: 6, busy: 4, pending: 2, tasks_max: 2, tasks_busy: 1 };
  const f = await fixture(t, { me: admin, items, machines: [...machines, { ...machines[0]!, id: 'm-old', operator_id: 'usr_gone' }],
    users: [{ id: 'usr_lin', display_name: '林一' }], fleet: [{ machine_id: 'm-1', operator_id: 'usr_lin', slots, drain: 'upgrade', jobs: [] }] });
  const body = (await f.get('/api/dashboard/machines?profile=public')).body;
  assert.equal(body.admin, true);
  assert.equal(body.staleAfter, 300);
  assert.deepEqual(body.machines, [{ id: 'm-1', operator: '林一', role: 'interactive', launcher: 'station', version: '0.3.0-dev.30',
    heartbeatAt: ago(20), heartbeatAgeSeconds: 20, stale: false, items: [held.slug, 'wi_unreadable'],
    live: { slots: { busy: 4, max: 6, pending: 2, tasksBusy: 1, tasksMax: 2 }, drain: 'upgrade' } },
  { id: 'm-old', operator: 'usr_gone', role: 'interactive', launcher: 'station', version: '0.3.0-dev.30',
    heartbeatAt: ago(20), heartbeatAgeSeconds: 20, stale: false, items: [held.slug, 'wi_unreadable'] }]);

  const refused = await fixture(t, { me: admin, items, machines, faults: { users: refuse('AUTH-403', 'admin role required') } });
  const unnamed = (await refused.get('/api/dashboard/machines?profile=public')).body;
  assert.deepEqual(unnamed.machines.map((machine: Item) => machine.operator), ['usr_lin']);
  assert.equal(unnamed.unavailable, undefined);

  const member = await fixture(t, { me, items });
  const derived = (await member.get('/api/dashboard/machines?profile=public')).body;
  assert.equal(derived.admin, false);
  assert.deepEqual(derived.holders, [{ machine: 'm-1', items: [parked.slug, held.slug] }, { machine: 'm-2', items: [items[2]!.slug] }]);
  assert.equal(member.hubCalls().some(call => call.path === '/api/v1/machines'), false);
});

test('a removed machine is gone from the next read of 执行池 on that AIHub only; a refused removal reads nothing again', async t => {
  const machine = (id: string) => ({ id, operator_id: 'usr_lin', live_wi_ids: [], last_heartbeat_at: ago(9000), heartbeat_age_seconds: 9000, stale: true });
  const world: World = { me: admin, items: [], machines: [machine('m-old'), machine('m-kept')] };
  const removals = machineRemovals();
  const f = await fixture(t, world, { machinesRevision: removals.count });
  let refused = true;
  f.s.hub('DELETE', '/api/v1/machines/m-old', () => {
    if (refused) return refuse('CORE-409', 'online', { reason: 'MACHINE_ONLINE' });
    world.machines = [machine('m-kept')];
    return ok({ ok: true });
  });
  const settings = await serveRoute(t, signedIn(hubPages(f.s.pf, f.s.root, undefined, removals.add)));
  const remove = () => settings.raw('/api/settings/users', { method: 'POST', headers: { origin: 'https://station.test' },
    body: { action: 'machine-remove', profile: 'public', machine: 'm-old' } });
  const listed = async (profile: string) => (await f.get(`/api/dashboard/machines?profile=${profile}`)).body.machines.map((row: Item) => row.id);
  const reads = () => f.s.seen.filter(line => line.endsWith('GET /aihub/api/v1/machines')).length;
  assert.deepEqual([await listed('public'), await listed('default')], [['m-old', 'm-kept'], ['m-old', 'm-kept']]);
  assert.equal(reads(), 2);
  assert.equal((await remove()).status, 409);
  assert.deepEqual(await listed('public'), ['m-old', 'm-kept']);
  assert.equal(reads(), 2);
  refused = false;
  assert.equal((await remove()).status, 200);
  assert.deepEqual(await listed('public'), ['m-kept']);
  assert.equal(reads(), 3);
  assert.deepEqual(await listed('default'), ['m-old', 'm-kept']);
  assert.equal(reads(), 3);
});

test('GET only, listed parameters once each, a known AIHub; no answer names a forbidden page word', async t => {
  const f = await fixture(t, { me, items: [wi('running')] });
  assert.equal((await f.raw('/api/dashboard/machines?profile=public', { method: 'POST', body: {} })).status, 405);
  for (const path of ['/api/dashboard/machines', '/api/dashboard/machines?profile=Public', '/api/dashboard/machines?profile=public&extra=1',
    '/api/dashboard/machines?profile=public&profile=public', '/api/dashboard/item?profile=public&wi=nope',
    '/api/dashboard/machines?profile=public&status=running', '/api/dashboard/live?profile=public&machine=-x',
    '/api/dashboard/live?profile=public&lens=all', '/api/dashboard/live?profile=public&status=running']) {
    assert.equal((await f.get(path)).status, 400, path);
  }
  assert.equal((await f.get('/api/dashboard/machines?profile=nowhere')).status, 404);
  assert.equal((await f.get('/api/dashboard/unknown?profile=public')).status, 404);
  for (const path of ['/api/dashboard/machines?profile=public', '/api/dashboard/live?profile=public']) {
    assert.equal((await f.get(path)).status, 200, path);
  }
  assert.ok(f.hubCalls().length > 0);
  const texts = JSON.stringify([(await f.get('/api/dashboard/machines?profile=nowhere')).body, (await f.get('/api/dashboard/machines?profile=public&x=1')).body]);
  for (const word of ['工作站', '客户端', '宿主机', 'Cell']) assert.equal(texts.includes(word), false, word);
});

test('an AIHub that is not serving reads nothing and says why; the placeholder default is no AIHub', async t => {
  const f = await fixture(t, { me, items: [wi('running')] });
  f.s.cell('broken', {});
  f.s.patch('broken', { valid: false, state: 'invalid' });
  const inactive = (await f.get('/api/dashboard/machines?profile=broken')).body;
  assert.equal(inactive.issue.reason, 'inactive');
  assert.match(inactive.issue.error, /invalid/);
  assert.equal((await f.get('/api/dashboard/live?profile=broken')).body.issue.reason, 'inactive');
  assert.equal((await f.get('/api/dashboard/item?profile=broken&wi=wi_x1')).status, 503);
  assert.deepEqual(f.hubCalls(), []);

  const placeholder = await fixture(t, { me, items: [] }, { builtin: async () => ({ identity: 'placeholder' }) });
  assert.equal((await placeholder.get('/api/dashboard/machines?profile=default')).status, 404);
});

const liveJob = (item: Item, extra: Item = {}) => ({ wi: item.id, state: 'running', step: 'build', round: 1, harness: 'pi', model: 'glm-5.3',
  step_started_at: ago(60), throttled: false, project: item.project, slug: item.slug, ...extra });

test('one fleet read every 10 s at most, shared by every route and request; lens=mine is mine=any', async t => {
  const run = wi('running', { session_machine: 'm-a', reporter: 'usr_lin' });
  const f = await fixture(t, { me: admin, items: [run],
    fleet: [{ machine_id: 'm-a', operator_id: 'usr_lin', slots: { max: 4, busy: 1, pending: 0, tasks_max: 2, tasks_busy: 0 }, jobs: [liveJob(run)] }] });
  const fleetCalls = () => f.hubCalls().filter(call => call.path === '/api/v1/fleet/live');
  const [a, b] = await Promise.all([f.get('/api/dashboard/live?profile=public'), f.get('/api/dashboard/live?profile=public')]);
  assert.equal(a.status, 200);
  assert.deepEqual(a.body, b.body);
  await f.get(`/api/dashboard/item?profile=public&wi=${run.id}`);
  assert.deepEqual(fleetCalls(), [{ path: '/api/v1/fleet/live', query: {} }]);
  assert.deepEqual(a.body.jobs, [{ wi: run.id, slug: run.slug, project: 'polyforge', machine: 'm-a', state: 'running', step: 'build', round: 1,
    harness: 'pi', model: 'glm-5.3', stepStartedAt: ago(60), throttled: false }]);
  assert.deepEqual(a.body.machines, [{ id: 'm-a', ageSeconds: 10, stale: false, operator: 'usr_lin',
    slots: { busy: 1, max: 4, pending: 0, tasksBusy: 0, tasksMax: 2 }, drain: '' }]);
  assert.equal(a.body.admin, true);
  assert.equal(a.body.staleAfter, 120);
  f.advance(10_000);
  await f.get('/api/dashboard/live?profile=public');
  assert.equal(fleetCalls().length, 1);
  await f.get('/api/dashboard/live?profile=public&lens=mine&project=polyforge&machine=m-a');
  assert.deepEqual(fleetCalls(), [{ path: '/api/v1/fleet/live', query: { project: 'polyforge', mine: 'any', machine: 'm-a' } }]);
});

const agent = (n: number, extra: Partial<api.AgentEntry> = {}): api.AgentEntry => ({ address: `agent:${n}`, name: `会话 ${n}`, projects: ['polyforge'],
  user_id: 'usr_lin', user_name: '林', machine_id: 'm-lin', machine_name: 'lin', harness: 'claude', model: 'opus', last_active_at: ago(n), ...extra });

async function agentFixture(t: TestContext, pages: api.AgentEntry[][], faults: World['faults'] = {}, onPage = () => {}) {
  const f = await fixture(t, { me, items: [], faults });
  f.s.hub('GET', '/api/v1/agents', req => {
    onPage();
    const at = Number(req.query.get('after') || 0);
    return faults.agents ?? ok({ agents: pages[at], ...(at + 1 < pages.length ? { next_cursor: String(at + 1) } : {}) });
  });
  const read = async () => (await f.get('/api/dashboard/agents?profile=public')).body;
  const asked = () => f.hubCalls().filter(call => call.path === '/api/v1/agents').map(call => call.query);
  return { read, asked };
}
const full = (page: number) => Array.from({ length: 200 }, (_, index) => agent(page * 200 + index));

test('agents of an AIHub: every page of three, the latest active first, this host\'s own sessions too', async t => {
  const f = await agentFixture(t, [full(0), full(1), [agent(400, { address: 'butler:wi_7', name: '', work_item: 'polyforge#7', harness: '', model: '' })]]);
  const body = await f.read();
  assert.equal(body.agents.length, 401);
  assert.deepEqual([body.agents[0], body.agents[400].work_item], [agent(0), 'polyforge#7']);
  assert.deepEqual(body.agents.map((row: api.AgentEntry) => row.last_active_at), body.agents.map((_: unknown, n: number) => ago(n)));
  assert.deepEqual([body.me, body.readAt, 'capped' in body, 'issue' in body], ['usr_lin', new Date(now).toISOString(), false, false]);
  assert.deepEqual(f.asked(), [{ limit: '200' }, { limit: '200', after: '1' }, { limit: '200', after: '2' }]);
});

test('agents of an AIHub: one that moved between two pages is listed once', async t => {
  const f = await agentFixture(t, [[agent(1), agent(2)], [agent(2), agent(3)]]);
  assert.deepEqual((await f.read()).agents.map((row: api.AgentEntry) => row.address), ['agent:1', 'agent:2', 'agent:3']);
});

test('agents of an AIHub: past five pages it stops at 1000 and says it is not all', async t => {
  const f = await agentFixture(t, Array.from({ length: 6 }, (_, page) => full(page)));
  const body = await f.read();
  assert.deepEqual([body.agents.length, body.capped, f.asked().length], [1000, true, 5]);
});

test('agents of an AIHub: a refusal is answered with its reason', async t => {
  const locked = await (await agentFixture(t, [], { agents: refuse('CORE-500', 'database is locked') })).read();
  assert.deepEqual([locked.issue.reason, locked.issue.code, locked.agents], ['unavailable', 'CORE-500', []]);
  assert.match(locked.issue.error, /^无法读取此 AIHub 的 Agent 名单。（.*CORE-500/);
  const key = await (await agentFixture(t, [], { agents: refuse('AUTH-401', 'invalid api key') })).read();
  assert.deepEqual([key.issue.reason, key.issue.code], ['keyRejected', 'AUTH-401']);
});

test('agents of an AIHub: the pages share one 15 second limit; past it the read failed', async t => {
  const f = await agentFixture(t, Array.from({ length: 5 }, (_, page) => full(page)), {}, () => t.mock.timers.tick(4000));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { issue, agents } = await f.read();
  assert.deepEqual([issue.reason, agents], ['unavailable', []]);
  assert.match(issue.detail, /时限：15 秒/);
  assert.equal(f.asked().length, 4);
});
