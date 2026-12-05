// carries: apps/workstation/service/dashboard.ts packages/shared/src/dashboard.ts apps/workstation/service/station-pf.ts packages/pf-cli/src/verbs/fleet/ops.ts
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
  /** an AIHub before dev.31: it ignores `mine=` and echoes nothing, and has no live view (`/fleet/live`) */
  oldHub?: true;
  /** AIHub's live view (dev.31): the reporting machines, each with its live summary's jobs (`project`, `slug` as AIHub adds them) */
  fleet?: Item[];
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
  // the live view: an admin's unscoped key sees every machine with operator, slots and drain, anyone else only the
  // machines running a job and of each its id and age; mine and project as AIHub applies them
  s.hub('GET', '/api/v1/fleet/live', req => {
    if (world.oldHub) return refuse('CORE-404', 'no such route');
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

test('B10: a Row carries reporter and assignee; a job a host reports carries its live summary, one on a silent machine says so', async t => {
  const running = wi('running', { reporter: 'usr_lin', assignee: 'usr_ci', session_machine: 'm-ci', session_started_at: ago(900) });
  const silent = wi('running', { session_machine: 'm-old', session_started_at: ago(300) });
  const f = await fixture(t, { me, projects: projects(), items: [running, silent, wi('blocked', { assignee: 'usr_lin' }), wi('queued')],
    fleet: [{ machine_id: 'm-ci', jobs: [{ wi: running.id, state: 'running', step: 'build', round: 2, harness: 'claude', model: 'opus', effort: 'high',
      step_started_at: ago(120), throttled: false, project: 'polyforge', slug: running.slug }] }] });
  const active = (await f.get('/api/dashboard/active?profile=public&status=running')).body;
  assert.deepEqual(active.items.map((row: Row) => [row.slug, row.reporter, row.assignee, row.machine, row.startedAt]),
    [[silent.slug, 'usr_other', undefined, 'm-old', silent.session_started_at], [running.slug, 'usr_lin', 'usr_ci', 'm-ci', running.session_started_at]]);
  const live: RowLive = { state: 'running', step: 'build', round: 2, harness: 'claude', model: 'opus', effort: 'high', stepStartedAt: ago(120), throttled: false };
  assert.deepEqual(active.items[1].live, live);
  // a member's key reads no machine list: the silent machine's version is not known
  assert.deepEqual(active.items[0].unreported, {});
  assert.equal('live' in active.items[0], false);
  const item = (await f.get(`/api/dashboard/item?profile=public&wi=${running.id}`)).body.item;
  assert.equal(item.reporter, 'usr_lin');
  assert.deepEqual(item.live, live, 'the detail shows the current step of any machine');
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
  assert.deepEqual(overview.counts, { running: 3, paused: 1, blocked: 1, queued: 1, awaitingLocal: 0, awaitingElsewhere: 0, throttled: 0, capped: [] });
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
    // running reads every running work item at once (the page pages them); the others one page of 25
    assert.deepEqual(f.hubCalls().filter(call => call.path.startsWith('/api/v1/work-items')).map(call => [call.path, call.query]),
      [[status === 'queued' ? '/api/v1/work-items/summary' : '/api/v1/work-items', { status, mine: 'any', limit: status === 'running' ? '200' : '25' }]],
      status);
  }

  const ops = (await f.get('/api/dashboard?profile=public&lens=ops')).body;
  assert.deepEqual(ops.counts, { running: 4, paused: 2, blocked: 2, queued: 3, awaitingLocal: 0, awaitingElsewhere: 0, throttled: 0, capped: [] });
  assert.equal(ops.attention.length, 4);
  assert.equal(f.hubCalls().some(call => 'mine' in call.query), false);
});

test('B6: 只看我的 pages at the AIHub: 25 a page, its cursor passed through as is; never a host cursor or a host cap', async t => {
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
  // a cursor of another shape is refused before any read
  assert.equal((await f.get('/api/dashboard/active?profile=public&lens=mine&status=paused&cursor=-bad')).status, 400);
  assert.deepEqual(f.hubCalls(), []);
});

test('B6: an AIHub before dev.31 does not echo mine: 只看我的 says it is too old and shows nothing; 运维视角 still reads', async t => {
  const f = await fixture(t, { me, projects: projects(), items: [wi('running', { reporter: 'usr_lin' }), wi('running'), wi('queued')], oldHub: true });
  const overview = (await f.get('/api/dashboard?profile=public&lens=mine')).body;
  assert.equal(overview.issue.reason, 'mineUnsupported');
  assert.equal(overview.issue.error, '此 AIHub 版本过旧，不支持「只看我的」，请切换到运维视角，或联系 AIHub 管理员升级。');
  assert.match(overview.issue.detail, /queue --mine: this AIHub does not filter the list by owner/);
  assert.match(overview.issue.detail, /AIHub 版本过旧，不支持按我筛选，请升级 AIHub/);
  assert.deepEqual(overview.counts, { running: null, paused: null, blocked: null, queued: null, awaitingLocal: 0, awaitingElsewhere: null,
    throttled: null, capped: [] });
  assert.equal(overview.attention.length, 0);
  const page = (await f.get('/api/dashboard/active?profile=public&lens=mine&status=running')).body;
  assert.equal(page.issue.reason, 'mineUnsupported');
  assert.equal('items' in page, false);
  const ops = (await f.get('/api/dashboard?profile=public&lens=ops')).body;
  assert.equal(ops.issue, undefined);
  // 运维视角 still reads; the live view's numbers are absent and say why (the AIHub has none)
  assert.deepEqual(ops.counts, { running: 2, paused: 0, blocked: 0, queued: 1, awaitingLocal: 0, awaitingElsewhere: null, throttled: null, capped: [] });
  assert.equal(ops.live, 'unsupported');
  for (const word of ['工作站', '客户端', '宿主机', 'Cell']) assert.equal(JSON.stringify([overview.issue.error, page.issue.error]).includes(word), false, word);
});

test('B7: 执行 asks AIHub for one page: status, bundle, after and limit=25, no project; the cursor goes through unchanged', async t => {
  const items = Array.from({ length: 27 }, () => wi('paused', { session_machine: 'm-1', session_started_at: ago(100) }));
  const f = await fixture(t, { me, projects: projects(), items: [...items, wi('paused', { bundle_name: 'micro' }), wi('queued'),
    wi('queued', { bundle_name: null })] });
  const first = await f.get('/api/dashboard/active?profile=public&status=paused&bundle=develop');
  assert.equal(first.status, 200);
  assert.equal(first.body.items.length, 25);
  assert.equal(first.body.items[0].machine, 'm-1');
  const read = f.hubCalls().filter(call => call.path.startsWith('/api/v1/work-items'));
  assert.deepEqual(read, [{ path: '/api/v1/work-items', query: { status: 'paused', bundle: 'develop', limit: '25' } }]);
  // AIHub's next_cursor, as is, both ways
  assert.equal(first.body.nextCursor, cursorOf(items[2]!));
  const second = await f.get(`/api/dashboard/active?profile=public&status=paused&bundle=develop&cursor=${first.body.nextCursor}`);
  assert.deepEqual(ids(second.body.items), [items[1]!.slug, items[0]!.slug]);
  assert.equal('nextCursor' in second.body, false);
  assert.deepEqual(f.hubCalls().filter(call => call.path.startsWith('/api/v1/work-items')),
    [{ path: '/api/v1/work-items', query: { status: 'paused', bundle: 'develop', limit: '25', after: first.body.nextCursor } }]);

  // a project named: the read names it; queued reads summary rows and leaves out registered work items
  await f.get('/api/dashboard/active?profile=public&status=paused&project=polyforge');
  assert.deepEqual(f.hubCalls().filter(call => call.path.startsWith('/api/v1/work-items')),
    [{ path: '/api/v1/work-items', query: { project: 'polyforge', status: 'paused', limit: '25' } }]);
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
    jobs: [{ work_item_id: awaiting.id, slug: awaiting.slug, status: 'needs_input', needs_input: true, question_id: ago(10) }],
  });
  const body = (await f.get('/api/dashboard?profile=public')).body;
  assert.equal(body.attentionTotal, 10);
  assert.deepEqual(body.attention.map((row: AttentionRow) => [row.slug, row.reasons]), [
    [awaiting.slug, ['awaiting', 'stale']], [onStale.slug, ['stale']],
    ...blocked.slice(0, 6).map(row => [row.slug, ['blocked']])]);
  assert.deepEqual(body.attention[0].local, { awaiting: true }, 'this host\'s job waits for the owner (its status row says so; no watch per job)');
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
  // the lists and the live view (dev.31) again
  assert.deepEqual(f.hubCalls().map(call => call.path).sort(), ['/api/v1/fleet/live', ...Array(4).fill('/api/v1/work-items/summary')]);
  f.advance(120_000);
  await f.get('/api/dashboard?profile=public');
  assert.deepEqual(f.hubCalls().map(call => call.path).filter(path => !path.includes('work-items') && path !== '/api/v1/fleet/live'), ['/api/v1/projects']);
});

test('item, progress and project detail read one work item or project; the key decides what is readable', async t => {
  const local = wi('running', { assignee: 'usr_lin', session_machine: 'm-here', session_started_at: ago(60) });
  const remote = wi('running', { session_machine: 'm-far' });
  const f = await fixture(t, {
    me, projects: projects(), items: [local, remote, wi('queued')],
    jobs: [{ work_item_id: local.id, slug: local.slug, status: 'running' }],
    watch: { [local.id]: { known: true, work_item: local.id, slug: local.slug, events: [],
      execution: { workflow_status: 'running', current_step: 'build', steps: { build: { status: 'in_progress', started_at: ago(30) } } } } },
    fleet: [{ machine_id: 'm-here', jobs: [{ wi: local.id, state: 'running', step: 'build', step_started_at: ago(30), harness: 'pi', throttled: false,
      project: 'polyforge', slug: local.slug }] }],
  });
  const item = await f.get(`/api/dashboard/item?profile=public&wi=${local.id}`);
  assert.equal(item.status, 200);
  assert.equal(item.body.item.content, '# 正文');
  // its step and since when it runs it: the live view's, for this host's job as for any other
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

test('执行池: an admin reads every machine; anyone else the machines that hold what they may read', async t => {
  const held = wi('running', { session_machine: 'm-1' });
  const parked = wi('paused', { session_machine: 'm-1' });
  const items = [held, parked, wi('running', { session_machine: 'm-2' }), wi('queued')];
  const machines = [{ id: 'm-1', operator_id: 'usr_lin', role: 'interactive', launcher: 'station', runtime_version: '0.3.0-dev.30',
    live_wi_ids: [held.id, 'wi_unreadable'], last_heartbeat_at: ago(20), heartbeat_age_seconds: 20, stale: false }];
  const slots = { max: 6, busy: 4, pending: 2, tasks_max: 2, tasks_busy: 1 };
  const f = await fixture(t, { me: admin, projects: projects(), items, machines: [...machines, { ...machines[0]!, id: 'm-old', runtime_version: '0.3.0-dev.30' }],
    fleet: [{ machine_id: 'm-1', operator_id: 'usr_lin', slots, drain: 'upgrade', jobs: [] }] });
  const body = (await f.get('/api/dashboard/machines?profile=public')).body;
  assert.equal(body.admin, true);
  assert.equal(body.staleAfter, 300);
  // its live summary's slots and drain (dev.31); a machine that sends none has no live part
  assert.deepEqual(body.machines, [{ id: 'm-1', operator: 'usr_lin', role: 'interactive', launcher: 'station', version: '0.3.0-dev.30',
    heartbeatAt: ago(20), heartbeatAgeSeconds: 20, stale: false, items: [held.slug, 'wi_unreadable'],
    live: { slots: { busy: 4, max: 6, pending: 2, tasksBusy: 1, tasksMax: 2 }, drain: 'upgrade' } },
  { id: 'm-old', operator: 'usr_lin', role: 'interactive', launcher: 'station', version: '0.3.0-dev.30',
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
  assert.deepEqual(answer.counts, { running: null, paused: null, blocked: null, queued: null, awaitingLocal: 0, awaitingElsewhere: null, throttled: null,
    capped: [] });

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
    '/api/dashboard/project?profile=public&project=../x', '/api/dashboard/machines?profile=public&status=running',
    // running is read whole and paged on the page: no cursor; a machine id of another shape
    '/api/dashboard/active?profile=public&status=running&cursor=abc', '/api/dashboard/live?profile=public&machine=-x',
    '/api/dashboard/live?profile=public&status=running']) {
    assert.equal((await f.get(path)).status, 400, path);
  }
  assert.equal((await f.get('/api/dashboard?profile=nowhere')).status, 404);
  assert.equal((await f.get('/api/dashboard/unknown?profile=public')).status, 404);
  // every route read through GETs only (hubCalls checks each AIHub request's method)
  for (const path of ['/api/dashboard?profile=public', '/api/dashboard/active?profile=public&status=running',
    '/api/dashboard/project?profile=public&project=polyforge', '/api/dashboard/machines?profile=public', '/api/dashboard/live?profile=public']) {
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

/** A live job of the fake AIHub's view. */
const liveJob = (item: Item, extra: Item = {}) => ({ wi: item.id, state: 'running', step: 'build', round: 1, harness: 'pi', model: 'glm-5.3',
  step_started_at: ago(60), throttled: false, project: item.project, slug: item.slug, ...extra });

test('dev.31 live: one fleet read every 10 s at most, shared by every route and request; lens=mine is mine=any', async t => {
  const run = wi('running', { session_machine: 'm-a', reporter: 'usr_lin' });
  const f = await fixture(t, { me: admin, projects: projects(), items: [run],
    fleet: [{ machine_id: 'm-a', operator_id: 'usr_lin', slots: { max: 4, busy: 1, pending: 0, tasks_max: 2, tasks_busy: 0 }, jobs: [liveJob(run)] }] });
  const fleetCalls = () => f.hubCalls().filter(call => call.path === '/api/v1/fleet/live');
  // two pages at once, then the overview and 执行 within 10 s: one read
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
  // 10 s later: read again
  f.advance(10_000);
  await f.get('/api/dashboard/live?profile=public');
  assert.equal(fleetCalls().length, 1);
  // lens=mine, a project, a machine: AIHub's own filters
  await f.get('/api/dashboard/live?profile=public&lens=mine&project=polyforge&machine=m-a');
  assert.deepEqual(fleetCalls(), [{ path: '/api/v1/fleet/live', query: { project: 'polyforge', mine: 'any', machine: 'm-a' } }]);
});

test('dev.31 live: 运行态势 counts other machines\' questions and rate-limited jobs, an admin the slots; 需要关注 lists them', async t => {
  const asking = wi('running', { session_machine: 'm-b', updated_at: ago(30) });
  const throttled = wi('running', { session_machine: 'm-b', updated_at: ago(40) });
  const local = wi('running', { session_machine: 'm-here', updated_at: ago(50) });
  const onStale = wi('running', { session_machine: 'm-gone', updated_at: ago(60) });
  const paused = wi('paused', { updated_at: ago(70) });
  const f = await fixture(t, {
    me: admin, projects: projects(), items: [asking, throttled, local, onStale, paused],
    jobs: [{ work_item_id: local.id, slug: local.slug, status: 'needs_input', needs_input: true }],
    fleet: [
      { machine_id: 'm-b', slots: { max: 6, busy: 2, pending: 1, tasks_max: 2, tasks_busy: 0 },
        jobs: [liveJob(asking, { state: 'needs_input', question: { id: 'q1', since: ago(30), summary: '用哪个分支？' } }), liveJob(throttled, { throttled: true })] },
      { machine_id: 'm-here', slots: { max: 4, busy: 0, pending: 0, tasks_max: 2, tasks_busy: 0 },
        jobs: [liveJob(local, { state: 'needs_input', question: { id: 'q2', since: ago(50), summary: '继续吗？' } })] },
      { machine_id: 'm-gone', stale: true, age_seconds: 200, slots: { max: 8, busy: 8, pending: 0, tasks_max: 2, tasks_busy: 0 }, jobs: [liveJob(onStale)] },
    ],
  });
  const body = (await f.get('/api/dashboard?profile=public')).body;
  assert.equal(body.counts.awaitingLocal, 1);
  assert.equal(body.counts.awaitingElsewhere, 1, 'the local job\'s question is 本机待答, not counted twice');
  assert.equal(body.counts.throttled, 1);
  assert.deepEqual(body.slots, { busy: 2, max: 10, staleJobs: 1 }, 'fresh machines\' slots; the stale one only by what it holds');
  assert.equal('live' in body, false);
  assert.deepEqual(body.attention.map((row: AttentionRow) => [row.slug, row.reasons]), [
    [local.slug, ['awaiting']], [throttled.slug, ['throttled']], [asking.slug, ['awaitingElsewhere']], [paused.slug, ['paused']]]);
  assert.equal(body.attention[2].live.question, '用哪个分支？');
  // a member: the same counts of what it may read, no slots
  const member = await fixture(t, { me, projects: projects(), items: [asking, throttled],
    fleet: [{ machine_id: 'm-b', slots: { max: 6, busy: 2, pending: 1, tasks_max: 2, tasks_busy: 0 },
      jobs: [liveJob(asking, { state: 'needs_input', question: { id: 'q1', since: ago(30), summary: 'q' } }), liveJob(throttled, { throttled: true })] }] });
  const seen = (await member.get('/api/dashboard?profile=public')).body;
  assert.deepEqual([seen.counts.awaitingElsewhere, seen.counts.throttled, 'slots' in seen], [1, 1, false]);
});

test('dev.31 执行 at running: every running work item at once with its live summary; no watch per job; a silent machine\'s version', async t => {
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
  assert.ok(onA.every((row: Row) => row.live?.step === 'build' && !row.unreported));
  assert.ok(onOld.every((row: Row) => !row.live && row.unreported?.version === '0.3.0-dev.30'));
  const calls = f.hubCalls();
  assert.deepEqual(calls.filter(call => call.path === '/api/v1/work-items').map(call => call.query), [{ status: 'running', limit: '200' }]);
  // the list's step is the live view's: this host's jobs are not watched one by one any more
  assert.equal(f.s.seen.some(line => line.includes('/watch')), false);
});

test('dev.31 an AIHub before the live view: the live parts say unsupported and stay empty; nothing else is read for them', async t => {
  const run = wi('running', { session_machine: 'm-a' });
  const f = await fixture(t, { me: admin, projects: projects(), items: [run], machines: [{ id: 'm-a', runtime_version: '0.3.0-dev.31' }],
    faults: { fleet: refuse('CORE-404', 'no such route') } });
  const live = (await f.get('/api/dashboard/live?profile=public')).body;
  assert.equal(live.unsupported, true);
  assert.deepEqual([live.machines, live.jobs, 'issue' in live], [[], [], false]);
  const overview = (await f.get('/api/dashboard?profile=public')).body;
  assert.equal(overview.live, 'unsupported');
  assert.deepEqual([overview.counts.awaitingElsewhere, overview.counts.throttled, 'slots' in overview, 'unavailable' in overview], [null, null, false, false]);
  const page = (await f.get('/api/dashboard/active?profile=public&status=running')).body;
  assert.equal(page.live, 'unsupported');
  assert.deepEqual([page.items[0].slug, 'live' in page.items[0], 'unreported' in page.items[0]], [run.slug, false, false]);
  assert.equal((await f.get('/api/dashboard/machines?profile=public')).body.live, 'unsupported');
  // a fleet read that fails otherwise is a gap, not an issue: the rest reads
  const failing = await fixture(t, { me, projects: projects(), items: [run], faults: { fleet: refuse('CORE-500', 'database is locked') } });
  const gap = (await failing.get('/api/dashboard?profile=public')).body;
  assert.equal(gap.issue, undefined);
  assert.equal(gap.counts.running, 1);
  assert.equal(gap.counts.throttled, null);
  assert.match(gap.unavailable, /机群实时数据/);
});
