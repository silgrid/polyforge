// carries: apps/workstation/service/dashboard.ts packages/shared/src/dashboard.ts apps/workstation/service/station-pf.ts
// The AIHub 大盘's host routes (design v2 §13/§15) on the in-process station (test/station-fake.ts) and a fake AIHub
// that pages its work items the way AIHub does: created_at DESC, id DESC, past `after`, at most `limit`, summary rows
// without the full row's body; `mine=` filters by the key's user and is echoed (dev.31), an `oldHub` ignores it.
// The assertions read the AIHub requests the station's pf made.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createDashboardRoute } from '../dashboard.ts';
import type { AttentionRow, DashboardStatus, Row, RowLive } from '@polyforge/shared';
import { serveRoute, stubScope } from './data-routes.ts';
import { builtinLanes, fakeStation, ok, refuse } from './station-fake.ts';
import type { FakeReply } from './station-fake.ts';
import type { DefaultCell } from '../host-aihub.ts';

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
/** A full work-item row; each later one is created later (it lists first). */
function wi(status: string, extra: Item = {}): Item {
  seq++;
  const project = extra.project ?? 'polyforge';
  return { id: `wi_${project}${seq}`, slug: `${project}#${seq}`, seq, project_id: `prj_${project}`, project, goal: `目标 ${seq}`, status,
    priority: 'normal', bundle_name: 'develop', reporter: 'usr_other', assignee: null, created_at: ago(500_000 - seq),
    updated_at: ago(600), content: '# 正文', labels: [], attrs: {}, comments: [], ...extra };
}
/** A summary row as a dev.31 AIHub answers it: no body, but reporter, assignee and the session's machine and start. */
const summaryOf = ({ content: _c, attrs: _a, labels: _l, comments: _m, project_id: _p, ...kept }: Item) => ({ ...kept, child_count: 0, content_facts: {} });
const cursorOf = (item: Item) => Buffer.from(`${item.created_at}|${item.id}`).toString('base64url');
const before = (a: Item, b: Item) => a.created_at !== b.created_at ? a.created_at > b.created_at : a.id > b.id;

type World = {
  me: Item; projects: Item[]; items: Item[]; machines?: Item[]; jobs?: Item[]; watch?: Record<string, Item>;
  /** an AIHub request's answer replaced: `me`, `projects`, `project`, `item`, `machines`, `list:<status>`, `summary:<status>` */
  faults?: Record<string, FakeReply>;
  /** an AIHub before dev.31: it ignores `mine=` and echoes nothing */
  oldHub?: true;
};

async function fixture(t: TestContext, world: World,
  options: { pairs?: { workspace: string; profile: string; project: string }[]; builtin?: () => Promise<DefaultCell> } = {}) {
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
    const mine = world.oldHub ? null : q.get('mine');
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
  // after the item row: the summary path matches its pattern too, and the latest registration wins
  s.hub('GET', '/api/v1/work-items/summary', list(true));
  s.hub('GET', '/api/v1/machines', () => fault('machines') ?? (world.me.role === 'admin'
    ? ok({ count: world.machines?.length ?? 0, machines: world.machines ?? [], stale_after_seconds: 300 })
    : refuse('AUTH-403', 'admin role required')));
  s.route('GET', '/status', () => ok({ version: 'dev', daemon_id: 'fake', workflows_dir: builtinLanes, queue: {}, jobs: world.jobs ?? [] }), 'cell');
  s.route('GET', '/jobs/{wi}/watch', req => ok(world.watch?.[req.params.wi!] ??
    { work_item: req.params.wi, known: false, hub_status: 'running', events: [], last_seq: 0 }));
  let clock = now;
  const { scope } = stubScope(options.pairs ?? [{ workspace: '/workspace/pf', profile: 'public', project: 'polyforge' }]);
  const served = await serveRoute(t, createDashboardRoute({ pf: s.pf, cwd: s.root, scope, now: () => clock,
    ...(options.builtin ? { builtin: options.builtin } : {}) }));
  /** The AIHub requests made since the last call (each a GET: the dashboard changes nothing): the path and the query. */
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

test('B10: a Row carries reporter and assignee and may carry live; the host never fills live', async t => {
  // the type: reporter, assignee and live are fields of Row, and live is optional
  const live: RowLive = { step: 'build', round: 1, harness: 'pi', model: 'glm', stepStartedAt: ago(60), throttled: false };
  const rows: Row[] = [{ id: 'wi_a', slug: 'polyforge#1', project: 'polyforge', goal: 'g', status: 'running', reporter: 'usr_lin', assignee: 'usr_lin', live },
    { id: 'wi_b', slug: 'polyforge#2', project: 'polyforge', goal: 'g', status: 'queued' }];
  const keys: (keyof Row)[] = ['reporter', 'assignee', 'live'];
  assert.equal(keys.length, 3);
  assert.equal(rows[1]!.live, undefined);

  const running = wi('running', { reporter: 'usr_lin', assignee: 'usr_ci', session_machine: 'm-ci', session_started_at: ago(900) });
  const f = await fixture(t, { me, projects: projects(), items: [running, wi('blocked', { assignee: 'usr_lin' }), wi('queued')] });
  const active = (await f.get('/api/dashboard/active?profile=public&status=running')).body;
  assert.deepEqual(active.items.map((row: Row) => [row.slug, row.reporter, row.assignee, row.machine, row.startedAt]),
    [[running.slug, 'usr_lin', 'usr_ci', 'm-ci', running.session_started_at]]);
  const item = (await f.get(`/api/dashboard/item?profile=public&wi=${running.id}`)).body.item;
  assert.equal(item.reporter, 'usr_lin');
  const overview = (await f.get('/api/dashboard?profile=public&lens=mine')).body;
  const answered: Row[] = [...active.items, item, ...overview.attention, ...overview.recent];
  assert.ok(answered.length >= 4);
  for (const row of answered) assert.equal('live' in row, false, row.slug);
});

test('B5: the queue wait is the nearest-rank p50 and p95 of now − updated_at over the executable queued work items', async t => {
  // five executable queued work items waited 60, 120, 300, 600 and 3600 s; a registered one (no lane) does not count
  const queued = [60, 3600, 300, 120, 600].map(seconds => wi('queued', { updated_at: ago(seconds) }));
  const registered = wi('queued', { bundle_name: null, updated_at: ago(99_999) });
  const f = await fixture(t, { me, projects: projects(), items: [...queued, registered, wi('running')] });
  const { status, body } = await f.get('/api/dashboard?profile=public');
  assert.equal(status, 200);
  // ranks: ⌈0.5·5⌉ = 3rd (300 s), ⌈0.95·5⌉ = 5th (3600 s)
  assert.deepEqual(body.queueWait, { p50: 300, p95: 3600 });
  assert.equal(body.counts.queued, 5);
  assert.equal(body.byProject.polyforge.queued, 5);
  assert.equal(body.readAt, new Date(now).toISOString());

  // nothing queued: no queueWait at all
  const empty = await fixture(t, { me, projects: projects(), items: [wi('running')] });
  const answer = (await empty.get('/api/dashboard?profile=public')).body;
  assert.equal(answer.counts.queued, 0);
  assert.equal('queueWait' in answer, false);
});

test('B6: 只看我的 is the AIHub\'s own filter (mine=any) on every status, queued too; the host keeps what it answers', async t => {
  const mine = [wi('running', { reporter: 'usr_lin' }), wi('running', { assignee: 'usr_lin', session_machine: 'm-lin', session_started_at: ago(30) }),
    wi('paused', { reporter: 'usr_lin', updated_at: ago(50) }), wi('blocked', { assignee: 'usr_lin', updated_at: ago(70) }),
    // on a machine I operate, filed and claimed by others (ran): AIHub counts it as mine, the host does not judge
    wi('running', { reporter: 'usr_wang', assignee: 'usr_ci', session_machine: 'm-mine', session_started_at: ago(10) }),
    wi('queued', { reporter: 'usr_lin', updated_at: ago(90) })];
  const others = [wi('running'), wi('paused', { assignee: 'usr_ci' }), wi('blocked', { reporter: 'usr_wang' }), wi('queued'), wi('queued')];
  const f = await fixture(t, { me, projects: projects(), items: [...mine, ...others],
    machines: [{ id: 'm-mine', operator_id: 'usr_lin' }, { id: 'm-ci', operator_id: 'usr_ci' }] });

  const overview = (await f.get('/api/dashboard?profile=public&lens=mine')).body;
  assert.equal(overview.lens, 'mine');
  assert.deepEqual(overview.counts, { running: 3, paused: 1, blocked: 1, queued: 1, awaitingLocal: 0, capped: [] });
  assert.equal('queueWait' in overview, false);
  assert.deepEqual(overview.byProject, { polyforge: { running: 3, paused: 1, blocked: 1, queued: 1 } });
  assert.deepEqual(overview.attention.map((row: AttentionRow) => [row.slug, row.reasons]),
    [[mine[3]!.slug, ['blocked']], [mine[2]!.slug, ['paused']]]);
  // 我的执行: the latest started or changed first (a summary row carries the session's start now)
  assert.deepEqual(ids(overview.recent), [mine[4]!.slug, mine[1]!.slug, mine[2]!.slug, mine[3]!.slug, mine[0]!.slug]);
  // one summary read per status, mine=any, at most 200: no full rows, nothing filtered here
  const reads = f.hubCalls().filter(call => call.path.startsWith('/api/v1/work-items'));
  assert.deepEqual(reads.map(call => `${call.path}?${new URLSearchParams(Object.entries(call.query).sort()).toString()}`).sort(), [
    '/api/v1/work-items/summary?limit=200&mine=any&status=blocked', '/api/v1/work-items/summary?limit=200&mine=any&status=paused',
    '/api/v1/work-items/summary?limit=200&mine=any&status=queued', '/api/v1/work-items/summary?limit=200&mine=any&status=running']);

  for (const [status, expected] of [['running', [mine[4]!.slug, mine[1]!.slug, mine[0]!.slug]], ['paused', [mine[2]!.slug]],
    ['blocked', [mine[3]!.slug]], ['queued', [mine[5]!.slug]]] as const) {
    const page = (await f.get(`/api/dashboard/active?profile=public&lens=mine&status=${status}`)).body;
    assert.deepEqual(ids(page.items), expected, status);
    assert.deepEqual(f.hubCalls().filter(call => call.path.startsWith('/api/v1/work-items')).map(call => [call.path, call.query]),
      [[status === 'queued' ? '/api/v1/work-items/summary' : '/api/v1/work-items', { status, mine: 'any', limit: '25' }]], status);
  }

  const ops = (await f.get('/api/dashboard?profile=public&lens=ops')).body;
  assert.deepEqual(ops.counts, { running: 4, paused: 2, blocked: 2, queued: 3, awaitingLocal: 0, capped: [] });
  assert.equal(ops.attention.length, 4);
  assert.equal(f.hubCalls().some(call => 'mine' in call.query), false);
});

test('B6: 只看我的 pages at the AIHub: 25 a page, its cursor passed through as is; never a host cursor or a host cap', async t => {
  const items = Array.from({ length: 30 }, () => wi('running', { reporter: 'usr_lin' }));
  const f = await fixture(t, { me, projects: projects(), items: [...items, wi('running')] });
  const first = (await f.get('/api/dashboard/active?profile=public&lens=mine&status=running')).body;
  assert.equal(first.items.length, 25);
  assert.equal(first.items[0].slug, items[29]!.slug);
  assert.equal(first.nextCursor, cursorOf(items[5]!));
  assert.equal('capped' in first, false);
  const second = (await f.get(`/api/dashboard/active?profile=public&lens=mine&status=running&cursor=${first.nextCursor}`)).body;
  assert.deepEqual(ids(second.items), items.slice(0, 5).reverse().map(item => item.slug));
  assert.equal('nextCursor' in second, false);
  assert.deepEqual(f.hubCalls().filter(call => call.path === '/api/v1/work-items').map(call => call.query),
    [{ status: 'running', mine: 'any', limit: '25' }, { status: 'running', mine: 'any', limit: '25', after: first.nextCursor }]);
  // a cursor of another shape is refused before any read
  assert.equal((await f.get('/api/dashboard/active?profile=public&lens=mine&status=running&cursor=-bad')).status, 400);
  assert.deepEqual(f.hubCalls(), []);
});

test('B6: an AIHub before dev.31 does not echo mine: 只看我的 says it is too old and shows nothing; 运维视角 still reads', async t => {
  const f = await fixture(t, { me, projects: projects(), items: [wi('running', { reporter: 'usr_lin' }), wi('running'), wi('queued')], oldHub: true });
  const overview = (await f.get('/api/dashboard?profile=public&lens=mine')).body;
  assert.equal(overview.issue.reason, 'mineUnsupported');
  assert.equal(overview.issue.error, '此 AIHub 版本过旧，不支持「只看我的」，请切换到运维视角，或联系 AIHub 管理员升级。');
  assert.match(overview.issue.detail, /queue --mine: this AIHub does not filter the list by owner/);
  assert.match(overview.issue.detail, /AIHub 版本过旧，不支持按我筛选，请升级 AIHub/);
  assert.deepEqual(overview.counts, { running: null, paused: null, blocked: null, queued: null, awaitingLocal: 0, capped: [] });
  assert.equal(overview.attention.length, 0);
  const page = (await f.get('/api/dashboard/active?profile=public&lens=mine&status=running')).body;
  assert.equal(page.issue.reason, 'mineUnsupported');
  assert.equal('items' in page, false);
  const ops = (await f.get('/api/dashboard?profile=public&lens=ops')).body;
  assert.equal(ops.issue, undefined);
  assert.deepEqual(ops.counts, { running: 2, paused: 0, blocked: 0, queued: 1, awaitingLocal: 0, capped: [] });
  for (const word of ['工作站', '客户端', '宿主机', 'Cell']) assert.equal(JSON.stringify([overview.issue.error, page.issue.error]).includes(word), false, word);
});

test('B7: 执行 asks AIHub for one page: status, bundle, after and limit=25, no project; the cursor goes through unchanged', async t => {
  const items = Array.from({ length: 27 }, () => wi('running', { session_machine: 'm-1', session_started_at: ago(100) }));
  const f = await fixture(t, { me, projects: projects(), items: [...items, wi('running', { bundle_name: 'micro' }), wi('queued'),
    wi('queued', { bundle_name: null })] });
  const first = await f.get('/api/dashboard/active?profile=public&status=running&bundle=develop');
  assert.equal(first.status, 200);
  assert.equal(first.body.items.length, 25);
  assert.equal(first.body.items[0].machine, 'm-1');
  const read = f.hubCalls().filter(call => call.path.startsWith('/api/v1/work-items'));
  assert.deepEqual(read, [{ path: '/api/v1/work-items', query: { status: 'running', bundle: 'develop', limit: '25' } }]);
  // AIHub's next_cursor, as is, both ways
  assert.equal(first.body.nextCursor, cursorOf(items[2]!));
  const second = await f.get(`/api/dashboard/active?profile=public&status=running&bundle=develop&cursor=${first.body.nextCursor}`);
  assert.deepEqual(ids(second.body.items), [items[1]!.slug, items[0]!.slug]);
  assert.equal('nextCursor' in second.body, false);
  assert.deepEqual(f.hubCalls().filter(call => call.path.startsWith('/api/v1/work-items')),
    [{ path: '/api/v1/work-items', query: { status: 'running', bundle: 'develop', limit: '25', after: first.body.nextCursor } }]);

  // a project named: the read names it; queued reads summary rows and leaves out registered work items
  await f.get('/api/dashboard/active?profile=public&status=running&project=polyforge');
  assert.deepEqual(f.hubCalls().filter(call => call.path.startsWith('/api/v1/work-items')),
    [{ path: '/api/v1/work-items', query: { project: 'polyforge', status: 'running', limit: '25' } }]);
  const queued = (await f.get('/api/dashboard/active?profile=public&status=queued')).body;
  assert.equal(queued.items.length, 1);
  assert.equal(queued.items[0].bundle, 'develop');
  assert.deepEqual(f.hubCalls().filter(call => call.path.startsWith('/api/v1/work-items')),
    [{ path: '/api/v1/work-items/summary', query: { status: 'queued', limit: '25' } }]);
});

test('B7: a count read stops at 200 work items and names its status capped (the page shows 200+)', async t => {
  const f = await fixture(t, { me, projects: projects(), items: [...Array.from({ length: 201 }, () => wi('running')), wi('paused')] });
  const body = (await f.get('/api/dashboard?profile=public')).body;
  assert.equal(body.counts.running, 200);
  assert.deepEqual(body.counts.capped, ['running']);
  // one summary read per status, no project, at most 200
  const reads = f.hubCalls().filter(call => call.path.startsWith('/api/v1/work-items'));
  assert.deepEqual(reads.map(call => `${call.path}?${new URLSearchParams(Object.entries(call.query).sort()).toString()}`).sort(), [
    '/api/v1/work-items/summary?limit=200&status=blocked', '/api/v1/work-items/summary?limit=200&status=paused',
    '/api/v1/work-items/summary?limit=200&status=queued', '/api/v1/work-items/summary?limit=200&status=running']);
});

test('attention: one row per work item, every reason, 本机待答 > 持有机器失联 > 受阻 > 暂停; 8 shown, all counted', async t => {
  const awaiting = wi('running', { updated_at: ago(10) });
  const onStale = wi('running', { updated_at: ago(20) });
  const blocked = Array.from({ length: 7 }, (_, index) => wi('blocked', { updated_at: ago(1000 - index) }));
  const paused = wi('paused', { updated_at: ago(5000) });
  const f = await fixture(t, {
    me: admin, projects: projects(), items: [awaiting, onStale, ...blocked, paused],
    machines: [{ id: 'm-gone', live_wi_ids: [awaiting.id, onStale.id], last_heartbeat_at: ago(900), heartbeat_age_seconds: 900, stale: true },
      { id: 'm-ok', live_wi_ids: [], last_heartbeat_at: ago(5), heartbeat_age_seconds: 5, stale: false }],
    jobs: [{ work_item_id: awaiting.id, slug: awaiting.slug, status: 'needs_input' }],
    watch: { [awaiting.id]: { known: true, work_item: awaiting.id, slug: awaiting.slug, events: [],
      execution: { workflow_status: 'running', current_step: 'build', steps: {},
        pending_question: { id: 'q1', step: 'build', question: '继续吗？', asked_at: ago(10) } } } },
  });
  const body = (await f.get('/api/dashboard?profile=public')).body;
  assert.equal(body.attentionTotal, 10);
  assert.deepEqual(body.attention.map((row: AttentionRow) => [row.slug, row.reasons]), [
    [awaiting.slug, ['awaiting', 'stale']], [onStale.slug, ['stale']],
    ...blocked.slice(0, 6).map(row => [row.slug, ['blocked']])]);
  assert.deepEqual(body.attention[0].local, { step: 'build', awaiting: true });
  assert.equal(body.counts.awaitingLocal, 1);
  assert.deepEqual(body.stale, { machines: ['m-gone'], items: [awaiting.id, onStale.id] });
  assert.deepEqual(body.me, { id: 'usr_lin', displayName: '林', kind: 'human', admin: true });

  // a member's key reads no machine list: no stale, no request for it
  const member = await fixture(t, { me, projects: projects(), items: [awaiting], machines: [] });
  const answer = (await member.get('/api/dashboard?profile=public')).body;
  assert.equal('stale' in answer, false);
  assert.equal(member.hubCalls().some(call => call.path === '/api/v1/machines'), false);
});

test('projects carry my role, counts and the workspaces that map them; reads are shared and kept 10 s', async t => {
  const f = await fixture(t, { me, projects: projects(), items: [wi('running'), wi('queued')] },
    { pairs: [{ workspace: '/workspace/pf', profile: 'public', project: 'polyforge' }, { workspace: '/workspace/other', profile: 'team', project: 'polyforge' }] });
  const [a, b] = await Promise.all([f.get('/api/dashboard?profile=public'), f.get('/api/dashboard?profile=public')]);
  assert.deepEqual(a.body, b.body);
  assert.deepEqual(a.body.projects, [
    { id: 'prj_polyforge', name: 'polyforge', status: 'active', myRole: 'maintainer', memberCount: 2, repoCount: 1, canManage: true, bound: ['/workspace/pf'] },
    { id: 'prj_archive', name: 'archive', status: 'deactivated', myRole: 'viewer', memberCount: 1, repoCount: 1, canManage: false, bound: [] }]);
  // two requests at once: each AIHub read once
  const once = f.hubCalls();
  assert.equal(once.length, new Set(once.map(call => JSON.stringify(call))).size);
  assert.equal(once.filter(call => call.path === '/api/v1/work-items/summary').length, 4);
  // within 10 s: nothing read again; after it: the lists again, whoami (5 min) and the projects (2 min) not
  f.advance(9_000);
  await f.get('/api/dashboard?profile=public');
  assert.deepEqual(f.hubCalls(), []);
  f.advance(2_000);
  await f.get('/api/dashboard?profile=public');
  assert.deepEqual(f.hubCalls().map(call => call.path).sort(), Array(4).fill('/api/v1/work-items/summary'));
  f.advance(120_000);
  await f.get('/api/dashboard?profile=public');
  assert.deepEqual(f.hubCalls().map(call => call.path).filter(path => !path.includes('work-items')), ['/api/v1/projects']);
});

test('item, progress and project detail read one work item or project; the key decides what is readable', async t => {
  const local = wi('running', { assignee: 'usr_lin', session_machine: 'm-here', session_started_at: ago(60) });
  const remote = wi('running', { session_machine: 'm-far' });
  const f = await fixture(t, {
    me, projects: projects(), items: [local, remote, wi('queued')],
    jobs: [{ work_item_id: local.id, slug: local.slug, status: 'running' }],
    watch: { [local.id]: { known: true, work_item: local.id, slug: local.slug, events: [],
      execution: { workflow_status: 'running', current_step: 'build', steps: { build: { status: 'in_progress', started_at: ago(30) } } } } },
  });
  const item = await f.get(`/api/dashboard/item?profile=public&wi=${local.id}`);
  assert.equal(item.status, 200);
  assert.equal(item.body.item.content, '# 正文');
  // this host's job: its step and since when it runs it (the snapshot's started_at of the current step)
  assert.deepEqual(item.body.item.local, { step: 'build', stepStartedAt: ago(30) });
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

test('执行池: an admin reads every machine; anyone else the machines that hold what they may read', async t => {
  const held = wi('running', { session_machine: 'm-1' });
  const parked = wi('paused', { session_machine: 'm-1' });
  const items = [held, parked, wi('running', { session_machine: 'm-2' }), wi('queued')];
  const machines = [{ id: 'm-1', operator_id: 'usr_lin', role: 'interactive', launcher: 'station', runtime_version: '0.3.0-dev.30',
    live_wi_ids: [held.id, 'wi_unreadable'], last_heartbeat_at: ago(20), heartbeat_age_seconds: 20, stale: false }];
  const f = await fixture(t, { me: admin, projects: projects(), items, machines });
  const body = (await f.get('/api/dashboard/machines?profile=public')).body;
  assert.equal(body.admin, true);
  assert.equal(body.staleAfter, 300);
  assert.deepEqual(body.machines, [{ id: 'm-1', operator: 'usr_lin', role: 'interactive', launcher: 'station', version: '0.3.0-dev.30',
    heartbeatAt: ago(20), heartbeatAgeSeconds: 20, stale: false, items: [held.slug, 'wi_unreadable'] }]);

  const member = await fixture(t, { me, projects: projects(), items });
  const derived = (await member.get('/api/dashboard/machines?profile=public')).body;
  assert.equal(derived.admin, false);
  assert.deepEqual(derived.holders, [{ machine: 'm-1', items: [parked.slug, held.slug] }, { machine: 'm-2', items: [items[2]!.slug] }]);
  assert.equal(member.hubCalls().some(call => call.path === '/api/v1/machines'), false);
});

test('a failed read leaves its count null and says why; a refused key or an old AIHub is an issue', async t => {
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
    'summary:running': refused, 'summary:paused': refused, 'summary:blocked': refused, 'summary:queued': refused } });
  const answer = (await rejected.get('/api/dashboard?profile=public')).body;
  assert.equal(answer.issue.reason, 'keyRejected');
  assert.equal(answer.issue.code, 'AUTH-401');
  assert.deepEqual(answer.counts, { running: null, paused: null, blocked: null, queued: null, awaitingLocal: 0, capped: [] });

  const old = refuse('CORE-404', 'no route');
  const legacy = await fixture(t, { me, projects: projects(), items: [], faults: { 'summary:running': old, 'summary:paused': old,
    'summary:blocked': old, 'summary:queued': old } });
  assert.equal((await legacy.get('/api/dashboard?profile=public')).body.issue.reason, 'unsupported');
  const page = (await legacy.get('/api/dashboard/active?profile=public&status=queued')).body;
  assert.equal(page.issue.reason, 'unsupported');
});

test('GET only, listed parameters once each, a known AIHub; no answer names a forbidden page word', async t => {
  const f = await fixture(t, { me, projects: projects(), items: [wi('running')] });
  assert.equal((await f.raw('/api/dashboard?profile=public', { method: 'POST', body: {} })).status, 405);
  for (const path of ['/api/dashboard', '/api/dashboard?profile=Public', '/api/dashboard?profile=public&extra=1',
    '/api/dashboard?profile=public&profile=public', '/api/dashboard?profile=public&lens=all', '/api/dashboard/active?profile=public',
    '/api/dashboard/active?profile=public&status=wrapped', '/api/dashboard/active?profile=public&status=running&bundle=-x',
    '/api/dashboard/active?profile=public&status=running&cursor=-bad', '/api/dashboard/item?profile=public&wi=nope',
    '/api/dashboard/project?profile=public&project=../x', '/api/dashboard/machines?profile=public&status=running']) {
    assert.equal((await f.get(path)).status, 400, path);
  }
  assert.equal((await f.get('/api/dashboard?profile=nowhere')).status, 404);
  assert.equal((await f.get('/api/dashboard/unknown?profile=public')).status, 404);
  // every route read through GETs only (hubCalls checks each AIHub request's method)
  for (const path of ['/api/dashboard?profile=public', '/api/dashboard/active?profile=public&status=running',
    '/api/dashboard/project?profile=public&project=polyforge', '/api/dashboard/machines?profile=public']) {
    assert.equal((await f.get(path)).status, 200, path);
  }
  assert.ok(f.hubCalls().length > 0);
  const texts = JSON.stringify([(await f.get('/api/dashboard?profile=nowhere')).body, (await f.get('/api/dashboard?profile=public&x=1')).body]);
  for (const word of ['工作站', '客户端', '宿主机', 'Cell']) assert.equal(texts.includes(word), false, word);
});

/** Every status the dashboard knows, for a compile-time check of the union. */
const statuses: DashboardStatus[] = ['running', 'paused', 'blocked', 'queued'];
void statuses;

test('an AIHub that is not serving, or a built-in AIHub that is not running, reads nothing and says why', async t => {
  const f = await fixture(t, { me, projects: projects(), items: [wi('running')] });
  // a second Cell on the default Cell's server is invalid in the registry
  f.s.cell('broken', {});
  const inactive = (await f.get('/api/dashboard?profile=broken')).body;
  assert.equal(inactive.issue.reason, 'inactive');
  assert.match(inactive.issue.error, /invalid/);
  assert.equal((await f.get('/api/dashboard/active?profile=broken&status=running')).body.issue.reason, 'inactive');
  assert.equal((await f.get('/api/dashboard/item?profile=broken&wi=wi_x1')).status, 503);
  assert.deepEqual(f.hubCalls(), []);

  const stopped = await fixture(t, { me, projects: projects(), items: [] }, { builtin: async () => ({ identity: 'builtin', state: 'stopped' }) });
  assert.deepEqual((await stopped.get('/api/dashboard?profile=default')).body.issue, { reason: 'stopped', error: '内置 AIHub 未运行。' });
  assert.deepEqual(stopped.hubCalls(), []);
  const placeholder = await fixture(t, { me, projects: projects(), items: [] }, { builtin: async () => ({ identity: 'placeholder', state: 'unknown' }) });
  assert.equal((await placeholder.get('/api/dashboard?profile=default')).status, 404);
});
