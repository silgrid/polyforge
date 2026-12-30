// carries: packages/workitem/src/dashboard.ts packages/contract/src/dashboard.ts apps/station/src/assemble.ts packages/hub/src/verbs/fleet/ops.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { hubPages } from '../../src/faces/accounts.ts';
import { serveRoute, stubScope } from '../data-routes.ts';
import { signedIn } from './accounts-page.ts';
import { serveItems } from './items-fixture.ts';
import type { AttentionRow, DashboardStatus, Row, RowLive } from '@polyforge/contract';
import type { api } from '@polyforge/contract/host';
import { builtinLanes, fakeStation, ok, refuse, type FakeReply } from '../station-fake.ts';
import { machineRemovals, type DefaultHub } from '@polyforge/hub/host';

const now = Date.parse('2026-12-05T12:00:00Z');
const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString().replace('.000Z', 'Z');
const me = { id: 'usr_lin', display_name: '林', user_type: 'human', role: 'writer' };
const admin = { ...me, role: 'admin' };
const project = (name: string, members: [string, string][], extra: Record<string, unknown> = {}) => ({
  id: `prj_${name}`, name, description: '', status: 'active', repos: [{ name, url: `https://git.example.com/${name}.git` }],
  members: members.map(([user_id, role]) => ({ user_id, role, display_name: user_id, user_type: 'human' })), ...extra,
});
const projects = () => [project('polyforge', [['usr_lin', 'maintainer'], ['usr_other', 'writer']]),
  project('archive', [['usr_lin', 'viewer']], { status: 'deactivated' })];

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
  me: Item; projects: Item[]; items: Item[]; machines?: Item[]; users?: Item[]; jobs?: Item[]; watch?: Record<string, Item>;
  faults?: Record<string, FakeReply>;
  fleet?: Item[];
};

async function fixture(t: TestContext, world: World,
  options: { pairs?: { workspace: string; profile: string; project: string }[]; builtin?: () => Promise<DefaultHub>; machinesRevision?: (profile: string) => number } = {}) {
  const s = fakeStation({ cells: { default: {}, public: { server: 'http://public-hub.invalid:1' } } });
  t.after(() => s.close());
  const fault = (op: string) => world.faults?.[op];
  s.hub('GET', '/api/v1/me', () => fault('me') ?? ok(world.me));
  s.hub('GET', '/api/v1/projects', () => fault('projects') ?? ok({ items: world.projects, total: world.projects.length }));
  s.hub('GET', '/api/v1/projects/{p}', req => {
    const name = decodeURIComponent(req.path.split('/')[4]!);
    const found = world.projects.find(entry => entry.name === name);
    return fault('project') ?? (found ? ok(found) : refuse('CORE-404', `project ${name}`));
  });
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
  s.route('GET', '/jobs/{wi}/watch', req => ok(world.watch?.[req.params.wi!] ??
    { work_item: req.params.wi, known: false, hub_status: 'running', events: [], last_seq: 0 }));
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
  const get = async (path: string) => {
    const reply = await served.raw(path);
    return reply;
  };
  return { s, get, hubCalls, raw: served.raw, advance(ms: number) { clock += ms; } };
}

const ids = (rows: readonly Row[] | undefined) => rows?.map(row => row.slug);

test('a Row carries reporter and assignee; a job a host reports carries its live summary', async t => {
  const running = wi('running', { reporter: 'usr_lin', assignee: 'usr_ci', session_machine: 'm-ci', session_started_at: ago(900) });
  const silent = wi('running', { session_machine: 'm-old', session_started_at: ago(300) });
  const f = await fixture(t, { me, projects: projects(), items: [running, silent, wi('parked', { assignee: 'usr_lin' }), wi('ready')],
    fleet: [{ machine_id: 'm-ci', jobs: [{ wi: running.id, state: 'running', step: 'build', round: 2, harness: 'claude', model: 'opus', effort: 'high',
      step_started_at: ago(120), throttled: false, project: 'polyforge', slug: running.slug }] }] });
  const active = (await f.get('/api/dashboard/active?profile=public&status=running')).body;
  assert.deepEqual(active.items.map((row: Row) => [row.slug, row.reporter, row.assignee, row.machine, row.startedAt]),
    [[silent.slug, 'usr_other', undefined, 'm-old', silent.session_started_at], [running.slug, 'usr_lin', 'usr_ci', 'm-ci', running.session_started_at]]);
  const live: RowLive = { state: 'running', step: 'build', round: 2, harness: 'claude', model: 'opus', effort: 'high', stepStartedAt: ago(120), throttled: false };
  assert.deepEqual(active.items[1].live, live);
  assert.equal('live' in active.items[0], false);
  const item = (await f.get(`/api/dashboard/item?profile=public&wi=${running.id}`)).body.item;
  assert.equal(item.reporter, 'usr_lin');
  assert.deepEqual(item.live, live, 'the detail shows the current step of any machine');
});

test('the queue wait is the nearest-rank p50 and p95 of now − updated_at over the executable queued work items', async t => {
  const queued = [60, 3600, 300, 120, 600].map(seconds => wi('ready', { updated_at: ago(seconds) }));
  const registered = wi('ready', { bundle_name: null, updated_at: ago(99_999) });
  const f = await fixture(t, { me, projects: projects(), items: [...queued, registered, wi('running')] });
  const { status, body } = await f.get('/api/dashboard?profile=public');
  assert.equal(status, 200);
  assert.deepEqual(body.queueWait, { p50: 300, p95: 3600 });
  assert.equal(body.counts.ready, 5);
  assert.equal(body.byProject.polyforge.ready, 5);
  assert.equal(body.readAt, new Date(now).toISOString());

  const empty = await fixture(t, { me, projects: projects(), items: [wi('running')] });
  const answer = (await empty.get('/api/dashboard?profile=public')).body;
  assert.equal(answer.counts.ready, 0);
  assert.equal('queueWait' in answer, false);
});

test('more queued work items than one read holds: no queue wait', async t => {
  const f = await fixture(t, { me, projects: projects(), items: Array.from({ length: 201 }, () => wi('ready', { updated_at: ago(60) })) });
  const { body } = await f.get('/api/dashboard?profile=public');
  assert.deepEqual([body.counts.ready, body.counts.capped, 'queueWait' in body], [200, ['ready'], false]);
});

test('只看我的 is the AIHub\'s own filter (mine=any) on every status, queued too; the host keeps what it answers', async t => {
  const mine = [wi('running', { reporter: 'usr_lin' }), wi('running', { assignee: 'usr_lin', session_machine: 'm-lin', session_started_at: ago(30) }),
    wi('paused', { reporter: 'usr_lin', updated_at: ago(50) }), wi('parked', { assignee: 'usr_lin', updated_at: ago(70) }),
    wi('running', { reporter: 'usr_wang', assignee: 'usr_ci', session_machine: 'm-mine', session_started_at: ago(10) }),
    wi('ready', { reporter: 'usr_lin', updated_at: ago(90) })];
  const others = [wi('running'), wi('paused', { assignee: 'usr_ci' }), wi('parked', { reporter: 'usr_wang' }), wi('ready'), wi('ready')];
  const f = await fixture(t, { me, projects: projects(), items: [...mine, ...others],
    machines: [{ id: 'm-mine', operator_id: 'usr_lin' }, { id: 'm-ci', operator_id: 'usr_ci' }] });

  const overview = (await f.get('/api/dashboard?profile=public&lens=mine')).body;
  assert.equal(overview.lens, 'mine');
  assert.deepEqual(overview.counts, { running: 3, paused: 1, parked: 1, ready: 1, throttled: 0, capped: [] });
  assert.equal('queueWait' in overview, false);
  assert.deepEqual(overview.byProject, { polyforge: { running: 3, paused: 1, parked: 1, ready: 1 } });
  assert.deepEqual(overview.attention.map((row: AttentionRow) => [row.slug, row.reasons]),
    [[mine[3]!.slug, ['parked']], [mine[2]!.slug, ['paused']]]);
  assert.deepEqual(ids(overview.recent), [mine[4]!.slug, mine[1]!.slug, mine[2]!.slug, mine[3]!.slug, mine[0]!.slug]);
  const reads = f.hubCalls().filter(call => call.path.startsWith('/api/v1/work-items'));
  assert.deepEqual(reads.map(call => `${call.path}?${new URLSearchParams(Object.entries(call.query).sort()).toString()}`).sort(), [
    '/api/v1/work-items/summary?limit=200&mine=any&status=parked', '/api/v1/work-items/summary?limit=200&mine=any&status=paused',
    '/api/v1/work-items/summary?limit=200&mine=any&status=ready', '/api/v1/work-items/summary?limit=200&mine=any&status=running']);

  for (const [status, expected] of [['running', [mine[4]!.slug, mine[1]!.slug, mine[0]!.slug]], ['paused', [mine[2]!.slug]],
    ['parked', [mine[3]!.slug]], ['ready', [mine[5]!.slug]]] as const) {
    const page = (await f.get(`/api/dashboard/active?profile=public&lens=mine&status=${status}`)).body;
    assert.deepEqual(ids(page.items), expected, status);
    assert.deepEqual(f.hubCalls().filter(call => call.path.startsWith('/api/v1/work-items')).map(call => [call.path, call.query]),
      [[status === 'ready' ? '/api/v1/work-items/summary' : '/api/v1/work-items', { status, mine: 'any', limit: status === 'running' ? '200' : '25' }]],
      status);
  }

  const ops = (await f.get('/api/dashboard?profile=public&lens=ops')).body;
  assert.deepEqual(ops.counts, { running: 4, paused: 2, parked: 2, ready: 3, throttled: 0, capped: [] });
  assert.equal(ops.attention.length, 4);
  assert.equal(f.hubCalls().some(call => 'mine' in call.query), false);
});

test('只看我的 pages at the AIHub: 25 a page, its cursor passed through as is; never a host cursor or a host cap', async t => {
  const items = Array.from({ length: 30 }, () => wi('paused', { reporter: 'usr_lin' }));
  const f = await fixture(t, { me, projects: projects(), items: [...items, wi('paused')] });
  const first = (await f.get('/api/dashboard/active?profile=public&lens=mine&status=paused')).body;
  assert.equal(first.items.length, 25);
  assert.equal(first.items[0].slug, items[29]!.slug);
  assert.equal(first.nextCursor, cursorOf(items[5]!));
  assert.equal('capped' in first, false);
  const second = (await f.get(`/api/dashboard/active?profile=public&lens=mine&status=paused&cursor=${first.nextCursor}`)).body;
  assert.deepEqual(ids(second.items), items.slice(0, 5).reverse().map(item => item.slug));
  assert.equal('nextCursor' in second, false);
  assert.deepEqual(f.hubCalls().filter(call => call.path === '/api/v1/work-items').map(call => call.query),
    [{ status: 'paused', mine: 'any', limit: '25' }, { status: 'paused', mine: 'any', limit: '25', after: first.nextCursor }]);
  assert.equal((await f.get('/api/dashboard/active?profile=public&lens=mine&status=paused&cursor=-bad')).status, 400);
  assert.deepEqual(f.hubCalls(), []);
});

test('执行 asks AIHub for one page: status, bundle, after and limit=25, no project; the cursor goes through unchanged', async t => {
  const items = Array.from({ length: 27 }, () => wi('paused', { session_machine: 'm-1', session_started_at: ago(100) }));
  const f = await fixture(t, { me, projects: projects(), items: [...items, wi('paused', { bundle_name: 'epic' }), wi('ready'),
    wi('ready', { bundle_name: null })] });
  const first = await f.get('/api/dashboard/active?profile=public&status=paused&bundle=develop');
  assert.equal(first.status, 200);
  assert.equal(first.body.items.length, 25);
  assert.equal(first.body.items[0].machine, 'm-1');
  const read = f.hubCalls().filter(call => call.path.startsWith('/api/v1/work-items'));
  assert.deepEqual(read, [{ path: '/api/v1/work-items', query: { status: 'paused', bundle: 'develop', limit: '25' } }]);
  assert.equal(first.body.nextCursor, cursorOf(items[2]!));
  const second = await f.get(`/api/dashboard/active?profile=public&status=paused&bundle=develop&cursor=${first.body.nextCursor}`);
  assert.deepEqual(ids(second.body.items), [items[1]!.slug, items[0]!.slug]);
  assert.equal('nextCursor' in second.body, false);
  assert.deepEqual(f.hubCalls().filter(call => call.path.startsWith('/api/v1/work-items')),
    [{ path: '/api/v1/work-items', query: { status: 'paused', bundle: 'develop', limit: '25', after: first.body.nextCursor } }]);

  await f.get('/api/dashboard/active?profile=public&status=paused&project=polyforge');
  assert.deepEqual(f.hubCalls().filter(call => call.path.startsWith('/api/v1/work-items')),
    [{ path: '/api/v1/work-items', query: { project: 'polyforge', status: 'paused', limit: '25' } }]);
  const queued = (await f.get('/api/dashboard/active?profile=public&status=ready')).body;
  assert.equal(queued.items.length, 1);
  assert.equal(queued.items[0].bundle, 'develop');
  assert.deepEqual(f.hubCalls().filter(call => call.path.startsWith('/api/v1/work-items')),
    [{ path: '/api/v1/work-items/summary', query: { status: 'ready', limit: '25' } }]);
});

test('a count read stops at 200 work items and names its status capped (the page shows 200+)', async t => {
  const f = await fixture(t, { me, projects: projects(), items: [...Array.from({ length: 201 }, () => wi('running')), wi('paused')] });
  const body = (await f.get('/api/dashboard?profile=public')).body;
  assert.equal(body.counts.running, 200);
  assert.deepEqual(body.counts.capped, ['running']);
  const reads = f.hubCalls().filter(call => call.path.startsWith('/api/v1/work-items'));
  assert.deepEqual(reads.map(call => `${call.path}?${new URLSearchParams(Object.entries(call.query).sort()).toString()}`).sort(), [
    '/api/v1/work-items/summary?limit=200&status=parked', '/api/v1/work-items/summary?limit=200&status=paused',
    '/api/v1/work-items/summary?limit=200&status=ready', '/api/v1/work-items/summary?limit=200&status=running']);
});

test('attention: one row per work item, every reason, 持有机器失联 > 搁置 > 暂停; 8 shown, all counted', async t => {
  const local = wi('running', { updated_at: ago(10) });
  const onStale = wi('running', { updated_at: ago(20) });
  const blocked = Array.from({ length: 7 }, (_, index) => wi('parked', { updated_at: ago(1000 - index) }));
  const paused = wi('paused', { updated_at: ago(5000) });
  const f = await fixture(t, {
    me: admin, projects: projects(), items: [local, onStale, ...blocked, paused],
    machines: [{ id: 'm-gone', live_wi_ids: [local.id, onStale.id], last_heartbeat_at: ago(900), heartbeat_age_seconds: 900, stale: true },
      { id: 'm-ok', live_wi_ids: [], last_heartbeat_at: ago(5), heartbeat_age_seconds: 5, stale: false }],
    jobs: [{ work_item_id: local.id, slug: local.slug, status: 'running' }],
  });
  const body = (await f.get('/api/dashboard?profile=public')).body;
  assert.equal(body.attentionTotal, 10);
  assert.deepEqual(body.attention.map((row: AttentionRow) => [row.slug, row.reasons]), [
    [onStale.slug, ['stale']], [local.slug, ['stale']],
    ...blocked.slice(0, 6).map(row => [row.slug, ['parked']])]);
  assert.deepEqual(body.attention[1].local, {}, 'this host\'s job (its status row says so; no watch per job)');
  assert.equal('local' in body.attention[0], false);
  assert.deepEqual(body.stale, { machines: ['m-gone'], items: [local.id, onStale.id] });
  assert.deepEqual(body.me, { id: 'usr_lin', displayName: '林', kind: 'human', admin: true });

  const member = await fixture(t, { me, projects: projects(), items: [local], machines: [] });
  const answer = (await member.get('/api/dashboard?profile=public')).body;
  assert.equal('stale' in answer, false);
  assert.equal(member.hubCalls().some(call => call.path === '/api/v1/machines'), false);
});

test('projects carry my role, counts and the workspaces that map them; reads are shared and kept 10 s', async t => {
  const f = await fixture(t, { me, projects: projects(), items: [wi('running'), wi('ready')] },
    { pairs: [{ workspace: '/workspace/pf', profile: 'public', project: 'polyforge' }, { workspace: '/workspace/other', profile: 'team', project: 'polyforge' }] });
  const [a, b] = await Promise.all([f.get('/api/dashboard?profile=public'), f.get('/api/dashboard?profile=public')]);
  assert.deepEqual(a.body, b.body);
  assert.deepEqual(a.body.projects, [
    { id: 'prj_polyforge', name: 'polyforge', status: 'active', myRole: 'maintainer', memberCount: 2, repoCount: 1, canManage: true, bound: ['/workspace/pf'] },
    { id: 'prj_archive', name: 'archive', status: 'deactivated', myRole: 'viewer', memberCount: 1, repoCount: 1, canManage: false, bound: [] }]);
  const once = f.hubCalls();
  assert.equal(once.length, new Set(once.map(call => JSON.stringify(call))).size);
  assert.equal(once.filter(call => call.path === '/api/v1/work-items/summary').length, 4);
  f.advance(9_000);
  await f.get('/api/dashboard?profile=public');
  assert.deepEqual(f.hubCalls(), []);
  f.advance(2_000);
  await f.get('/api/dashboard?profile=public');
  assert.deepEqual(f.hubCalls().map(call => call.path).sort(), ['/api/v1/fleet/live', ...Array(4).fill('/api/v1/work-items/summary')]);
  f.advance(120_000);
  await f.get('/api/dashboard?profile=public');
  assert.deepEqual(f.hubCalls().map(call => call.path).filter(path => !path.includes('work-items') && path !== '/api/v1/fleet/live'), ['/api/v1/projects']);
});

test('item, progress and project detail read one work item or project; the key decides what is readable', async t => {
  const jira = { key: 'PLAT-128', url: 'https://example.atlassian.net/browse/PLAT-128', error: '' };
  const local = wi('running', { assignee: 'usr_lin', session_machine: 'm-here', session_started_at: ago(60), jira });
  const remote = wi('running', { session_machine: 'm-far' });
  const f = await fixture(t, {
    me, projects: projects(), items: [local, remote, wi('ready')],
    jobs: [{ work_item_id: local.id, slug: local.slug, status: 'running' }],
    watch: { [local.id]: { known: true, work_item: local.id, slug: local.slug, events: [],
      execution: { workflow_status: 'running', current_step: 'build', steps: { build: { status: 'in_progress', started_at: ago(30) } } } } },
    fleet: [{ machine_id: 'm-here', jobs: [{ wi: local.id, state: 'running', step: 'build', step_started_at: ago(30), harness: 'pi', throttled: false,
      project: 'polyforge', slug: local.slug }] }],
  });
  const item = await f.get(`/api/dashboard/item?profile=public&wi=${local.id}`);
  assert.equal(item.status, 200);
  assert.equal(item.body.item.content, '# 正文');
  assert.deepEqual(item.body.item.jira, jira);
  assert.deepEqual(item.body.item.local, {}, 'this host\'s job, not waiting');
  assert.deepEqual(item.body.item.live, { state: 'running', step: 'build', round: 0, harness: 'pi', model: '', stepStartedAt: ago(30), throttled: false });
  assert.equal((await f.get('/api/dashboard/item?profile=public&wi=wi_missing')).status, 404);

  const progress = (await f.get(`/api/dashboard/progress?profile=public&wi=${local.id}`)).body;
  assert.equal(progress.status.currentStep, 'build');
  assert.deepEqual((await f.get(`/api/dashboard/progress?profile=public&wi=${remote.id}`)).body,
    { status: null, note: '此工单由其他机器执行，本机看不到它的执行步骤。' });

  const detail = await f.get('/api/dashboard/project?profile=public&project=polyforge');
  assert.equal(detail.status, 200);
  assert.equal(detail.body.project.myRole, 'maintainer');
  assert.deepEqual(detail.body.members.map((member: { id: string; me: boolean }) => [member.id, member.me]), [['usr_lin', true], ['usr_other', false]]);
  assert.deepEqual(detail.body.repos, [{ name: 'polyforge', url: 'https://git.example.com/polyforge.git' }]);
  assert.equal(detail.body.recent.length, 3);
  assert.deepEqual(f.hubCalls().find(call => call.path === '/api/v1/work-items/summary')?.query, { project: 'polyforge', limit: '20' });
  assert.equal((await f.get('/api/dashboard/project?profile=public&project=secret')).status, 404);
});

test('执行池: an admin reads every machine, its operator by name; anyone else the machines that hold what they may read', async t => {
  const held = wi('running', { session_machine: 'm-1' });
  const parked = wi('paused', { session_machine: 'm-1' });
  const items = [held, parked, wi('running', { session_machine: 'm-2' }), wi('ready')];
  const machines = [{ id: 'm-1', operator_id: 'usr_lin', role: 'interactive', launcher: 'station', runtime_version: '0.3.0-dev.30',
    live_wi_ids: [held.id, 'wi_unreadable'], last_heartbeat_at: ago(20), heartbeat_age_seconds: 20, stale: false }];
  const slots = { max: 6, busy: 4, pending: 2, tasks_max: 2, tasks_busy: 1 };
  const f = await fixture(t, { me: admin, projects: projects(), items, machines: [...machines, { ...machines[0]!, id: 'm-old', operator_id: 'usr_gone' }],
    users: [{ id: 'usr_lin', display_name: '林一' }], fleet: [{ machine_id: 'm-1', operator_id: 'usr_lin', slots, drain: 'upgrade', jobs: [] }] });
  const body = (await f.get('/api/dashboard/machines?profile=public')).body;
  assert.equal(body.admin, true);
  assert.equal(body.staleAfter, 300);
  assert.deepEqual(body.machines, [{ id: 'm-1', operator: '林一', role: 'interactive', launcher: 'station', version: '0.3.0-dev.30',
    heartbeatAt: ago(20), heartbeatAgeSeconds: 20, stale: false, items: [held.slug, 'wi_unreadable'],
    live: { slots: { busy: 4, max: 6, pending: 2, tasksBusy: 1, tasksMax: 2 }, drain: 'upgrade' } },
  { id: 'm-old', operator: 'usr_gone', role: 'interactive', launcher: 'station', version: '0.3.0-dev.30',
    heartbeatAt: ago(20), heartbeatAgeSeconds: 20, stale: false, items: [held.slug, 'wi_unreadable'] }]);

  const refused = await fixture(t, { me: admin, projects: projects(), items, machines, faults: { users: refuse('AUTH-403', 'admin role required') } });
  const unnamed = (await refused.get('/api/dashboard/machines?profile=public')).body;
  assert.deepEqual(unnamed.machines.map((machine: Item) => machine.operator), ['usr_lin']);
  assert.equal(unnamed.unavailable, undefined);

  const member = await fixture(t, { me, projects: projects(), items });
  const derived = (await member.get('/api/dashboard/machines?profile=public')).body;
  assert.equal(derived.admin, false);
  assert.deepEqual(derived.holders, [{ machine: 'm-1', items: [parked.slug, held.slug] }, { machine: 'm-2', items: [items[2]!.slug] }]);
  assert.equal(member.hubCalls().some(call => call.path === '/api/v1/machines'), false);
});

test('a removed machine is gone from the next read of 执行池 and 运行态势, on that AIHub only; a refused removal reads nothing again', async t => {
  const machine = (id: string) => ({ id, operator_id: 'usr_lin', live_wi_ids: [], last_heartbeat_at: ago(9000), heartbeat_age_seconds: 9000, stale: true });
  const world: World = { me: admin, projects: projects(), items: [], machines: [machine('m-old'), machine('m-kept')] };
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
  const stale = async () => (await f.get('/api/dashboard?profile=public')).body.stale.machines;
  const reads = () => f.s.seen.filter(line => line.endsWith('GET /aihub/api/v1/machines')).length;
  assert.deepEqual([await listed('public'), await listed('default'), await stale()], Array(3).fill(['m-old', 'm-kept']));
  assert.equal(reads(), 2);
  assert.equal((await remove()).status, 409);
  assert.deepEqual(await listed('public'), ['m-old', 'm-kept']);
  assert.equal(reads(), 2);
  refused = false;
  assert.equal((await remove()).status, 200);
  assert.deepEqual([await listed('public'), await stale()], [['m-kept'], ['m-kept']]);
  assert.equal(reads(), 3);
  assert.deepEqual(await listed('default'), ['m-old', 'm-kept']);
  assert.equal(reads(), 3);
});

test('a failed read leaves its count null and says why; a refused key, or an AIHub that lists nothing, is an issue', async t => {
  const f = await fixture(t, { me, projects: projects(), items: [wi('running'), wi('paused')],
    faults: { 'summary:paused': refuse('CORE-500', 'database is locked') } });
  const body = (await f.get('/api/dashboard?profile=public')).body;
  assert.equal(body.counts.paused, null);
  assert.equal(body.counts.running, 1);
  assert.match(body.unavailable, /暂停/);
  assert.match(body.reason, /CORE-500/);
  assert.match(body.detail, /调用：进程内调用 queue（AIHub public/);
  assert.equal(body.issue, undefined);

  const refused = refuse('AUTH-401', 'invalid api key');
  const rejected = await fixture(t, { me, projects: projects(), items: [], faults: { me: refused, projects: refused,
    'summary:running': refused, 'summary:paused': refused, 'summary:parked': refused, 'summary:ready': refused } });
  const answer = (await rejected.get('/api/dashboard?profile=public')).body;
  assert.equal(answer.issue.reason, 'keyRejected');
  assert.equal(answer.issue.code, 'AUTH-401');
  assert.deepEqual(answer.counts, { running: null, paused: null, parked: null, ready: null, throttled: null,
    capped: [] });

  const none = refuse('CORE-500', 'database is locked');
  const down = await fixture(t, { me, projects: projects(), items: [], faults: { 'summary:running': none, 'summary:paused': none,
    'summary:parked': none, 'summary:ready': none } });
  const page = (await down.get('/api/dashboard/active?profile=public&status=ready')).body;
  assert.equal(page.issue.reason, 'unavailable');
});

test('GET only, listed parameters once each, a known AIHub; no answer names a forbidden page word', async t => {
  const f = await fixture(t, { me, projects: projects(), items: [wi('running')] });
  assert.equal((await f.raw('/api/dashboard?profile=public', { method: 'POST', body: {} })).status, 405);
  for (const path of ['/api/dashboard', '/api/dashboard?profile=Public', '/api/dashboard?profile=public&extra=1',
    '/api/dashboard?profile=public&profile=public', '/api/dashboard?profile=public&lens=all', '/api/dashboard/active?profile=public',
    '/api/dashboard/active?profile=public&status=wrapped', '/api/dashboard/active?profile=public&status=running&bundle=-x',
    '/api/dashboard/active?profile=public&status=running&cursor=-bad', '/api/dashboard/item?profile=public&wi=nope',
    '/api/dashboard/project?profile=public&project=../x', '/api/dashboard/machines?profile=public&status=running',
    '/api/dashboard/active?profile=public&status=running&cursor=abc', '/api/dashboard/live?profile=public&machine=-x',
    '/api/dashboard/live?profile=public&status=running']) {
    assert.equal((await f.get(path)).status, 400, path);
  }
  assert.equal((await f.get('/api/dashboard?profile=nowhere')).status, 404);
  assert.equal((await f.get('/api/dashboard/unknown?profile=public')).status, 404);
  for (const path of ['/api/dashboard?profile=public', '/api/dashboard/active?profile=public&status=running',
    '/api/dashboard/project?profile=public&project=polyforge', '/api/dashboard/machines?profile=public', '/api/dashboard/live?profile=public']) {
    assert.equal((await f.get(path)).status, 200, path);
  }
  assert.ok(f.hubCalls().length > 0);
  const texts = JSON.stringify([(await f.get('/api/dashboard?profile=nowhere')).body, (await f.get('/api/dashboard?profile=public&x=1')).body]);
  for (const word of ['工作站', '客户端', '宿主机', 'Cell']) assert.equal(texts.includes(word), false, word);
});

const statuses: DashboardStatus[] = ['running', 'paused', 'parked', 'ready'];
void statuses;

test('an AIHub that is not serving reads nothing and says why; the placeholder default is no AIHub', async t => {
  const f = await fixture(t, { me, projects: projects(), items: [wi('running')] });
  f.s.cell('broken', {});
  f.s.patch('broken', { valid: false, state: 'invalid' });
  const inactive = (await f.get('/api/dashboard?profile=broken')).body;
  assert.equal(inactive.issue.reason, 'inactive');
  assert.match(inactive.issue.error, /invalid/);
  assert.equal((await f.get('/api/dashboard/active?profile=broken&status=running')).body.issue.reason, 'inactive');
  assert.equal((await f.get('/api/dashboard/item?profile=broken&wi=wi_x1')).status, 503);
  assert.deepEqual(f.hubCalls(), []);

  const placeholder = await fixture(t, { me, projects: projects(), items: [] }, { builtin: async () => ({ identity: 'placeholder' }) });
  assert.equal((await placeholder.get('/api/dashboard?profile=default')).status, 404);
});

const liveJob = (item: Item, extra: Item = {}) => ({ wi: item.id, state: 'running', step: 'build', round: 1, harness: 'pi', model: 'glm-5.3',
  step_started_at: ago(60), throttled: false, project: item.project, slug: item.slug, ...extra });

test('dev.31 live: one fleet read every 10 s at most, shared by every route and request; lens=mine is mine=any', async t => {
  const run = wi('running', { session_machine: 'm-a', reporter: 'usr_lin' });
  const f = await fixture(t, { me: admin, projects: projects(), items: [run],
    fleet: [{ machine_id: 'm-a', operator_id: 'usr_lin', slots: { max: 4, busy: 1, pending: 0, tasks_max: 2, tasks_busy: 0 }, jobs: [liveJob(run)] }] });
  const fleetCalls = () => f.hubCalls().filter(call => call.path === '/api/v1/fleet/live');
  const [a, b] = await Promise.all([f.get('/api/dashboard/live?profile=public'), f.get('/api/dashboard/live?profile=public')]);
  assert.equal(a.status, 200);
  assert.deepEqual(a.body, b.body);
  await f.get('/api/dashboard?profile=public');
  await f.get('/api/dashboard/active?profile=public&status=running');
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

test('dev.31 live: 运行态势 counts rate-limited jobs, an admin the slots; 需要关注 lists them', async t => {
  const busy = wi('running', { session_machine: 'm-b', updated_at: ago(30) });
  const throttled = wi('running', { session_machine: 'm-b', updated_at: ago(40) });
  const local = wi('running', { session_machine: 'm-here', updated_at: ago(50) });
  const onStale = wi('running', { session_machine: 'm-gone', updated_at: ago(60) });
  const paused = wi('paused', { updated_at: ago(70) });
  const f = await fixture(t, {
    me: admin, projects: projects(), items: [busy, throttled, local, onStale, paused],
    jobs: [{ work_item_id: local.id, slug: local.slug, status: 'running' }],
    fleet: [
      { machine_id: 'm-b', slots: { max: 6, busy: 2, pending: 1, tasks_max: 2, tasks_busy: 0 },
        jobs: [liveJob(busy), liveJob(throttled, { throttled: true })] },
      { machine_id: 'm-here', slots: { max: 4, busy: 0, pending: 0, tasks_max: 2, tasks_busy: 0 },
        jobs: [liveJob(local)] },
      { machine_id: 'm-gone', stale: true, age_seconds: 200, slots: { max: 8, busy: 8, pending: 0, tasks_max: 2, tasks_busy: 0 }, jobs: [liveJob(onStale)] },
    ],
  });
  const body = (await f.get('/api/dashboard?profile=public')).body;
  assert.equal(body.counts.throttled, 1);
  assert.deepEqual(body.slots, { busy: 2, max: 10, staleJobs: 1 }, 'fresh machines\' slots; the stale one only by what it holds');
  assert.equal('live' in body, false);
  assert.deepEqual(body.attention.map((row: AttentionRow) => [row.slug, row.reasons]), [
    [throttled.slug, ['throttled']], [paused.slug, ['paused']]]);
  assert.equal(body.attention[0].live.step, 'build');
  const member = await fixture(t, { me, projects: projects(), items: [busy, throttled],
    fleet: [{ machine_id: 'm-b', slots: { max: 6, busy: 2, pending: 1, tasks_max: 2, tasks_busy: 0 },
      jobs: [liveJob(busy), liveJob(throttled, { throttled: true })] }] });
  const seen = (await member.get('/api/dashboard?profile=public')).body;
  assert.deepEqual([seen.counts.throttled, 'slots' in seen], [1, false]);
});

test('dev.31 执行 at running: every running work item at once with its live summary; no watch per job', async t => {
  const items = Array.from({ length: 27 }, (_, index) => wi('running', { session_machine: index % 2 ? 'm-a' : 'm-old', session_started_at: ago(100) }));
  const f = await fixture(t, { me: admin, projects: projects(), items: [...items, wi('paused')],
    machines: [{ id: 'm-a', runtime_version: '0.3.0-dev.31' }, { id: 'm-old', runtime_version: '0.3.0-dev.30', stale: false }],
    jobs: items.slice(0, 3).map(item => ({ work_item_id: item.id, slug: item.slug, status: 'running' })),
    fleet: [{ machine_id: 'm-a', slots: { max: 20, busy: 13, pending: 0, tasks_max: 2, tasks_busy: 0 },
      jobs: items.filter((_, index) => index % 2).map(item => liveJob(item)) }] });
  const body = (await f.get('/api/dashboard/active?profile=public&status=running')).body;
  assert.equal(body.items.length, 27, 'all of them: the page pages');
  assert.equal('nextCursor' in body, false);
  assert.equal('capped' in body, false);
  const onA = body.items.filter((row: Row) => row.machine === 'm-a');
  const onOld = body.items.filter((row: Row) => row.machine === 'm-old');
  assert.ok(onA.every((row: Row) => row.live?.step === 'build'));
  assert.ok(onOld.every((row: Row) => !row.live));
  const calls = f.hubCalls();
  assert.deepEqual(calls.filter(call => call.path === '/api/v1/work-items').map(call => call.query), [{ status: 'running', limit: '200' }]);
  assert.equal(f.s.seen.some(line => line.includes('/watch')), false);
});

test('a live view that cannot be read is a gap, not an issue: the rest reads', async t => {
  const failing = await fixture(t, { me, projects: projects(), items: [wi('running')], faults: { fleet: refuse('CORE-500', 'database is locked') } });
  const gap = (await failing.get('/api/dashboard?profile=public')).body;
  assert.equal(gap.issue, undefined);
  assert.equal(gap.counts.running, 1);
  assert.equal(gap.counts.throttled, null);
  assert.match(gap.unavailable, /机群实时数据/);
});

const agent = (n: number, extra: Partial<api.AgentEntry> = {}): api.AgentEntry => ({ address: `agent:${n}`, name: `会话 ${n}`, projects: ['polyforge'],
  user_id: 'usr_lin', user_name: '林', machine_id: 'm-lin', machine_name: 'lin', harness: 'claude', model: 'opus', last_active_at: ago(n), ...extra });

async function agentFixture(t: TestContext, pages: api.AgentEntry[][], faults: World['faults'] = {}, onPage = () => {}) {
  const f = await fixture(t, { me, projects: projects(), items: [], faults });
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
  assert.deepEqual(f.asked(), [{ limit: '200' }, { limit: '200', after: '1' }, { limit: '200', after: '2' }], 'no not_machine: this host\'s sessions count');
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
