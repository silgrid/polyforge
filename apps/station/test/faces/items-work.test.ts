// carries: packages/workitem/src/work-items.ts apps/station/src/assemble.ts apps/station/src/faces/items.ts apps/station/test/faces/items-station.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { deflateRawSync } from 'node:zlib';
import { pfConcurrency, type Pf } from '@polyforge/contract/host';
import { offlinePf } from '../../src/assemble.ts';
import { emptyLocalCardFacts, type LocalCardFacts } from '@polyforge/contract';
import type { Pair } from '@polyforge/workspace';
import { stubScope, unregistered } from '../data-routes.ts';
import { serveItems } from './items-fixture.ts';
import { workItemsStation, type WorkReply } from './items-station.ts';

const readQueues = (...projects: string[]) => ({ queues: projects.map(project => ({ project, tickets: [] })) });

const wi = 'wi_fixture1';
const taskId = 'task_0123456789abcdef';
const prefix = '/api/polyforge';
const watch = `/watch?wi=${wi}&profile=fixture-cell`;
const rowCreated = '2026-11-29T16:00:00Z';
const row = { id: wi, slug: 'polyforge#286', project: 'polyforge', goal: '验证工单与运行侧栏', status: 'running', bundle_name: 'quick-fix',
  created_at: rowCreated };
const task = { id: taskId, spec: { project: 'polyforge', title: '验证任务' }, state: 'completed', report_tail: '任务结论' };
const noPairs = '工作空间未配置 AIHub · 项目。';
const cellOutOfScope = '该 AIHub 不属于此工作空间。';
const pairOutOfScope = '该 AIHub · 项目不属于此工作空间。';
const workOutOfScope = '工单所属项目不属于此工作空间。';
const workMissing = '未找到此工单。';
const scopeUnavailable = '无法读取工作空间的 AIHub 配置。';
type Call = { profile: string; argv: string[] };
const project = 'polyforge';
const asked = '2026-11-29T16:27:40Z';
const at = '2026-11-29T16:27:41Z';
const fixtureTask = { id: taskId, spec: { project, title: '验证任务' }, state: 'completed' };
const baseline: Record<string, unknown> = {
  queue: { items: [row], total: 1, next_cursor: '' },
  'file show': { ...row, content: '# 工单正文' },
  'file note list': { notes: [], tickets: [] },
  'task list': { tasks: [{ ...fixtureTask, prompt_summary: '# Prohibited actions', report_tail: '任务结论' }] },
  'task show': { ...fixtureTask, spec: { ...fixtureTask.spec, prompt: '# Prohibited actions\n原始提示' }, report: '# 任务报告\n任务结论' },
  'ops status': { queue: { running: 1, max_concurrent: 2 }, jobs: [{ work_item_id: wi, slug: row.slug, status: 'running' }] },
  watch: { known: true, work_item: wi, slug: row.slug,
    execution: { workflow_status: 'running', current_step: 'build', steps: { build: { status: 'in_progress', started_at: asked } } },
    events: [] },
  transcript: { work_item: wi, slug: row.slug,
    dispatches: [{ spawn: 1, step: 'build', round: 1, harness: 'pi', started_at: asked, running: true }],
    selection: { step: 'build', round: 1, spawns: [1] },
    entries: [{ seq: 1, spawn: 1, at, role: 'assistant', kind: 'text', text: '开始构建' }],
    total: 1, after: 0, next_after: 1, more: false },
  override: { work_item: wi, posture: 'running', steps: [
    { id: 'build', status: 'in_progress', skippable: false, can_override_models: true, models: ['claude:claude-opus-5-5:high'], models_by: 'owner',
      effective: ['claude:claude-opus-5-5:high'], source: 'step override', model_effect_scope: 'next_dispatch' },
    { id: 'merge', skippable: true, can_override_models: true, effective: [], source: '' },
  ] },
  'override write': { work_item: wi, changed: true, posture: 'running', published: true,
    step: { id: 'merge', skippable: true, skip: true, skip_by: 'owner', can_override_models: true } },
  'file create': { ...row, id: 'wi_created1', slug: `${project}#287`, status: 'ready', goal: '新建的工单', updated_at: at },
};
function toWork(reply: any): WorkReply {
  const base = { ...(reply.delay ? { delay: reply.delay } : {}), ...(reply.pageless ? { pageless: true } : {}) };
  if (Object.hasOwn(reply, 'json')) return { ...base, json: reply.json };
  if (reply.stdout !== undefined) return { ...base, text: reply.stdout };
  const envelope = String(reply.stderr ?? '').trim().split('\n').map(text => { try { return JSON.parse(text); } catch { return undefined; } })
    .findLast(doc => typeof doc?.code === 'string');
  if (envelope) return { ...base, refuse: [envelope.code, envelope.detail ?? envelope.code, envelope.extra] };
  return { ...base, refuse: ['DAEMON-500', String(reply.stderr ?? '').trim().replace(/^pf: /, '') || 'fixture: failed'] };
}

const secret = 'synthetic-secret-never-forward';
const stationSecrets = ['PF_STATION_PASSWORD', 'PF_API_KEY', 'PF_USER_ID', 'PF_PROFILE', 'ANTHROPIC_API_KEY'];
const savedEnv = new Map(stationSecrets.map(key => [key, process.env[key]]));
for (const key of stationSecrets) process.env[key] = `${secret}:${key}`;
after(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function fixture(t: TestContext, options: { missing?: boolean; pairs?: (a: string, b: string) => Pair[]; unreadable?: boolean;
  listTimeoutMs?: number; jobsShareMs?: number; facts?: LocalCardFacts | ((profile: string) => LocalCardFacts);
  retryClaimed?: (profile: string, wi: string) => unknown; closed?: (profile: string, project: string, wi: string) => unknown } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-work-items-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const a = join(root, 'ws-a');
  const b = join(root, 'ws-b');
  await mkdir(a);
  await mkdir(b);
  const station = workItemsStation(root, { default: { userId: 'usr_owner' }, 'fixture-cell': { userId: 'usr_owner' }, 'other-cell': { userId: 'usr_owner' } },
    baseline);
  const replies = (overrides: Record<string, unknown> = {}) => station.replies(Object.fromEntries(Object.entries(overrides).map(([key, reply]) => [key, toWork(reply)])));
  const pairs = options.pairs?.(a, b) ?? [{ workspace: a, profile: 'fixture-cell', project: 'polyforge' }];
  const { scope, state } = stubScope(options.unreadable ? undefined : pairs, [a, b]);
  const pf: Pf = options.missing ? offlinePf() : station.pf;
  const served = await serveItems(t, pf, root, scope, { listTimeoutMs: options.listTimeoutMs, jobsShareMs: options.jobsShareMs ?? 0, retryClaimed: options.retryClaimed, closed: options.closed,
    localCards: profile => typeof options.facts === 'function' ? options.facts(profile) : options.facts ?? emptyLocalCardFacts() });
  const lines = async (): Promise<Record<string, any>[]> => station.log;
  const fullCalls = async (): Promise<Call[]> => station.log.flatMap(line => 'argv' in line ? [{ profile: line.prefix[1], argv: line.argv }] : []);
  const raw: typeof served.raw = async (path, options) => {
    const reply = await served.raw(path, options);
    assert.ok(!JSON.stringify(reply.body).includes(secret), `a station credential reached the answer of ${path}`);
    assert.ok(!JSON.stringify([station.seen, station.stdins]).includes(secret), 'a station credential reached a request');
    return reply;
  };
  return { ...served, raw, a, b, pairs, state, replies, lines, fullCalls, station,
    async calls(): Promise<string[][]> {
      return (await fullCalls()).map(call => {
        assert.equal(call.profile, 'fixture-cell');
        return call.argv;
      });
    },
    async stdins(): Promise<string[]> {
      return [...station.stdins];
    },
  };
}

const { created_at: _, ...rowFields } = row;
const projectedWork = { ...rowFields, createdAt: rowCreated, profile: 'fixture-cell', displayStatus: 'running' };
const displayOf = (status: unknown) => ({ draft: 'draft', needs_owner: 'awaiting_analysis', ready: 'ready', running: 'running', paused: 'paused',
  parked: 'parked', wrapping: 'wrapping', done: 'done', canceled: 'canceled', failed: 'failed' } as Record<string, string>)[String(status)] ?? 'draft';
const listed = ({ created_at, ...fields }: Record<string, unknown>, profile = 'fixture-cell') => ({ ...fields, createdAt: created_at, profile, displayStatus: displayOf(fields.status) });
const baseTask = { id: taskId, project: 'polyforge', profile: 'fixture-cell', status: 'completed', goal: '验证任务' };
const post = (text = '确认', profile = 'fixture-cell') => ({ method: 'POST', body: { wi, profile, text } });
const skipMerge = (body: Record<string, unknown> = {}) => ({ method: 'POST', body: { wi, profile: 'fixture-cell', step: 'merge', action: 'skip', ...body } });
const unordered = (calls: unknown[]) => calls.map(call => JSON.stringify(call)).sort();
const onExit = (code: string, detail: string, reason?: string, context = '') => ({
  exit: 1, stderr: `${context ? `${context}\n` : ''}${JSON.stringify({ code, detail, extra: { reason } })}\n`,
});
const statusQueue = (project: string, limit: string, briefs = true) => ['draft', 'needs_owner', 'ready', 'running', 'paused', 'parked', 'wrapping'].map(status =>
  ['queue', '--project', project, ...(briefs && status === 'needs_owner' ? [] : ['--summary']), '--status', status, '--limit', limit]);
const activeQueue = (project: string) => statusQueue(project, '50');
const cardQueue = (project: string, local: boolean) => [
  ['queue', '--project', project, '--status', 'needs_owner', '--limit', '200'],
  ...['parked', 'draft', 'ready', ...(local ? ['running', 'paused', 'wrapping'] : [])].map(status =>
    ['queue', '--project', project, '--summary', '--status', status, '--limit', '200']),
];

test('list and detail commands project the official pf JSON onto the workstation wire', async t => {
  const f = await fixture(t);
  await f.replies({ queue: { json: { items: [{ ...row, content: 'body-on-list', attrs: { secret: true }, updated_at: '2026-11-29T16:27:41Z' },
    { ...row, id: 'wi_other', project: 'other', slug: 'other#286' }] } },
  'ops status': { json: { queue: {}, jobs: [] } },
  'task list': { json: { tasks: [{ ...task, report: 'report-on-list', spec: { ...task.spec, prompt: 'prompt-on-list' },
    candidate: 'claude:claude-opus-5-5:high', started_at: '2026-11-29T16:20:00Z', ended_at: '2026-11-29T16:24:03Z', wall_consumed_ns: 243_000_000_000 },
    { ...task, id: 'task_1111111111111111', spec: { project: 'other' } },
    { id: 'task_2222222222222222', state: 'running', spec: { project, prompt: 'unexpected full prompt' },
      started_at: '2026-11-29T16:25:00Z', ended_at: '0001-01-01T00:00:00Z', wall_consumed_ns: 0 }] } } });
  assert.deepEqual((await f.raw(`${prefix}/work-items?project=polyforge`)).body, {
    items: [{ ...projectedWork, updatedAt: '2026-11-29T16:27:41Z' }], pairs: f.pairs });
  assert.deepEqual((await f.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`)).body, { item: { ...projectedWork, content: '# 工单正文' } });
  assert.deepEqual((await f.raw(`${prefix}/tasks`)).body, { pairs: f.pairs, tasks: [
    { ...baseTask, summary: '任务结论', model: 'claude:claude-opus-5-5:high', startedAt: '2026-11-29T16:20:00Z',
      endedAt: '2026-11-29T16:24:03Z', wallMs: 243_000 },
    { ...baseTask, id: 'task_2222222222222222', status: 'running', goal: '任务 task_2222222222222222', startedAt: '2026-11-29T16:25:00Z' },
  ] });
  assert.deepEqual((await f.raw(`${prefix}/tasks/${taskId}?profile=fixture-cell`)).body, { task: { ...baseTask, content: '# 任务报告\n任务结论' } });
  assert.deepEqual(unordered(await f.calls()), unordered([...activeQueue('polyforge'), ['ops', 'status'], ['file', 'show', wi],
    ['file', 'note', 'list', wi], ['task', 'list'], ['task', 'show', taskId]]));
});

test('task titles come only from explicit metadata or safe IDs on list and detail', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  for (const [metadata, expected] of [
    [{ title: '分析 polyforge#286：验证工单与运行侧栏' }, '分析 polyforge#286：验证工单与运行侧栏'],
    [{ title: '   ' }, `任务 ${taskId}`],
    [{ title: 'not\na single line' }, `任务 ${taskId}`],
  ] as const) {
    const item = { ...fixtureTask, prompt_summary: '# Prohibited actions', spec: { project, prompt: 'raw prompt', ...metadata } };
    await f.replies({ 'task list': { json: { tasks: [item] } }, 'task show': { json: item } });
    assert.deepEqual((await f.raw(`${prefix}/tasks`)).body, { pairs: f.pairs, tasks: [{ ...baseTask, goal: expected }] });
    assert.deepEqual((await f.raw(`${prefix}/tasks/${taskId}?profile=fixture-cell`)).body, { task: { ...baseTask, goal: expected } });
  }
  assert.deepEqual(await f.calls(), Array.from({ length: 3 }, () => [['task', 'list'], ['task', 'show', taskId]]).flat());
});

const multi = (a: string, b: string): Pair[] => [
  { workspace: a, profile: 'fixture-cell', project: 'polyforge' },
  { workspace: a, profile: 'fixture-cell', project: 'web' },
  { workspace: b, profile: 'other-cell', project: 'docs' },
  { workspace: b, profile: 'fixture-cell', project: 'polyforge' },
];
const webRow = { ...row, id: 'wi_web1', slug: 'web#3', project: 'web', status: 'ready', created_at: '2026-11-29T15:00:00Z' };
const docsRow = { ...row, id: 'wi_docs1', slug: 'docs#9', project: 'docs', created_at: '2026-11-29T14:00:00Z' };
const multiReplies = {
  'queue/web': { json: { items: [webRow] } },
  'other-cell/queue/docs': { json: { items: [docsRow, row] } },
  'other-cell/ops status': { json: { queue: {}, jobs: [{ work_item_id: 'wi_docs1', slug: 'docs#9', status: 'running' },
    { work_item_id: wi, slug: row.slug, status: 'running' }] } },
  'watch/wi_docs1': { json: { known: true, work_item: 'wi_docs1', slug: 'docs#9',
    execution: { workflow_status: 'running', current_step: 'review', steps: {} }, events: [] } },
};

test('lists merge every scoped pair through its own Cell and workspace, rows carry profile and project', async t => {
  const f = await fixture(t, { pairs: multi });
  await f.replies(multiReplies);
  const all = await f.raw(`${prefix}/work-items`);
  assert.deepEqual(all.body, { pairs: f.pairs, items: [
    { ...projectedWork, currentStep: 'build' }, listed(webRow),
    { ...listed(docsRow, 'other-cell'), currentStep: 'review' },
  ] });
  assert.deepEqual(unordered(await f.fullCalls()), unordered([
    ...activeQueue('polyforge').map(argv => ({ profile: 'fixture-cell', argv })),
    ...activeQueue('web').map(argv => ({ profile: 'fixture-cell', argv })),
    ...activeQueue('docs').map(argv => ({ profile: 'other-cell', argv })),
    { profile: 'fixture-cell', argv: ['ops', 'status'] },
    { profile: 'other-cell', argv: ['ops', 'status'] },
    { profile: 'fixture-cell', argv: ['watch', wi, '--once'] },
    { profile: 'other-cell', argv: ['watch', 'wi_docs1', '--once'] },
  ]));

  const before = (await f.fullCalls()).length;
  const inB = await f.raw(`${prefix}/work-items?workspace=${encodeURIComponent(f.b)}`);
  assert.deepEqual(inB.body.pairs, f.pairs.slice(2));
  assert.deepEqual(inB.body.items.map((item: { slug: string; profile: string }) => [item.profile, item.slug]),
    [['fixture-cell', 'polyforge#286'], ['other-cell', 'docs#9']]);
  assert.ok((await f.fullCalls()).length > before);
  assert.deepEqual((await f.raw(`${prefix}/work-items?profile=other-cell`)).body.items.map((item: { slug: string }) => item.slug), ['docs#9']);
  assert.deepEqual((await f.raw(`${prefix}/work-items?project=web`)).body.items.map((item: { slug: string }) => item.slug), ['web#3']);

  const count = (await f.fullCalls()).length;
  for (const path of ['/work-items?profile=other-cell&project=web', '/work-items?profile=nobody', '/tasks?project=elsewhere',
    `/cards?workspace=${encodeURIComponent(f.b)}&project=web`]) {
    assert.equal((await f.raw(prefix + path)).status, 403, path);
  }
  assert.deepEqual(await f.raw(`${prefix}/cards?workspace=/elsewhere`), { status: 404, body: { error: unregistered } });
  assert.equal((await f.fullCalls()).length, count);
});

test('a failed pair leaves the others listed and names itself', async t => {
  const f = await fixture(t, { pairs: multi });
  await f.replies({ ...multiReplies, 'queue/web': { exit: 1, stderr: 'private failure' } });
  const { body } = await f.raw(`${prefix}/work-items`);
  assert.deepEqual(body.items.map((item: { slug: string }) => item.slug), ['polyforge#286', 'docs#9']);
  assert.equal(body.unavailable, '无法读取 fixture-cell·web 的工单。');
  assert.equal(body.reason, 'fixture-cell·web：pf 返回 DAEMON-500：private failure。');
  assert.equal(body.detail.split('\n\n').length, 7);
  await f.replies({ ...multiReplies, 'other-cell/task list': { exit: 1, stderr: 'down' } });
  const tasks = (await f.raw(`${prefix}/tasks`)).body;
  assert.deepEqual(tasks.tasks.map((row: { profile: string }) => row.profile), ['fixture-cell']);
  assert.equal(tasks.unavailable, '无法读取 other-cell 的任务。');
  assert.equal(tasks.reason, 'other-cell：pf 返回 DAEMON-500：down。');
});

test('pair queues run at most four at a time', async t => {
  const projects = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
  const f = await fixture(t, { pairs: a => projects.map(project => ({ workspace: a, profile: 'fixture-cell', project })) });
  await f.replies({ queue: { delay: 150, json: { items: [], total: 0 } }, 'ops status': { json: { queue: {}, jobs: [] } } });
  assert.deepEqual((await f.raw(`${prefix}/work-items?status=all`)).body.items, []);
  const queued = new Set<number>();
  let open = 0;
  let peak = 0;
  for (const line of await f.lines()) {
    if (line.argv?.[0] === 'queue') { queued.add(line.pid); peak = Math.max(peak, ++open); }
    else if (queued.has(line.end)) open--;
  }
  assert.equal(queued.size, 6);
  assert.ok(peak > 1 && peak <= 4, `peak ${peak}`);
});

test('tasks read one task list per Cell and keep the tasks of its projects in scope', async t => {
  const f = await fixture(t, { pairs: multi });
  await f.replies({ 'task list': { json: { tasks: [task, { ...task, id: 'task_1111111111111111', spec: { project: 'web' } },
    { ...task, id: 'task_2222222222222222', spec: { project: 'docs' } }] } } });
  assert.deepEqual((await f.raw(`${prefix}/tasks`)).body.tasks.map(({ id, profile, project }: Record<string, string>) => [profile, project, id]), [
    ['fixture-cell', 'polyforge', taskId], ['fixture-cell', 'web', 'task_1111111111111111'], ['other-cell', 'docs', 'task_2222222222222222'],
  ]);
  assert.deepEqual(unordered(await f.fullCalls()), unordered([
    { profile: 'fixture-cell', argv: ['task', 'list'] }, { profile: 'other-cell', argv: ['task', 'list'] }]));
});

test('cards read one ops status per Cell and keep its jobs in scope', async t => {
  const facts: LocalCardFacts = { ...emptyLocalCardFacts(), runs: [
    { wi, project: 'polyforge', slug: row.slug, status: 'active', awaiting: 'session', returnedToDraft: false, claimed: true,
      ownerPaused: false, step: 'build' },
    { wi: 'wi_docs1', project: 'docs', slug: 'docs#9', status: 'active', awaiting: 'session', returnedToDraft: false, claimed: true,
      ownerPaused: false, step: 'review' },
  ] };
  const f = await fixture(t, { pairs: multi, facts: profile => profile === 'other-cell' ? { ...emptyLocalCardFacts(), runs: facts.runs.slice(1) } : { ...emptyLocalCardFacts(), ...readQueues('web'), runs: facts.runs.slice(0, 1) } });
  await f.replies(multiReplies);
  const cards = await f.raw(`${prefix}/cards`);
  assert.deepEqual(cards.body, { cards: [
    { key: `wi:fixture-cell:${wi}`, wi, profile: 'fixture-cell', workspace: f.a, project: 'polyforge', slug: row.slug, goal: row.goal,
      status: 'running', group: 'running', step: 'build' },
    { key: 'wi:other-cell:wi_docs1', wi: 'wi_docs1', profile: 'other-cell', workspace: f.b, project: 'docs', slug: 'docs#9', goal: row.goal,
      status: 'running', group: 'running', step: 'review' },
    { key: 'wi:fixture-cell:wi_web1', wi: 'wi_web1', profile: 'fixture-cell', workspace: f.a, project: 'web', slug: 'web#3', goal: row.goal,
      status: 'ready', group: 'queue', createdAt: webRow.created_at },
  ], failures: [] });
  const argv = (await f.fullCalls()).map(call => [call.profile, ...call.argv]);
  assert.deepEqual(argv.filter(call => call[1] === 'ops').length, 2);
  assert.deepEqual(unordered(argv.filter(call => call[1] === 'queue')), unordered([
    ...cardQueue('polyforge', true).map(call => ['fixture-cell', ...call]),
    ...cardQueue('web', false).map(call => ['fixture-cell', ...call]),
    ...cardQueue('docs', true).map(call => ['other-cell', ...call]),
  ]));
  await f.replies({ ...multiReplies, 'other-cell/ops status': { exit: 1, stderr: 'daemon down' } });
  const partial = (await f.raw(`${prefix}/cards`)).body;
  assert.deepEqual(partial.cards.map((entry: any) => entry.wi), [wi, 'wi_web1']);
  assert.equal(partial.error, undefined);
  assert.deepEqual(partial.failures.map(({ profile, project }: any) => [profile, project]), [['other-cell', undefined]]);
  assert.match(partial.failures[0].reason, /pf 返回 DAEMON-500：daemon down/);
});

test('cards carry submitted rows with their marker, dedupe ids and read submitted projects for goals', async t => {
  let facts: LocalCardFacts = { ...emptyLocalCardFacts(), submitted: [
    { wi: 'wi_sub1', project: 'polyforge', slug: 'polyforge#290', waiting: false },
    { wi: 'wi_sub2', project: 'polyforge', slug: 'polyforge#291', waiting: true },
  ] };
  const f = await fixture(t, { facts: () => facts });
  const sub = (id: string, slug: string, extra: Record<string, unknown> = {}) => ({
    work_item_id: id, slug, project: 'polyforge', submitted_at: '2026-11-29T16:30:00Z', ...extra });
  await f.replies({
    'ops status': { json: { queue: {}, jobs: [], submitted: [
      sub('wi_sub1', 'polyforge#290'), sub('wi_sub2', 'polyforge#291', { waiting_for_slot: true }),
      sub('wi_sub1', 'polyforge#290'), sub('wi_bad', 'polyforge#292', { profile: 'other' }),
      sub('wi_foreign', 'web#1', { project: 'web' }),
    ] } },
    queue: { json: { items: [
      { ...row, id: 'wi_sub1', slug: 'polyforge#290', status: 'ready', goal: '接手中的目标' },
      { ...row, id: 'wi_sub2', slug: 'polyforge#291', status: 'ready', goal: '等空位目标' },
    ] } },
  });
  assert.deepEqual((await f.raw(`${prefix}/cards`)).body.cards, [
    { key: 'wi:fixture-cell:wi_sub1', wi: 'wi_sub1', profile: 'fixture-cell', workspace: f.a, project: 'polyforge', slug: 'polyforge#290',
      goal: '接手中的目标', status: 'queued', group: 'queue', waiting: 'taking', createdAt: rowCreated },
    { key: 'wi:fixture-cell:wi_sub2', wi: 'wi_sub2', profile: 'fixture-cell', workspace: f.a, project: 'polyforge', slug: 'polyforge#291',
      goal: '等空位目标', status: 'queued', group: 'queue', waiting: 'waiting', createdAt: rowCreated },
  ]);
  assert.deepEqual(unordered((await f.calls()).filter(argv => argv[0] === 'queue')), unordered(cardQueue('polyforge', true)));
  facts = { ...emptyLocalCardFacts(), runs: [
    { wi: 'wi_sub1', project: 'polyforge', slug: 'polyforge#290', status: 'active', awaiting: 'session', returnedToDraft: false,
      claimed: true, ownerPaused: false },
  ] };
  await f.replies({
    'ops status': { json: { queue: { running: 1, max_concurrent: 2 }, jobs: [
      { work_item_id: 'wi_sub1', slug: 'polyforge#290', status: 'running' },
    ], submitted: [sub('wi_sub1', 'polyforge#290')] } },
    queue: { json: { items: [] } },
    watch: { json: { known: true, work_item: 'wi_sub1', slug: 'polyforge#290', execution: { workflow_status: 'running', steps: {} } } },
  });
  assert.deepEqual((await f.raw(`${prefix}/cards`)).body.cards, [
    { key: 'wi:fixture-cell:wi_sub1', wi: 'wi_sub1', profile: 'fixture-cell', workspace: f.a, project: 'polyforge', slug: 'polyforge#290',
      status: 'running', group: 'running' },
  ]);
});

test('cards derive host statuses, list background tasks and skip finished and elsewhere runs; work rows agree with cards', async t => {
  const p = 'polyforge';
  const run = (id: string, over: Record<string, unknown>) => ({ wi: id, project: p, slug: `polyforge#${id.length}`, status: 'active' as const,
    awaiting: 'session' as const, returnedToDraft: false, claimed: true, ownerPaused: false, ...over });
  const facts: LocalCardFacts = {
    runs: [run('wi_draft', { status: 'needs_owner', awaiting: null, returnedToDraft: true }), run('wi_done', { status: 'done', awaiting: null, claimed: false }),
      run('wi_pause', { status: 'needs_owner', awaiting: 'owner', ownerPaused: true }),
      run('wi_answer', {}),
      run('wi_stuck', { status: 'needs_owner', awaiting: 'owner', stuck: true })],
    manual: [{ wi: 'wi_manual', project: p, slug: 'polyforge#50', state: 'held' }, { wi: 'wi_manual_p', project: p, slug: 'polyforge#51', state: 'paused' }],
    submitted: [{ wi: 'wi_sub', project: p, slug: 'polyforge#52', waiting: true },
      { wi: 'wi_failed', project: p, slug: 'polyforge#53', waiting: false, failed: 'clone failed' }],
    questions: ['wi_answer'], ...readQueues(p),
  };
  const f = await fixture(t, { facts });
  const item = (id: string, status: string, extra: Record<string, unknown> = {}) =>
    ({ ...row, id, slug: `polyforge#${id.slice(3).length}`, status, goal: `目标 ${id}`, created_at: rowCreated, ...extra });
  const items = [
    item('wi_draft', 'draft'), item('wi_done', 'done'), item('wi_pause', 'paused'),
    item('wi_answer', 'running'), item('wi_manual', 'running'), item('wi_manual_p', 'paused'),
    item('wi_sub', 'ready'), item('wi_needs', 'needs_owner', { bundle_name: 'quick-fix' }),
    item('wi_version', 'needs_owner', { bundle_name: 'quick-fix', attrs: { release: { milestone: 'v1' } } }),
    item('wi_parked', 'parked'), item('wi_stuck', 'running'), item('wi_failed', 'running'), item('wi_ready', 'ready'), item('wi_elsewhere', 'running'),
  ];
  await f.replies({
    queue: { json: { items, total: items.length, next_cursor: '' } },
    'ops status': { json: { queue: {}, jobs: [] } },
    'task list': { json: { tasks: [
      { id: 'task_2222222222222222', spec: { project: p, title: '后台任务' }, state: 'running', candidate: 'pi:m' },
      { id: 'task_3333333333333333', spec: { project: p, title: '已完成' }, state: 'completed' },
    ] } },
  });
  const { cards, failures } = (await f.raw(`${prefix}/cards`)).body;
  assert.deepEqual(failures, []);
  const byWi = new Map<string, any>(cards.filter((entry: any) => entry.wi).map((entry: any) => [entry.wi, entry]));
  assert.deepEqual(Object.fromEntries([...byWi].map(([wi, e]) => [wi, [e.status, e.group, e.reason ?? '']])), {
    wi_pause: ['paused', 'running', ''],
    wi_answer: ['awaiting_answer', 'waiting', ''],
    wi_sub: ['queued', 'queue', ''], wi_needs: ['awaiting_analysis', 'queue', ''],
    wi_parked: ['parked', 'waiting', ''], wi_stuck: ['stuck', 'waiting', ''], wi_failed: ['start_failed', 'queue', 'clone failed'],
    wi_ready: ['ready', 'queue', ''], wi_draft: ['draft', 'queue', ''], wi_version: ['awaiting_analysis', 'queue', ''],
  });
  assert.deepEqual([byWi.get('wi_sub').waiting, byWi.has('wi_version'), byWi.has('wi_done')], ['waiting', true, false]);
  assert.equal(byWi.size, cards.filter((entry: any) => entry.wi).length);
  assert.deepEqual(items.map(entry => entry.id).filter(id => !byWi.has(id)), ['wi_done', 'wi_manual', 'wi_manual_p', 'wi_elsewhere']);
  assert.deepEqual(cards.filter((entry: any) => entry.taskId), [{
    key: 'task:fixture-cell:task_2222222222222222', taskId: 'task_2222222222222222', profile: 'fixture-cell',
    workspace: f.a, project: p, goal: '后台任务', status: 'running', group: 'running', model: 'pi:m',
  }]);
  const listedRows = (await f.raw(`${prefix}/work-items?project=${p}`)).body.items;
  const listStatus = new Map(listedRows.map((entry: any) => [entry.id, entry.displayStatus]));
  for (const entry of byWi.values() as Iterable<any>) assert.equal(listStatus.get(entry.wi), entry.status, entry.wi);
  assert.equal(listStatus.get('wi_manual'), 'running');
  assert.equal(listStatus.get('wi_manual_p'), 'paused');
  assert.equal(listStatus.get('wi_version'), 'awaiting_analysis');
  assert.equal(listStatus.get('wi_draft'), 'draft');
  await f.replies({ 'file show': { json: item('wi_done', 'done') } });
  assert.equal((await f.raw(`${prefix}/work-items/wi_done?profile=fixture-cell`)).body.item.displayStatus, 'done');
});

test('a work item detail says why a submitted ticket has not started, and nothing of one nobody submitted', async t => {
  const submitted = { project: 'polyforge', slug: 'polyforge#286', waiting: false };
  let facts: LocalCardFacts = { ...emptyLocalCardFacts(), ...readQueues('polyforge') };
  const f = await fixture(t, { facts: () => facts });
  await f.replies({ 'file show': { json: { ...row, status: 'ready' } } });
  const read = async () => {
    const { item } = (await f.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`)).body;
    return [item.displayStatus, item.displayReason];
  };
  assert.deepEqual(await read(), ['ready', undefined]);
  facts = { ...facts, submitted: [{ wi, ...submitted, failed: '克隆仓库失败' }] };
  assert.deepEqual(await read(), ['start_failed', '克隆仓库失败']);
  facts = { ...facts, submitted: [{ wi, ...submitted, reason: '前置票还没完成：polyforge#280' }] };
  assert.deepEqual(await read(), ['queued', '前置票还没完成：polyforge#280']);
});

test('a ready ticket says what keeps it from starting, on its card, in the list and in its detail alike', async t => {
  const project = 'polyforge', none = '没有工作流，无法执行：需先在会话中审查一次';
  let facts: LocalCardFacts = emptyLocalCardFacts();
  const f = await fixture(t, { facts: () => facts });
  const item = (n: number, extra: Record<string, unknown> = {}) => ({ ...row, id: `wi_l${n}`, slug: `${project}#${n}`, status: 'ready', bundle_name: 'quick-fix', created_at: rowCreated, ...extra });
  const blocked = (status: string) => ({ waiting_for: [{ slug: `${project}#9`, status, via: 'child' }] });
  const items = [item(1, blocked('running')), item(2, { bundle_name: null }), item(3), item(4), item(5), item(6, { status: 'draft' }), item(7, blocked('failed'))];
  const run = { wi: 'wi_l4', project, status: 'needs_owner' as const, awaiting: 'owner' as const, returnedToDraft: false, claimed: false, ownerPaused: false };
  const line: LocalCardFacts = { ...emptyLocalCardFacts(), runs: [run], queues: [{ project,
    tickets: [{ wi: 'wi_l3' }, { wi: 'wi_l5', reason: '等 polyforge#8 做完：都改 core' }, { wi: 'wi_l6' }, { wi: 'wi_gone' }] }] };
  const shown = async () => {
    const { cards } = (await f.raw(`${prefix}/cards`)).body, list = (await f.raw(`${prefix}/work-items?project=${project}`)).body.items;
    for (const entry of cards) {
      const listed = list.find((other: any) => other.id === entry.wi);
      await f.replies({ ...replies, 'file show': { json: items.find(other => other.id === entry.wi) } });
      const { item: detail } = (await f.raw(`${prefix}/work-items/${entry.wi}?profile=fixture-cell`)).body;
      assert.deepEqual([listed.displayStatus, detail.displayStatus, detail.displayReason], [entry.status, entry.status, entry.reason], entry.wi);
    }
    return Object.fromEntries(cards.map((entry: any) => [entry.wi, [entry.status, entry.reason]]));
  };
  const replies = { queue: { json: { items } }, 'ops status': { json: { queue: {}, jobs: [] } } };
  await f.replies(replies);
  const same = { wi_l2: ['ready', none], wi_l6: ['draft', undefined] };
  facts = line;
  assert.deepEqual(await shown(), { ...same, wi_l1: ['ready', '等 polyforge#9 完成'], wi_l3: ['ready', undefined], wi_l4: ['ready', undefined],
    wi_l5: ['ready', '等 polyforge#8 做完：都改 core'], wi_l7: ['ready', '前置工单 polyforge#9 已失败'] });
  for (const [queues, reason] of [[undefined, '正在读就绪队列'], [[{ project }], '正在读就绪队列'], [[{ project, closed: '项目设置不合法' }], '项目设置不合法'],
    [[], '此主机上没有这个项目的工作空间，或它已停用；到「设置 › 工作空间」处理后才能执行']] as const) {
    facts = { ...emptyLocalCardFacts(), ...(queues && { queues: [...queues] }) };
    assert.deepEqual((await shown()).wi_l3, ['ready', reason]);
  }
});

test('a main session\'s ticket says who does it', async t => {
  const project = 'polyforge', words = '在会话里直接做，说一声就开始';
  const held = (n: number, state = 'held') => ({ wi: `wi_m${n}`, project, slug: `${project}#${n}`, state });
  const item = (n: number, extra: Record<string, unknown> = {}) => ({ ...row, id: `wi_m${n}`, slug: `${project}#${n}`, status: 'ready', bundle_name: 'session', created_at: rowCreated, ...extra });
  const items = [item(1), item(2, { bundle_name: 'develop' }), item(3, { status: 'needs_owner' }), item(4, { status: 'running' }),
    item(5, { status: 'paused' }), item(6, { status: 'running', bundle_name: 'develop' })];
  const f = await fixture(t, { facts: { ...emptyLocalCardFacts(), manual: [held(4), held(5, 'paused'), held(6)],
    queues: [{ project, tickets: [{ wi: 'wi_m1' }, { wi: 'wi_m2' }] }] } });
  const replies = { queue: { json: { items } }, 'ops status': { json: { queue: {}, jobs: [] } } };
  await f.replies(replies);
  const { cards } = (await f.raw(`${prefix}/cards`)).body, list = (await f.raw(`${prefix}/work-items?project=${project}`)).body.items;
  const shown: Record<string, unknown> = {};
  for (const card of cards) shown[card.wi] = [card.status, card.reason, card.step];
  assert.deepEqual(shown, { wi_m1: ['ready', words, undefined], wi_m2: ['ready', undefined, undefined],
    wi_m3: ['awaiting_analysis', words, undefined] });
  const listed: Record<string, unknown> = {};
  for (const entry of items) {
    await f.replies({ ...replies, 'file show': { json: entry } });
    const { item: detail } = (await f.raw(`${prefix}/work-items/${entry.id}?profile=fixture-cell`)).body;
    const row = list.find(({ id }: { id: string }) => id === entry.id);
    assert.deepEqual([detail.displayStatus, detail.currentStep], [row.displayStatus, row.currentStep], entry.id);
    listed[entry.id] = [row.displayStatus, detail.displayReason, row.currentStep];
  }
  assert.deepEqual(listed, { wi_m1: ['ready', words, undefined], wi_m2: ['ready', undefined, undefined],
    wi_m3: ['awaiting_analysis', words, undefined], wi_m4: ['running', undefined, 'session'], wi_m5: ['paused', undefined, undefined],
    wi_m6: ['running', undefined, 'session'] });
});

test('a finished ticket that waits on its owner reads 「等你核对」 on its card, in the list, in its detail and by that filter; an AIHub that does not send the field leaves it 「就绪」', async t => {
  const f = await fixture(t, { facts: { ...emptyLocalCardFacts(), ...readQueues('polyforge') } });
  const item = (n: number, extra: Record<string, unknown>) => ({ ...row, id: `wi_c${n}`, slug: `polyforge#${n}`, status: 'ready', bundle_name: null, ...extra });
  const show = async (items: Record<string, unknown>[]) => {
    const replies = { queue: { json: { items } }, 'ops status': { json: { queue: {}, jobs: [] } } };
    await f.replies(replies);
    const cards = (await f.raw(`${prefix}/cards`)).body.cards, list = (await f.raw(`${prefix}/work-items?project=polyforge`)).body.items;
    const shown: Record<string, unknown> = {};
    for (const card of cards) {
      await f.replies({ ...replies, 'file show': { json: items.find(({ id }) => id === card.wi) } });
      const { item: detail } = (await f.raw(`${prefix}/work-items/${card.wi}?profile=fixture-cell`)).body;
      const listed = list.find(({ id }: { id: string }) => id === card.wi);
      assert.deepEqual([listed.displayStatus, detail.displayStatus, detail.displayReason], [card.status, card.status, card.reason], card.wi);
      assert.deepEqual([card, listed, detail].filter(entry => 'waitsOnOwner' in entry || 'waiting_on' in entry), []);
      shown[card.wi] = [card.status, card.group, card.reason, card.noWorkflow];
    }
    await f.replies(replies);
    const filtered = async (status: string) => (await f.raw(`${prefix}/work-items?project=polyforge&status=${status}`)).body.items.map(({ id }: { id: string }) => id);
    return { shown, checks: await filtered('awaiting_check'), ready: await filtered('ready') };
  };
  const none = '没有工作流，无法执行：需先在会话中审查一次', check = ['awaiting_check', 'queue', '已经做完，等你核对；核对通过后关工单', undefined];
  assert.deepEqual(await show([item(1, { waiting_on: 'owner' }), item(2, { waiting_on: 'dependency:polyforge#1' }), item(3, { waiting_on: 'owner', bundle_name: 'develop' }),
    item(4, { waiting_on: 'owner', status: 'needs_owner' })]), {
    shown: { wi_c1: check, wi_c2: ['ready', 'queue', none, true], wi_c3: ['ready', 'queue', undefined, undefined], wi_c4: ['awaiting_analysis', 'queue', undefined, true] },
    checks: ['wi_c1'], ready: ['wi_c2', 'wi_c3'] });
  assert.deepEqual(await show([item(1, {})]), { shown: { wi_c1: ['ready', 'queue', none, true] }, checks: [], ready: ['wi_c1'] });
});

test('a ticket a session holds says so though an earlier run of it lies on this host', async t => {
  const project = 'polyforge';
  const f = await fixture(t, { facts: { ...emptyLocalCardFacts(), manual: [{ wi, project, slug: row.slug, state: 'held' }],
    runs: [{ wi, project, slug: row.slug, status: 'needs_owner', awaiting: 'owner', returnedToDraft: false, claimed: false, ownerPaused: false, step: 'review' }] } });
  await f.replies({ queue: { json: { items: [{ ...row, status: 'running' }] } }, 'file show': { json: { ...row, status: 'running' } },
    'ops status': { json: { queue: {}, jobs: [{ work_item_id: wi, slug: row.slug, status: 'running' }] } },
    watch: { json: { known: true, work_item: wi, slug: row.slug, events: [], execution: { workflow_status: 'needs_owner', current_step: 'review', steps: {} } } } });
  const cards = (await f.raw(`${prefix}/cards`)).body.cards, listed = (await f.raw(`${prefix}/work-items?project=${project}`)).body.items[0];
  const { item } = (await f.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`)).body;
  assert.deepEqual([cards, listed.currentStep, item.currentStep], [[], 'session', 'session']);
});

test('the queue cards of a project nothing runs in carry their facts in the host order, and a list with more than 200 is named', async t => {
  const f = await fixture(t, { pairs: multi });
  const body = '**做什么：** 关掉遥测\n**为什么：** 用户要求\n**做完后：** 不再上报\n\n## 分析\n\n### 4. 并发与依赖\n\n- 依赖：after #12\n\n## 方案审查\n\n结论：改后通过\n';
  const item = (n: number, status: string, day: number, extra: Record<string, unknown> = {}) => ({ ...row, id: `wi_q${n}`, slug: `web#${n}`, project: 'web',
    goal: `目标 ${n}`, status, bundle_name: null, priority: 'normal', source: 'human', created_at: `2026-11-0${day}T00:00:00Z`, ...extra });
  const web = (items: unknown[]) => f.replies({ queue: { json: { items: [] } }, 'ops status': { json: { queue: {}, jobs: [] } }, 'queue/web': { json: { items } } });
  await web([
      item(10, 'draft', 1), item(11, 'needs_owner', 1, { content: body, bundle_name: 'quick-fix', source: 'ai' }), item(12, 'needs_owner', 2),
      item(13, 'draft', 3, { priority: 'high', source: 'butler' }),
      item(14, 'ready', 4, { bundle_name: 'quick-fix', waiting_for: [{ slug: 'web#15', status: 'ready' }, { slug: 'web#9', status: 'running' }] }), item(15, 'ready', 5)]);
  const reply = (await f.raw(`${prefix}/cards`)).body;
  assert.deepEqual([reply.failures, reply.truncated], [[], undefined]);
  const card = (n: number, day: number, over: Record<string, unknown>) => ({ key: `wi:fixture-cell:wi_q${n}`, wi: `wi_q${n}`, profile: 'fixture-cell', workspace: f.a,
    project: 'web', slug: `web#${n}`, goal: `目标 ${n}`, group: 'queue', priority: 'normal', createdAt: `2026-11-0${day}T00:00:00Z`, ...over });
  assert.deepEqual(reply.cards, [
    card(15, 5, { status: 'ready', reason: '没有工作流，无法执行：需先在会话中审查一次', noWorkflow: true }), card(14, 4, { status: 'ready', reason: '等 web#15、web#9 完成', waitingFor: ['web#15', 'web#9'] }),
    card(12, 2, { status: 'awaiting_analysis', noWorkflow: true }),
    card(11, 1, { status: 'awaiting_analysis', brief: { what: '关掉遥测', why: '用户要求', after: '不再上报' }, verdict: 'revise', approval: true }),
    card(13, 3, { status: 'draft', priority: 'high', butlerMade: true }), card(10, 1, { status: 'draft' })]);
  await web([...Array.from({ length: 201 }, (_, n) => item(1000 + n, 'draft', n < 200 ? 2 : 1)), ...Array.from({ length: 200 }, (_, n) => item(2000 + n, 'ready', 3))]);
  const many = (await f.raw(`${prefix}/cards`)).body;
  assert.deepEqual(many.truncated, [{ profile: 'fixture-cell', project: 'web', status: 'draft' }]);
  assert.deepEqual([many.cards.length, many.cards.some((entry: any) => entry.wi === 'wi_q1200')], [400, false]);
});

test('a failed local facts read names the Cell in failures and still shows AIHub cards', async t => {
  const logged = t.mock.method(console, 'error', () => {});
  const f = await fixture(t, { facts: () => { throw new Error('facts boom'); } });
  const waiting = { ...row, id: 'wi_needs1', slug: 'polyforge#90', status: 'needs_owner', bundle_name: 'quick-fix', created_at: rowCreated };
  await f.replies({ queue: { json: { items: [waiting], total: 1, next_cursor: '' } }, 'ops status': { json: { queue: {}, jobs: [] } } });
  const body = (await f.raw(`${prefix}/cards`)).body;
  assert.equal(body.cards.length, 1);
  assert.equal(body.cards[0].status, 'awaiting_analysis');
  assert.deepEqual(body.failures.map(({ profile, reason }: any) => [profile, reason.includes('facts boom')]), [['fixture-cell', true]]);
  assert.ok(logged.mock.calls.some(call => String(call.arguments[0]).includes('facts boom')));
  const list = await f.raw(`${prefix}/work-items?project=polyforge`);
  assert.equal(list.status, 200);
  assert.equal(list.body.items[0].displayStatus, 'awaiting_analysis');
});

test('the queue names the current step of each item this Cell runs', async t => {
  const f = await fixture(t);
  await f.replies({ queue: { json: { items: [{ ...row, id: 'wi_queued', slug: 'polyforge#287', status: 'ready', created_at: '2026-11-29T16:05:00Z' },
    row] } } });
  assert.deepEqual((await f.raw(`${prefix}/work-items`)).body.items, [
    { ...projectedWork, id: 'wi_queued', slug: 'polyforge#287', status: 'ready', createdAt: '2026-11-29T16:05:00Z', displayStatus: 'ready' },
    { ...projectedWork, currentStep: 'build' },
  ]);
  assert.deepEqual(unordered(await f.calls()), unordered([...activeQueue('polyforge'), ['ops', 'status'],
    ['watch', wi, '--once']]));
  await f.replies({ 'ops status': { exit: 1, stderr: 'daemon down' } });
  assert.deepEqual((await f.raw(`${prefix}/work-items`)).body.items[0], projectedWork);
});

test('scope and command validation reject foreign and malformed input before running pf', async t => {
  const f = await fixture(t);
  for (const path of ['/work-items?project=elsewhere', '/tasks?profile=other', `/watch?wi=${wi}&profile=other`,
    `/work-items/${wi}?profile=other`, `/tasks/${taskId}?profile=other`]) {
    assert.equal((await f.raw(prefix + path)).status, 403, path);
  }
  for (const path of ['/work-items?project=polyforge&project=polyforge', '/work-items/%2D%2Dhelp?profile=fixture-cell',
    '/tasks/task_bad?profile=fixture-cell', '/cards?command=ops', '/watch?wi=--help&profile=fixture-cell', `/watch?wi=${wi}`,
    `/work-items/${wi}`, `/tasks/${taskId}`, '/cards?workspace=relative', '/work-items?profile=--help', '/work-items?project=a/b',
    `/work-items/${wi}?profile=fixture-cell&project=polyforge`]) {
    assert.equal((await f.raw(prefix + path)).status, 400, path);
  }
  assert.equal((await f.raw(`${prefix}/tasks`, post())).status, 405);
  assert.deepEqual(await f.calls(), []);
});

test('cards and watch expose only the scoped job and its steps', async t => {
  const facts: LocalCardFacts = { ...emptyLocalCardFacts(), runs: [
    { wi, project: 'polyforge', slug: row.slug, status: 'active', awaiting: 'session', returnedToDraft: false, claimed: true,
      ownerPaused: false, step: 'build' },
  ] };
  const f = await fixture(t, { facts });
  const job = { work_item_id: wi, slug: row.slug, status: 'running' };
  await f.replies({ 'ops status': { json: { queue: {}, jobs: [job, { ...job, profile: 'other' },
    { ...job, work_item_id: 'wi_foreign', slug: 'polyforge-other#286' }], env_names: ['SECRET'] } } });
  assert.deepEqual((await f.raw(`${prefix}/cards`)).body, { cards: [{
    key: `wi:fixture-cell:${wi}`, wi, profile: 'fixture-cell', workspace: f.a, project: 'polyforge', slug: row.slug, goal: row.goal,
    status: 'running', group: 'running', step: 'build',
  }], failures: [] });
  assert.deepEqual(unordered(await f.calls()), unordered([['ops', 'status'], ...cardQueue('polyforge', true),
    ['task', 'list'], ['watch', wi, '--once']]));
  const { status } = (await f.raw(prefix + watch)).body;
  assert.equal(status.wi, wi);
  assert.equal(status.profile, 'fixture-cell');
  assert.equal(status.workflowStatus, 'running');
  assert.equal(status.currentStep, 'build');
  assert.deepEqual(status.steps, [{ name: 'build', status: 'in_progress', startedAt: '2026-11-29T16:27:40Z' }]);
  assert.equal('pendingQuestion' in status, false);
  assert.deepEqual((await f.calls()).slice(10), [['file', 'show', wi], ['watch', wi, '--once']]);
  await f.replies({ watch: { json: { known: true, work_item: 'wi_foreign', slug: row.slug, execution: { workflow_status: 'running', steps: {} } } } });
  assert.equal((await f.raw(prefix + watch)).body.status, null);
});

test('single items refuse a project outside the scope before emitting bodies', async t => {
  const f = await fixture(t);
  await f.replies({ 'file show': { json: { ...row, project: 'other', slug: 'other#286', content: 'private work' } },
    'task show': { json: { ...task, spec: { project: 'other' }, report: 'private report' } } });
  for (const path of [`/work-items/${wi}?profile=fixture-cell`, `/tasks/${taskId}?profile=fixture-cell`, watch,
    `/override?wi=${wi}&profile=fixture-cell`]) {
    const res = await f.raw(prefix + path);
    assert.equal(res.status, 403, path);
    assert.doesNotMatch(JSON.stringify(res.body), /private/);
  }
  const written = await f.raw(`${prefix}/override`, skipMerge());
  assert.equal(written.status, 403);
  assert.equal(written.body.outcome, 'refused');
  assert.deepEqual(await f.calls(), [['file', 'show', wi], ['task', 'show', taskId], ['file', 'show', wi], ['file', 'show', wi],
    ['file', 'show', wi]]);
  await f.replies({ 'file show': onExit('CORE-404', 'work item not found') });
  assert.equal((await f.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`)).status, 404);
  assert.equal((await f.raw(`${prefix}/override`, skipMerge())).status, 404);
  await f.replies({ 'file show': { json: { ...row, content: `${'x'.repeat(262_143)}🛠` } } });
  const result = await f.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`);
  assert.equal(result.body.item.content, 'x'.repeat(262_143));
});

test('a detail carries its comments as the AIHub stores them, in time order, a reply naming the one it answers', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const thread = [
    { id: 'c_2', author: 'zhou', body: '同意，补一张截图。', reply_to: 'c_1', created_at: '2026-11-29T16:31:00Z' },
    { id: 'c_1', author: 'owner', body: '## 验收\n- 表格可读', created_at: '2026-11-29T16:30:00Z' },
    { author: 'x', body: 'no id', created_at: '2026-11-29T16:32:00Z' },
    { id: 'c_bad', author: 'x', body: 'nul\0', created_at: '2026-11-29T16:33:00Z' },
    { id: 'c_untimed', author: 'x', body: 'no time' },
  ];
  await f.replies({ 'file show': { json: { ...row, content: '正文', comments: thread } } });
  assert.deepEqual((await f.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`)).body, { item: { ...projectedWork, content: '正文', comments: [
    { id: 'c_1', author: 'owner', body: '## 验收\n- 表格可读', createdAt: '2026-11-29T16:30:00Z' },
    { id: 'c_2', author: 'zhou', body: '同意，补一张截图。', replyTo: 'c_1', createdAt: '2026-11-29T16:31:00Z' },
  ] } });
  for (const comments of [undefined, [], 'x', null]) {
    await f.replies({ 'file show': { json: { ...row, content: '正文', comments } } });
    assert.deepEqual((await f.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`)).body, { item: { ...projectedWork, content: '正文' } });
  }
  const many = Array.from({ length: 205 }, (_, i) => ({ id: `c_${i}`, author: 'a', body: i === 204 ? `${'x'.repeat(65_535)}🛠` : `第 ${i} 条`,
    created_at: new Date(Date.parse('2026-11-29T00:00:00Z') + i * 1000).toISOString() }));
  await f.replies({ 'file show': { json: { ...row, comments: many } } });
  const shown = (await f.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`)).body.item.comments;
  assert.equal(shown.length, 200);
  assert.equal(shown[0].id, 'c_5');
  assert.equal(shown.at(-1).body, 'x'.repeat(65_535));
});

test('a detail carries what people wrote apart from the automatic records; a list row does not', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const thread = [
    { id: 'cmt_1', author: 'usr_lin', author_name: '林', body: '这里要不要顺手改手机上的？', created_at: '2026-12-29T10:20:00Z' },
    { id: 'cmt_2', author: 'usr_wang', author_name: '王', ai_drafted: true, body: '要', reply_to: 'cmt_1', created_at: '2026-12-29T10:31:00Z' },
  ];
  const comments = [{ id: 'wic_1', author: 'usr_wang', body: '[ledgerSeq=3] build done', created_at: '2026-12-29T10:25:00Z' }];
  await f.replies({ 'file show': { json: { ...row, comments, thread } }, queue: { json: { items: [{ ...row, thread }], total: 1 } } });
  const { item } = (await f.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`)).body;
  assert.deepEqual(item.thread, [
    { id: 'cmt_1', author: '林', body: '这里要不要顺手改手机上的？', createdAt: '2026-12-29T10:20:00Z' },
    { id: 'cmt_2', author: '王', body: '要', createdAt: '2026-12-29T10:31:00Z', aiDrafted: true, replyTo: 'cmt_1' },
  ]);
  assert.deepEqual(item.comments.map((c: { id: string }) => c.id), ['wic_1']);
  assert.equal('thread' in (await f.raw(`${prefix}/work-items?status=running`)).body.items[0], false);
});

test("a page's comment on a ticket reaches the AIHub's thread as the owner's own words, and a failure says whether it was written",
  { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const path = `${prefix}/work-items/${wi}/comments`;
  const send = (body: Record<string, unknown> = {}, at = path) => f.raw(at, { method: 'POST', body: { profile: 'fixture-cell', body: '好的', ...body } });
  const stored = { id: 'cmt_9', author: 'usr_owner', author_name: '林', body: '好的', reply_to: 'cmt_1', created_at: '2026-12-29T10:40:00Z' };
  await f.replies({ 'file comment': { json: stored } });
  assert.deepEqual(await send({ replyTo: 'cmt_1' }), { status: 200, body: { ok: true,
    comment: { id: 'cmt_9', author: '林', body: '好的', createdAt: '2026-12-29T10:40:00Z', replyTo: 'cmt_1' } } });
  await send();
  assert.deepEqual((await f.calls()).filter(([, verb]) => verb === 'comment'),
    [['file', 'comment', wi, '好的', 'cmt_1', '{}'], ['file', 'comment', wi, '好的', '', '{}']]);

  const viewer = '你在这个项目里只能看，不能评论。';
  const deactivated = JSON.stringify({ code: 'CORE-403', detail: 'project polyforge is deactivated', extra: { reason: 'PROJECT_DEACTIVATED' } });
  for (const [reply, status, code, error, outcome] of [
    [onExit('AUTH-403', 'write access required'), 403, 'AUTH-403', viewer, 'refused'],
    [{ stderr: deactivated }, 403, 'CORE-403', '这个项目已停用，不能评论。', 'refused'],
    [onExit('CORE-404', 'reply_to comment cmt_1 is not on wi_fixture1'), 404, 'CORE-404', '这张工单或要回复的评论找不到了，没有发出去。', 'refused'],
    [onExit('CORE-422', 'comment refused: secret-shaped content'), 422, 'CORE-422', '评论里像有密码或密钥，没有发出去。删掉后再发。', 'refused'],
    [onExit('HTTP-404', '404 page not found'), 501, 'HTTP-404', 'AIHub 还没升级到能写评论的版本，没有发出去。', 'refused'],
    [onExit('CORE-500', 'database is locked'), 502, 'CORE-500', '没有收到回音，可能已经发出去了，先看看上面有没有。', 'unknown'],
  ] as const) {
    await f.replies({ 'file comment': reply });
    assert.deepEqual(await send(), { status, body: { error, code, ok: false, outcome } });
  }

  const sent = (await f.calls()).filter(([, verb]) => verb === 'comment').length;
  for (const [body, status] of [[{ body: ' \n' }, 400], [{ body: 3 }, 400], [{ replyTo: '' }, 400], [{ aiDrafted: true }, 400], [{ profile: 'other-cell' }, 403]] as const) {
    const refused = await send(body);
    assert.deepEqual([refused.status, refused.body.outcome], [status, 'refused'], JSON.stringify(body));
  }
  assert.equal((await send({}, `${path}?profile=fixture-cell`)).status, 400);
  await f.replies({ 'file show': { json: { ...row, project: 'elsewhere' } } });
  assert.deepEqual(await send(), { status: 403, body: { error: workOutOfScope, ok: false, outcome: 'refused' } });
  assert.equal((await f.calls()).filter(([, verb]) => verb === 'comment').length, sent);
});

test('a detail carries its Jira issue as the AIHub gives it; a ticket that is not synced has none', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const read = async (extra: Record<string, unknown>) => {
    await f.replies({ 'file show': { json: { ...row, ...extra } } });
    return (await f.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`)).body.item;
  };
  const jira = { key: 'PLAT-128', url: 'https://example.atlassian.net/browse/PLAT-128', error: '没有直接到「完成」类的流转' };
  assert.deepEqual((await read({ jira })).jira, jira);
  assert.equal('jira' in await read({}), false);
});

test('a parked detail says when, on which host and why the ticket last stopped, in the reads it already makes', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const event = (type: string, minute: number, payload: Record<string, unknown>) => ({ id: minute, created_at: `2026-12-05T14:${minute}:00Z`, type, payload });
  const claimed = event('session_claimed', 10, { session_fingerprint: 'a', machine_id: 'host-a' });
  const ended = event('session_ended', 11, { status: 'parked', note: 'parked:env: first' });
  const attached = event('session_attached', 19, { session_fingerprint: 'b', machine_id: 'host-b' });
  const last = event('session_ended', 20, { status: 'parked', note: 'parked:engine: second\nline two' });
  const history = [claimed, ended, event('session_claimed', 12, { machine_id: 'host-x' }), attached, last, event('comment_added', 21, {})];
  const shown = async (status: string, events: unknown[]) => {
    await f.replies({ 'file show': { json: { ...row, status, attrs: { events } } } });
    return (await f.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`)).body.item;
  };
  assert.deepEqual((await shown('parked', history)).stopped, { at: last.created_at, machine: 'host-b', note: 'parked:engine: second\nline two' });
  assert.deepEqual(await f.calls(), [['file', 'show', wi], ['file', 'note', 'list', wi]]);
  assert.ok(f.station.seen.some(line => line.includes(`/work-items/${wi}?include=events`)));
  const blocked = event('session_ended', 11, { status: 'blocked', note: 'workflow blocked: x; blocked reason: y' });
  assert.deepEqual((await shown('parked', [claimed, blocked])).stopped,
    { at: blocked.created_at, machine: 'host-a', note: 'workflow blocked: x; blocked reason: y' });
  const silent = event('session_ended', 11, { status: 'parked' });
  assert.deepEqual((await shown('parked', [claimed, silent])).stopped, { at: silent.created_at, machine: 'host-a' });
  assert.deepEqual((await shown('parked', [silent])).stopped, { at: silent.created_at });
  assert.equal('stopped' in await shown('running', [...history, claimed]), false);
});

test('a detail carries the run notes its steps recorded, after its scope is checked; none: no notes key; unreadable: why', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const detail = `${prefix}/work-items/${wi}?profile=fixture-cell`;
  const stored = (id: string, extra: Record<string, unknown> = {}) => ({ id, work_item_id: wi, slug: row.slug, kind: 'decision', title: '选了保守做法',
    body: '默认值更安全。', evidence: 'go test ./... 0', step: 'build', round: 2, spawn: 3, machine_id: 'mch_1', noted_at: '2026-11-29T16:10:00Z',
    created_at: '2026-11-29T16:10:01Z', state: 'handled', ...extra });
  await f.replies({ 'file note list': { json: { notes: [
    stored('win_a'),
    stored('win_b', { kind: 'question', title: '要不要改名', body: '', evidence: '', step: '', round: 0, state: 'follow_up', mark_reason: '要人定',
      noted_at: '2026-11-29T16:20:00Z' }),
    stored('win_c', { kind: 'risk', state: 'dropped', noted_at: '2026-11-29T16:05:00Z' }),
    stored('', {}), stored('win_d', { kind: 'gossip' }), stored('win_e', { title: 'bad\u0000' }), stored('win_f', { noted_at: '' }),
    stored('win_g', { state: 'pending' }),
  ], tickets: [{ id: wi, slug: row.slug, goal: row.goal, status: 'running', reporter: 'usr_owner' }] } } });
  const read = await f.raw(detail);
  assert.equal(read.status, 200);
  assert.equal(read.body.item.id, wi);
  assert.deepEqual(read.body.item.notes, [
    { id: 'win_c', kind: 'risk', state: 'dropped', title: '选了保守做法', body: '默认值更安全。', evidence: 'go test ./... 0', step: 'build', round: 2,
      notedAt: '2026-11-29T16:05:00Z' },
    { id: 'win_a', kind: 'decision', state: 'handled', title: '选了保守做法', body: '默认值更安全。', evidence: 'go test ./... 0', step: 'build', round: 2,
      notedAt: '2026-11-29T16:10:00Z' },
    { id: 'win_b', kind: 'question', state: 'follow_up', title: '要不要改名', notedAt: '2026-11-29T16:20:00Z', markReason: '要人定' },
  ]);
  assert.equal('notesError' in read.body.item, false);
  assert.deepEqual(await f.calls(), [['file', 'show', wi], ['file', 'note', 'list', wi]]);
  await f.replies({ 'file note list': { json: { notes: [], tickets: [] } } });
  const none = (await f.raw(detail)).body.item;
  assert.equal('notes' in none, false);
  assert.equal('notesError' in none, false);
  for (const [code, detailText] of [['HTTP-404', 'not found'], ['DAEMON-503', 'AIHub unreachable']]) {
    await f.replies({ 'file note list': { exit: 1, stderr: JSON.stringify({ code, detail: detailText }) } });
    const failed = await f.raw(detail);
    assert.equal(failed.status, 200, code);
    assert.equal(failed.body.item.id, wi);
    assert.equal('notes' in failed.body.item, false);
    assert.match(failed.body.item.notesError, /^无法读取此工单的运行记录/, code);
  }
  await f.replies({ 'file show': { json: { ...row, project: 'polyforge-other', slug: 'polyforge-other#1' } } });
  assert.equal((await f.raw(detail)).status, 403);
  assert.deepEqual((await f.calls()).at(-1), ['file', 'show', wi]);
});

test('a write runs in the named workspace of its Cell', async t => {
  const f = await fixture(t, { pairs: multi });
  const written = await f.raw(`${prefix}/override`, skipMerge({ workspace: f.b }));
  assert.equal(written.status, 200);
  assert.deepEqual(await f.fullCalls(), [{ profile: 'fixture-cell', argv: ['file', 'show', wi] },
    { profile: 'fixture-cell', argv: ['override', wi, '--step=merge', '--skip'] }]);
  const foreign = await f.raw(`${prefix}/override`, { method: 'POST',
    body: { wi, profile: 'other-cell', workspace: f.a, step: 'merge', action: 'skip' } });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.body.outcome, 'refused');
  assert.equal((await f.fullCalls()).length, 2);
});

test('an override in progress excludes a second one and auth is rechecked after the preflight', async t => {
  const f = await fixture(t);
  await f.replies({ 'file show': { delay: 650, json: row } });
  const first = f.raw(`${prefix}/override`, skipMerge());
  const deadline = Date.now() + 4000;
  while ((await f.calls()).length === 0 && Date.now() < deadline) await delay(15);
  assert.deepEqual(await f.calls(), [['file', 'show', wi]]);
  const second = await f.raw(`${prefix}/override`, skipMerge());
  assert.equal(second.status, 409);
  assert.equal(second.body.outcome, 'refused');
  f.logout();
  assert.deepEqual(await first, { status: 401,
    body: { error: '主机登录已失效，请重新登录。', accepted: false, ok: false, outcome: 'refused' } });
  assert.deepEqual(await f.calls(), [['file', 'show', wi]]);
});

test('a login that ends while pf runs the write leaves its outcome unknown', async t => {
  const f = await fixture(t);
  await f.replies({ 'override write': { delay: 650, json: baseline['override write'] } });
  const pending = f.raw(`${prefix}/override`, skipMerge());
  const deadline = Date.now() + 4000;
  while ((await f.calls()).length < 2 && Date.now() < deadline) await delay(15);
  assert.deepEqual(await f.calls(), [['file', 'show', wi], ['override', wi, '--step=merge', '--skip']]);
  f.logout();
  assert.deepEqual(await pending, { status: 401,
    body: { error: '主机登录已失效，请重新登录。', accepted: false, ok: false, outcome: 'unknown' } });
});

test('every write the station turns down answers ok false and outcome refused, an unregistered workspace included', async t => {
  const f = await fixture(t, { pairs: multi });
  const refusal = (status: number, error: string) => ({ status, body: { error, ok: false, outcome: 'refused' } });
  const override = (body: Record<string, unknown> = {}) => f.raw(`${prefix}/override`,
    { method: 'POST', body: { wi, profile: 'fixture-cell', step: 'merge', action: 'skip', ...body } });
  const create = (body: Record<string, unknown> = {}) => f.raw(`${prefix}/work-items`,
    { method: 'POST', body: { goal: 'g', content: 'c', profile: 'fixture-cell', project: 'polyforge', workspace: f.a, ...body } });
  for (const write of [override, create]) assert.deepEqual(await write({ workspace: '/elsewhere' }), refusal(404, unregistered));
  assert.deepEqual(await override({ profile: 'nobody' }), refusal(403, cellOutOfScope));
  assert.deepEqual(await create({ profile: 'other-cell', project: 'docs' }), refusal(403, pairOutOfScope));
  assert.deepEqual(await f.raw(`${prefix}/override?profile=fixture-cell`, skipMerge()), refusal(400, '查询参数无效。'));
  assert.deepEqual(await f.raw(`${prefix}/work-items`, { method: 'POST' }), refusal(415, 'Expected application/json.'));
  assert.deepEqual(await f.calls(), []);
  await f.replies({ 'file show': { json: { ...row, project: 'other', slug: 'other#286' } } });
  assert.deepEqual(await override(), refusal(403, workOutOfScope));
  await f.replies({ 'file show': onExit('CORE-404', 'work item not found') });
  assert.deepEqual(await override(), refusal(404, workMissing));
  assert.deepEqual(await f.calls(), Array(2).fill(['file', 'show', wi]));
  const unreadable = await fixture(t, { unreadable: true });
  for (const [path, body] of [['override', { wi, profile: 'fixture-cell', step: 'merge', action: 'skip' }],
    ['work-items', { goal: 'g', content: 'c', profile: 'fixture-cell', project: 'polyforge', workspace: unreadable.a }]] as const) {
    assert.deepEqual(await unreadable.raw(`${prefix}/${path}`, { method: 'POST', body }), refusal(503, scopeUnavailable), path);
  }
  assert.deepEqual(await unreadable.fullCalls(), []);
});

test('file creates run one at a time per Cell: another Cell creates meanwhile, the same Cell is refused', async t => {
  const f = await fixture(t, { pairs: multi });
  const createdRow = { ...row, id: 'wi_created1', slug: 'polyforge#287', status: 'ready', goal: '新建的工单' };
  const docsRow = { ...row, id: 'wi_created2', slug: 'docs#10', project: 'docs', status: 'ready', goal: '另一个 Cell 的工单' };
  await f.replies({ 'fixture-cell/file create': { delay: 1500, json: createdRow }, 'other-cell/file create': { delay: 300, json: docsRow } });
  const make = (profile: string, project: string, workspace: string) => f.raw(`${prefix}/work-items`,
    { method: 'POST', body: { goal: 'g', content: 'c', profile, project, workspace } });
  const first = make('fixture-cell', 'polyforge', f.a);
  const deadline = Date.now() + 4000;
  while ((await f.fullCalls()).length === 0 && Date.now() < deadline) await delay(15);
  const other = make('other-cell', 'docs', f.b);
  assert.deepEqual(await make('fixture-cell', 'web', f.a),
    { status: 409, body: { error: '已有工单正在创建，请稍候。', ok: false, outcome: 'refused' } });
  const [created, elsewhere] = await Promise.all([first, other]);
  assert.deepEqual([created.status, created.body.item.id, elsewhere.status, elsewhere.body.item.id],
    [200, 'wi_created1', 200, 'wi_created2']);
  const log = await f.lines();
  const pid = (profile: string) => {
    const call = log.find(line => line.prefix?.[1] === profile && line.argv[0] === 'file');
    assert.ok(call, `no pf file call for ${profile}`);
    return call.pid;
  };
  const otherStart = log.findIndex(line => line.pid === pid('other-cell') && line.argv);
  const firstEnd = log.findIndex(line => line.end === pid('fixture-cell'));
  assert.ok(otherStart >= 0 && firstEnd > otherStart, `other-cell started at ${otherStart}, fixture-cell ended at ${firstEnd}`);
  assert.deepEqual((await f.fullCalls()).filter(call => call.argv[0] === 'file').map(call => call.profile), ['fixture-cell', 'other-cell']);
  await f.replies();
  assert.equal((await make('fixture-cell', 'polyforge', f.a)).status, 200);
});

test('an empty or unreadable scope, a missing executable and malformed JSON degrade, while a valid empty queue stays empty', async t => {
  const empty = await fixture(t, { pairs: () => [] });
  for (const [name, key] of [['work-items', 'items'], ['tasks', 'tasks']]) {
    assert.deepEqual((await empty.raw(`${prefix}/${name}`)).body, { [key]: [], pairs: [], unavailable: noPairs, unconfigured: true });
  }
  assert.deepEqual((await empty.raw(`${prefix}/cards`)).body, { cards: null, unconfigured: true, failures: [] });
  assert.equal((await empty.raw(`${prefix}/override`, skipMerge())).status, 403);
  assert.deepEqual(await empty.fullCalls(), []);
  assert.equal((await empty.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`)).status, 403);
  const callsAfterProbe = (await empty.fullCalls()).length;
  assert.equal((await empty.raw(`${prefix}/work-items/${wi}?profile=fixture-cell&workspace=${encodeURIComponent(empty.a)}`)).status, 403);
  assert.equal((await empty.fullCalls()).length, callsAfterProbe);
  const unreadable = await fixture(t, { unreadable: true });
  assert.deepEqual((await unreadable.raw(`${prefix}/work-items`)).body, { items: [], pairs: [], unavailable: scopeUnavailable });
  assert.equal((await unreadable.raw(prefix + watch)).status, 503);
  assert.equal((await unreadable.raw(`${prefix}/override`, skipMerge())).status, 503);
  assert.deepEqual(await unreadable.fullCalls(), []);
  const missing = await fixture(t, { missing: true });
  const down = (await missing.raw(`${prefix}/cards`)).body;
  assert.deepEqual([down.cards, down.error], [null, '无法读取运行工单。']);
  assert.ok((await missing.raw(`${prefix}/tasks`)).body.unavailable);
  const f = await fixture(t);
  await f.replies({ queue: { json: { items: null, total: 0, next_cursor: '' } }, 'task list': { exit: 1, stderr: 'private failure' } });
  assert.deepEqual((await f.raw(`${prefix}/work-items`)).body, { items: [], pairs: f.pairs });
  const tasks = (await f.raw(`${prefix}/tasks`)).body;
  assert.equal(tasks.unavailable, '无法读取任务。');
  assert.equal(tasks.reason, 'fixture-cell：pf 返回 DAEMON-500：private failure。');
  await f.replies({ 'file show': { stdout: '{' } });
  assert.equal((await f.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`)).status, 503);
});

test('a work item from a soft-deleted project returns 410 PROJECT_DELETED even with zero bound workspaces, while active unbound projects return 403', async t => {
  const deletedReply = { stderr: JSON.stringify({ code: 'CORE-410', detail: 'project old has been deleted', extra: { reason: 'PROJECT_DELETED' } }) };
  const bound = await fixture(t);
  await bound.replies({ 'file show': deletedReply });
  const fromBound = await bound.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`);
  assert.deepEqual([fromBound.status, fromBound.body.error, fromBound.body.reason], [410, '项目已删除。', 'PROJECT_DELETED']);

  const empty = await fixture(t, { pairs: () => [] });
  await empty.replies({ 'file show': deletedReply });
  const fromEmpty = await empty.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`);
  assert.deepEqual([fromEmpty.status, fromEmpty.body.error, fromEmpty.body.reason], [410, '项目已删除。', 'PROJECT_DELETED']);

  const beforeScoped = (await empty.fullCalls()).length;
  const scoped = await empty.raw(`${prefix}/work-items/${wi}?profile=fixture-cell&workspace=${encodeURIComponent(empty.a)}`);
  assert.equal(scoped.status, 403);
  assert.equal((await empty.fullCalls()).length, beforeScoped);

  await empty.replies({ 'file show': { json: { ...row, project: 'secret', content: '机密正文' } } });
  const active = await empty.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`);
  assert.deepEqual([active.status, active.body.error], [403, cellOutOfScope]);
  assert.equal(JSON.stringify(active.body).includes('机密正文'), false);
});

const snapshots: Record<string, Record<string, unknown>> = JSON.parse(readFileSync(new URL('../fixtures/pf-watch-snapshots.json', import.meta.url), 'utf8'));
const snapshot = (prefix: string) => {
  const key = Object.keys(snapshots).find(name => name.startsWith(prefix));
  assert.ok(key, prefix);
  return snapshots[key];
};
const watchError = '无法读取工单运行状态。';

test('the watch says why a work item has no steps here, from pf\'s real answers, and shows the steps of one run here', async t => {
  const f = await fixture(t);
  const cases: [string, Record<string, unknown>, string][] = [
    ['queued, never claimed', { status: 'ready', bundle_name: 'develop' }, '还没有开始执行。'],
    ['queued registration ticket', { status: 'ready', bundle_name: null }, '登记工单只作记录，不会执行，没有执行步骤。'],
    ['wrapped registration ticket', { status: 'done', bundle_name: null }, '登记工单只作记录，不会执行，没有执行步骤。'],
    ['canceled, no capsule', { status: 'canceled', bundle_name: 'develop' }, '工单已取消，此主机没有它的执行记录。'],
    ['queued, never claimed', { status: 'ready', bundle_name: 'session' }, '这张工单在会话里直接做，没有执行步骤。'],
    ['wrapped, no capsule', { status: 'done', bundle_name: 'develop' }, '此主机没有此工单的执行记录：它在其他机器上执行，或此主机的记录已清理。'],
  ];
  for (const [name, item, note] of cases) {
    await f.replies({ 'file show': { json: { ...row, ...item, content: '正文' } }, watch: { json: snapshot(name) } });
    const reply = await f.raw(prefix + watch);
    assert.deepEqual([reply.status, reply.body], [200, { status: null, note }], name);
  }
  await f.replies({ 'file show': { json: { ...row, status: 'done', bundle_name: 'develop' } }, watch: { json: snapshot('wrapped, its capsule') } });
  const done = (await f.raw(prefix + watch)).body.status;
  assert.equal(done.workflowStatus, 'completed');
  assert.equal(done.currentStep, 'merge');
  assert.deepEqual(done.steps.map((step: { name: string }) => step.name), ['build', 'review', 'sync', 'verification', 'publish', 'merge']);
  assert.deepEqual(done.declared_steps.map((step: { id: string }) => step.id), ['build', 'review', 'sync', 'verification', 'publish', 'merge']);
  assert.deepEqual(done.events.map((event: { kind: string }) => event.kind), ['override_set', 'exec_init', 'job_started']);
  await f.replies({ 'file show': { json: { ...row, status: 'failed', bundle_name: 'release' } }, watch: { json: snapshot('failed at its gate') } });
  const failed = (await f.raw(prefix + watch)).body.status;
  assert.equal(failed.workflowStatus, 'failed_gate');
  assert.deepEqual(failed.steps.map((step: { name: string; status: string }) => [step.name, step.status]),
    [['release', 'in_progress'], ['deploy', 'pending'], ['verify', 'pending']]);
});

test('the watch names a run on another machine, a claim without steps yet and a holder that did not answer', async t => {
  const f = await fixture(t);
  const bare = { work_item: wi, slug: row.slug, events: [], last_seq: 0 };
  const cases: [string, Record<string, unknown>, string][] = [
    ['running elsewhere, no relay', { ...bare, known: false, hub_status: 'running' }, '此工单由其他机器执行，此主机看不到它的执行步骤。'],
    ['paused elsewhere', { ...bare, known: false, hub_status: 'paused' }, '此工单由其他机器执行，此主机看不到它的执行步骤。'],
    ['blocked elsewhere', { ...bare, known: false, hub_status: 'parked' }, '此工单由其他机器执行，此主机看不到它的执行步骤。'],
    ['in this daemon\'s submit queue', { ...bare, known: false, queued: true, hub_status: '' }, '工单已提交到此主机，等待开始执行。'],
    ['claimed, no execution.json yet', { ...bare, known: true, job: { status: 'running' } }, '工单已开始执行，还没有步骤记录。'],
    ['holder stale (lock-only relay)', { ...bare, known: false, lock_only: true, progress_error: 'CORE-504', hub_status: 'running' },
      '执行此工单的机器暂时没有回应（CORE-504），此主机看不到它的执行步骤，请稍后刷新。'],
  ];
  for (const [name, answer, note] of cases) {
    await f.replies({ watch: { json: answer } });
    assert.deepEqual((await f.raw(prefix + watch)).body, { status: null, note }, name);
  }
  await f.replies({ watch: { json: { ...bare, known: true, holder_machine: 'm-other', hub_status: 'running',
    execution: { workflow_status: 'running', current_step: 'review', steps: { build: { status: 'done' }, review: { status: 'in_progress' } } } } } });
  assert.deepEqual((await f.raw(prefix + watch)).body.status.steps.map((step: { name: string }) => step.name), ['build', 'review']);
  for (const [code, note] of [['CORE-410', '执行此工单的机器已从 AIHub 注销，看不到它的执行步骤（CORE-410）。'],
    ['CORE-501', '执行此工单的机器不支持跨机查看，此主机看不到它的执行步骤（CORE-501）。']]) {
    await f.replies({ watch: onExit(code, 'the holder machine m-other cannot answer') });
    assert.deepEqual((await f.raw(prefix + watch)).body, { status: null, note }, code);
  }
});

test('a watch pf could not answer shows pf\'s own cause and the call for 「复制详情」', async t => {
  const f = await fixture(t);
  await f.replies({ watch: onExit('CORE-504', 'holder m-other is stale (last heartbeat 3m ago)') });
  const stale = (await f.raw(prefix + watch)).body;
  assert.equal(stale.status, null);
  assert.equal(stale.error, watchError);
  assert.equal(stale.reason, 'fixture-cell：pf 返回 CORE-504：holder m-other is stale (last heartbeat 3m ago)。');
  assert.match(stale.detail, /步骤：读取执行步骤\n调用：进程内调用 watch（AIHub fixture-cell，目录 .+）\n/);
  assert.match(stale.detail, /错误码：CORE-504\n信息：holder m-other is stale/);
  await f.replies({ watch: { exit: 1, stderr: 'pf: dial unix /data/daemon.sock: connect: no such file or directory\n' } });
  assert.equal((await f.raw(prefix + watch)).body.reason,
    'fixture-cell：pf 返回 DAEMON-500：dial unix /data/daemon.sock: connect: no such file or directory。');
  await f.replies({ watch: { json: { known: true, work_item: 'wi_other', slug: row.slug, events: [] } } });
  const other = (await f.raw(prefix + watch)).body;
  assert.equal(other.error, watchError);
  assert.equal(other.reason, 'fixture-cell：pf 的输出缺少可读的执行快照（work_item、known 与 execution）。');
  await f.replies({ 'file show': onExit('DAEMON-503', 'aihub: context deadline exceeded') });
  const before = (await f.calls()).length;
  const unread = (await f.raw(prefix + watch)).body;
  assert.deepEqual([unread.status, unread.error, unread.reason], [null, watchError, 'fixture-cell：pf 返回 DAEMON-503：aihub: context deadline exceeded。']);
  assert.match(unread.detail, /步骤：读取工单\n调用：进程内调用 file show（AIHub fixture-cell，目录 .+）\n/);
  assert.deepEqual((await f.calls()).slice(before), [['file', 'show', wi]]);
  await f.replies({ 'file show': onExit('CORE-404', 'no such work item') });
  assert.equal((await f.raw(prefix + watch)).status, 404);
});

test('a summary row\'s child count rides the list row, so the page can type an epic', async t => {
  const f = await fixture(t);
  await f.replies({ queue: { json: { items: [{ ...row, status: 'ready', bundle_name: null, child_count: 6 },
    { ...row, id: 'wi_plain', slug: 'polyforge#287', status: 'ready', created_at: '2026-11-29T15:00:00Z', child_count: 0 }] } } });
  const { items } = (await f.raw(`${prefix}/work-items?project=polyforge`)).body;
  assert.deepEqual(items.map((item: Record<string, unknown>) => [item.id, item.bundle_name, item.childCount]),
    [[wi, undefined, 6], ['wi_plain', 'quick-fix', undefined]]);
});

test('cards and watch carry the in-flight model and context usage, never the transcript', async t => {
  const facts: LocalCardFacts = { ...emptyLocalCardFacts(), runs: [
    { wi, project: 'polyforge', slug: row.slug, status: 'active', awaiting: 'session', returnedToDraft: false, claimed: true,
      ownerPaused: false, step: 'review' },
  ] };
  const f = await fixture(t, { facts });
  const context = { tokens: 68_600, window: 272_000, percent: 25.2, model: 'gpt-6.1-sol', as_of: '2026-11-29T16:27:41Z', text: 'private' };
  await f.replies({
    'ops status': { json: { queue: {}, jobs: [{ work_item_id: wi, slug: row.slug, status: 'running', candidate: 'pi:gpt-6.1-sol:high',
      context: { tokens: 1, model: 'stale' } }] } },
    watch: { json: { known: true, work_item: wi, slug: row.slug, progress: { context, command: 'secret command' },
      execution: { workflow_status: 'running', current_step: 'review', steps: { review: { status: 'in_progress' } },
        declared_steps: [{ id: 'build', on_fail: null }, { id: 'review', on_fail: 'build' }, { id: 'merge', on_fail: null, skippable: true }] },
      events: [] } },
  });
  const projected = { usedTokens: 68_600, contextWindow: 272_000, stats: { model: 'gpt-6.1-sol' } };
  assert.deepEqual((await f.raw(`${prefix}/cards`)).body.cards[0], {
    key: `wi:fixture-cell:${wi}`, wi, profile: 'fixture-cell', workspace: f.a, project: 'polyforge', slug: row.slug, goal: row.goal,
    status: 'running', group: 'running', step: 'review', model: 'pi:gpt-6.1-sol:high', context: projected,
  });
  const { status } = (await f.raw(prefix + watch)).body;
  assert.deepEqual(status.context, projected);
  assert.deepEqual(status.declared_steps, [{ id: 'build', skippable: false }, { id: 'review', skippable: false }, { id: 'merge', skippable: true }]);
  assert.doesNotMatch(JSON.stringify(status), /secret command|private/);
});

test('dispatch settings read the pf override view and refuse a foreign or malformed work item', async t => {
  const f = await fixture(t);
  const view = await f.raw(`${prefix}/override?wi=${wi}&profile=fixture-cell`);
  assert.equal(view.status, 200);
  assert.deepEqual(view.body, { view: { wi, posture: 'running', steps: [
    { id: 'build', skippable: false, canOverrideModels: true, status: 'in_progress', models: ['claude:claude-opus-5-5:high'],
      effective: ['claude:claude-opus-5-5:high'], source: 'step override' },
    { id: 'merge', skippable: true, canOverrideModels: true, effective: [] },
  ] } });
  assert.deepEqual(await f.calls(), [['file', 'show', wi], ['override', wi]]);
  await f.replies({ override: onExit('DAEMON-404', `${wi} is not running on this daemon and holds no capsule of it here`) });
  const missing = await f.raw(`${prefix}/override?wi=${wi}&profile=fixture-cell`);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, `DAEMON-404: ${wi} is not running on this daemon and holds no capsule of it here`);
  await f.replies({ 'file show': onExit('CORE-404', 'work item not found') });
  assert.equal((await f.raw(`${prefix}/override?wi=${wi}&profile=fixture-cell`)).status, 404);
  for (const path of ['/override?profile=fixture-cell', '/override?wi=--help&profile=fixture-cell',
    `/override?wi=${wi}&step=build&profile=fixture-cell`, `/override?wi=${wi}`]) {
    assert.equal((await f.raw(prefix + path)).status, 400, path);
  }
  assert.equal((await f.raw(`${prefix}/override?wi=${wi}&profile=other`)).status, 403);
  assert.deepEqual((await f.calls()).slice(2), [['file', 'show', wi], ['override', wi], ['file', 'show', wi]]);
});

test('dispatch writes pass one validated pf override action and report pf refusals verbatim', async t => {
  const f = await fixture(t);
  const write = (body: Record<string, unknown>) => f.raw(`${prefix}/override`, { method: 'POST', body: { wi, profile: 'fixture-cell', ...body } });
  const skipped = await write({ step: 'merge', action: 'skip' });
  assert.equal(skipped.status, 200);
  assert.deepEqual(skipped.body, { ok: true, result: { changed: true, posture: 'running', published: true,
    step: { id: 'merge', skippable: true, canOverrideModels: true, skip: true } } });
  await write({ step: 'review', action: 'models', models: [{ harness: 'claude', model: 'claude-opus-5-5', effort: 'max' },
    { harness: 'pi', model: 'ollama/llama3:8b' }] });
  await write({ step: 'review', action: 'clear-models' });
  await write({ step: 'merge', action: 'unskip', workspace: f.a });
  assert.deepEqual(await f.calls(), [
    ['file', 'show', wi], ['override', wi, '--step=merge', '--skip'],
    ['file', 'show', wi], ['override', wi, '--step=review', '--models=claude:claude-opus-5-5:max,pi:ollama/llama3:8b'],
    ['file', 'show', wi], ['override', wi, '--step=review', '--clear-models'],
    ['file', 'show', wi], ['override', wi, '--step=merge', '--unskip'],
  ]);
  for (const body of [
    { step: '--help', action: 'skip' }, { step: 'merge', action: 'tier' }, { step: 'merge', action: 'skip', models: [] },
    { step: 'review', action: 'models', models: [] }, { step: 'review', action: 'models', models: [{ harness: 'opencode', model: 'x' }] },
    { step: 'review', action: 'models', models: [{ harness: 'claude', model: 'opus', effort: 'off' }] },
    { step: 'review', action: 'models', models: [{ harness: 'pi', model: 'm:high' }] },
    { step: 'review', action: 'models', models: [{ harness: 'pi', model: 'a,b' }] },
    { step: 'review', action: 'models', models: [{ harness: 'pi', model: 'a' }, { harness: 'pi', model: 'a' }] },
    { step: 'review', action: 'clear-models', by: 'someone' }, { step: 'merge', action: 'skip', profile: undefined },
  ]) assert.equal((await write(body)).status, 400, JSON.stringify(body));
  assert.equal((await write({ step: 'merge', action: 'skip', profile: 'other' })).status, 403);
  assert.equal((await f.calls()).length, 8);

  await f.replies({ 'override write': onExit('DAEMON-409', 'skip: step merge already started; skip a step before it starts') });
  const refusedWrite = await write({ step: 'merge', action: 'skip' });
  assert.equal(refusedWrite.status, 409);
  assert.equal(refusedWrite.body.outcome, 'refused');
  assert.equal(refusedWrite.body.error, 'DAEMON-409: skip: step merge already started; skip a step before it starts');
  await f.replies({ 'override write': { exit: 1, stderr: 'pf: daemon: read unix socket: i/o timeout\n' } });
  const unknown = await write({ step: 'merge', action: 'skip' });
  assert.equal(unknown.status, 502);
  assert.equal(unknown.body.outcome, 'unknown');
});

test('a dispatch write takes the candidate parts the page validates (the shared cases), in pf\'s spelling', async t => {
  const f = await fixture(t);
  const doc = JSON.parse(readFileSync(new URL('../../../../conformance/tables/candidate-vectors.json', import.meta.url), 'utf8')) as {
    parts: { value: { harness: string; model: string; effort?: string }; valid: boolean }[];
  };
  const calls: string[][] = [];
  for (const { value, valid } of doc.parts) {
    const answer = await f.raw(`${prefix}/override`, { method: 'POST', body: { wi, profile: 'fixture-cell', step: 'review', action: 'models', models: [value] } });
    assert.equal(answer.status, valid ? 200 : 400, JSON.stringify(value));
    if (valid) calls.push(['file', 'show', wi], ['override', wi, '--step=review', `--models=${value.harness}:${value.model}${value.effort ? `:${value.effort}` : ''}`]);
  }
  assert.ok(calls.length > 0);
  assert.deepEqual(await f.calls(), calls);
});

test('creating a work item names its workspace Pair, passes the title as one flag and the goal text on stdin, and never submits', async t => {
  const f = await fixture(t, { pairs: multi });
  const created = { id: 'wi_created1', slug: 'polyforge#287', project: 'polyforge', profile: 'fixture-cell', status: 'ready',
    goal: '新建的工单', bundle_name: 'quick-fix', updatedAt: '2026-11-29T16:27:41Z', createdAt: '2026-11-29T16:00:00Z' };
  const pair = { workspace: f.b, profile: 'fixture-cell', project: 'polyforge' };
  const make = (body: Record<string, unknown>) => f.raw(`${prefix}/work-items`, { method: 'POST', body });
  const body = '@/etc/passwd\n## Acceptance\n- AC1 构建通过';
  const first = await make({ goal: '-- 检查发布说明', content: body, bundle: 'develop', ...pair });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { ok: true, item: created });
  await make({ goal: '登记一个设计问题', content: '记录待定的设计问题。', ...pair, workspace: f.a });
  assert.deepEqual(await f.fullCalls(), [
    { profile: 'fixture-cell', argv: ['file', 'create', '--project=polyforge', '--goal=-- 检查发布说明', '--bundle=develop', '--content=-'] },
    { profile: 'fixture-cell', argv: ['file', 'create', '--project=polyforge', '--goal=登记一个设计问题', '--content=-'] },
  ]);
  assert.deepEqual(await f.stdins(), [body, '记录待定的设计问题。']);

  for (const invalid of [{}, { goal: ' ', content: 'c' }, { goal: '两\n行', content: 'c' }, { goal: '长'.repeat(501), content: 'c' },
    { goal: 'g' }, { goal: 'g', content: ' \n' }, { goal: 'g', content: 'c', bundle: '--help' }, { goal: 'g', content: 'c', submit: true },
    { goal: 'g', content: 'x\0' }, { goal: 'g', content: 'c', argv: ['ops'] }]) {
    assert.equal((await make({ ...pair, ...invalid })).status, 400, JSON.stringify(invalid));
  }
  for (const missing of ['workspace', 'profile', 'project']) {
    assert.equal((await make({ goal: 'g', content: 'c', ...pair, [missing]: undefined })).status, 400, missing);
  }
  assert.equal((await make({ goal: 'g', content: 'c', ...pair, workspace: 'relative' })).status, 400);
  for (const foreign of [{ profile: 'other-cell', project: 'docs', workspace: f.a }, { project: 'web' }, { project: 'other' }]) {
    const refused = await make({ goal: 'g', content: 'c', ...pair, ...foreign });
    assert.equal(refused.status, 403, JSON.stringify(foreign));
    assert.equal(refused.body.outcome, 'refused');
  }
  assert.deepEqual(await make({ goal: 'g', content: 'c', ...pair, workspace: '/elsewhere' }),
    { status: 404, body: { error: unregistered, ok: false, outcome: 'refused' } });
  assert.equal((await f.fullCalls()).length, 2);

  await f.replies({ 'file create': onExit('CORE-400', 'bundle "nope" is not a lane of project polyforge') });
  const refusedCreate = await make({ goal: 'g', content: '交付说明', bundle: 'nope', ...pair });
  assert.equal(refusedCreate.status, 400);
  assert.equal(refusedCreate.body.error, 'CORE-400: bundle "nope" is not a lane of project polyforge');
  await f.replies({ 'file create': { exit: 2, stderr: '{"code":"CORE-500","detail":"internal"}\n' } });
  const unknown = await make({ goal: 'g', content: 'c', ...pair });
  assert.equal(unknown.status, 502);
  assert.equal(unknown.body.outcome, 'unknown');
  assert.ok((await f.fullCalls()).every(({ argv: [verb] }) => verb !== 'submit'));
});

test('a create on a lane that needs no preparation moves its draft to ready', async t => {
  const f = await fixture(t);
  const laneDir = join(dirname(f.a), 'custom-workflows', 'no-prep');
  await mkdir(join(laneDir, 'steps'), { recursive: true });
  await writeFile(join(laneDir, 'LANE.md'), '---\nformat: 1\nlane: no-prep\nsummary: no prep\nacceptance: none\nsteps:\n  - {id: run, run: session, brief: steps/run.md}\n---\n');
  await writeFile(join(laneDir, 'steps', 'run.md'), 'run\n');
  f.station.cell('fixture-cell', { userId: 'usr_owner', workspaces: { [f.a]: ['polyforge'] } });
  const pair = { workspace: f.a, profile: 'fixture-cell', project: 'polyforge' };
  const created = { ...row, id: 'wi_created1', slug: 'polyforge#287', status: 'draft', goal: '整理发布记录', bundle_name: 'no-prep', updated_at: at };
  await f.replies({ 'file create': { json: created } });
  f.station.hub('POST', '/api/v1/work-items/{wi}/transition', { json: { ...created, status: 'ready' } });
  const res = await f.raw(`${prefix}/work-items`, { method: 'POST', body: { goal: '整理发布记录', content: '整理发布记录。', bundle: 'no-prep', ...pair } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.item, { ...rowFields, id: 'wi_created1', slug: 'polyforge#287', status: 'draft', goal: '整理发布记录',
    bundle_name: 'no-prep', createdAt: rowCreated, updatedAt: at, profile: 'fixture-cell' });
  assert.deepEqual(await f.calls(), [['file', 'create', '--project=polyforge', '--goal=整理发布记录', '--bundle=no-prep', '--content=-']]);
  const transition = f.station.seen.find(line => line.includes('POST /aihub/api/v1/work-items/wi_created1/transition'));
  assert.ok(transition, f.station.seen.join('\n'));
  assert.deepEqual(JSON.parse(transition.slice(transition.indexOf(' {') + 1)), { from: 'draft', to: 'ready', note: 'the lane needs no preparation' });
});

test('a create without a workflow stays a draft; asking for a suggested one is refused before anything is filed', async t => {
  const f = await fixture(t);
  const pair = { workspace: f.a, profile: 'fixture-cell', project: 'polyforge' };
  await f.replies({ 'file create': { json: { ...row, id: 'wi_created1', slug: 'polyforge#287', status: 'draft', bundle_name: null } } });
  const body = { goal: '修一个按钮', content: '按钮点了没反应。', ...pair };
  assert.equal((await f.raw(`${prefix}/work-items`, { method: 'POST', body: { ...body, suggest: true } })).status, 400);
  assert.deepEqual(await f.fullCalls(), []);
  assert.equal((await f.raw(`${prefix}/work-items`, { method: 'POST', body })).body.item.status, 'draft');
  assert.deepEqual(await f.calls(), [['file', 'create', '--project=polyforge', '--goal=修一个按钮', '--content=-']]);
  assert.ok(!f.station.seen.some(line => line.includes('/transition')), 'the draft is not moved');
});

test('a Cell\'s ops status read in flight is shared by the cards build; a failure is never shared', async t => {
  const facts: LocalCardFacts = { ...emptyLocalCardFacts(), runs: [
    { wi, project: 'polyforge', slug: row.slug, status: 'active', awaiting: 'session', returnedToDraft: false, claimed: true,
      ownerPaused: false, step: 'build' },
  ] };
  const f = await fixture(t, { jobsShareMs: 5000, facts });
  await f.replies({ 'ops status': { exit: 1, stderr: 'daemon down' } });
  assert.equal((await f.raw(`${prefix}/cards`)).body.cards, null);
  assert.equal((await f.calls()).filter(([verb]) => verb === 'ops').length, 1);
  await f.replies({ 'ops status': { json: { queue: {}, jobs: [] } } });
  assert.equal((await f.raw(`${prefix}/cards`)).body.cards.length, 1);
  assert.equal((await f.calls()).filter(([verb]) => verb === 'ops').length, 2);
});

test('a Cell\'s ops status read in flight longer than its window is not shared', async t => {
  const facts: LocalCardFacts = { ...emptyLocalCardFacts(), runs: [
    { wi, project: 'polyforge', slug: row.slug, status: 'active', awaiting: 'session', returnedToDraft: false, claimed: true,
      ownerPaused: false, step: 'build' },
  ] };
  const f = await fixture(t, { jobsShareMs: 100, facts });
  await f.replies({ 'ops status': { delay: 400, json: { queue: {}, jobs: [] } } });
  const [one, two] = await Promise.all([f.raw(`${prefix}/cards`), delay(200).then(() => f.raw(`${prefix}/cards`))]);
  assert.equal(one.body.cards.length, 1);
  assert.equal(two.body.cards.length, 1);
  assert.equal((await f.calls()).filter(([verb]) => verb === 'ops').length, 2);
});

test('a multi-line pf refusal reaches the owner as one line', async t => {
  const f = await fixture(t);
  await f.replies({ 'override write': { exit: 1, stderr: `${JSON.stringify({ code: 'DAEMON-409', detail: 'skip refused:\nstep merge already started' })}\n` } });
  const refusedWrite = await f.raw(`${prefix}/override`, { method: 'POST', body: { wi, profile: 'fixture-cell', step: 'merge', action: 'skip' } });
  assert.equal(refusedWrite.status, 409);
  assert.equal(refusedWrite.body.error, 'DAEMON-409: skip refused: step merge already started');
});

const transcript = (query = '') => `${prefix}/transcript?profile=fixture-cell&wi=${wi}${query}`;
const page = {
  work_item: wi, slug: row.slug,
  dispatches: [{ spawn: 1, step: 'build', round: 1, harness: 'pi', started_at: '2026-11-29T16:27:40Z' },
    { spawn: 2, step: 'review', round: 1, harness: 'claude', resume: true, running: true }],
  selection: { step: 'review', round: 1, spawns: [2] },
  entries: [
    { seq: 1, spawn: 2, at: '2026-11-29T16:27:41Z', role: 'user', kind: 'text', text: '# This dispatch …', truncated: true, full_chars: 9120 },
    { seq: 2, spawn: 2, role: 'assistant', kind: 'tool_call', tool: 'bash', tool_call_id: 'call_1', input: '{"command":"go test"}' },
    { seq: 3, spawn: 2, role: 'tool', kind: 'tool_result', tool: 'bash', tool_call_id: 'call_1', text: '--- FAIL \u001b[31m', is_error: true },
  ],
  total: 3, after: 0, next_after: 3, more: false,
};

test('the transcript reads pf watch --transcript through the item\'s Cell once its project is in scope', async t => {
  const f = await fixture(t);
  await f.replies({ transcript: { json: { ...page, environment: { HOME: '/secret' },
    entries: [...page.entries.map(entry => ({ ...entry, cwd: '/secret' })), { seq: 4, role: 'assistant' }] } } });
  const res = await f.raw(transcript());
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { transcript: page });
  await f.raw(transcript('&step=build&round=2&after=200&limit=50'));
  await f.raw(transcript('&spawn=3&after=0'));
  await f.raw(transcript(`&step=build&workspace=${encodeURIComponent(f.a)}`));
  assert.deepEqual(await f.calls(), [
    ['file', 'show', wi], ['watch', wi, '--transcript', '--limit', '200'],
    ['file', 'show', wi], ['watch', wi, '--transcript', '--step', 'build', '--round', '2', '--after', '200', '--limit', '50'],
    ['file', 'show', wi], ['watch', wi, '--transcript', '--spawn', '3', '--limit', '200'],
    ['file', 'show', wi], ['watch', wi, '--transcript', '--step', 'build', '--limit', '200'],
  ]);
});

test('a conflicting or out-of-range transcript selection is refused without calling pf', async t => {
  const f = await fixture(t);
  for (const query of ['&spawn=1&step=build', '&spawn=1&round=1', '&round=1', '&step=build&round=0', '&spawn=0', '&limit=0',
    '&limit=1001', '&after=-1', '&after=4611686018427387905', '&step=build&round=2147483649', '&spawn=01', '&step=--x', '&after=1.5',
    '&max-chars=10', '&spawn=1&spawn=2']) {
    const res = await f.raw(transcript(query));
    assert.equal(res.status, 400, query);
    assert.equal(res.body.outcome, 'refused');
  }
  assert.equal((await f.raw(`${prefix}/transcript?wi=${wi}`)).status, 400);
  assert.equal((await f.raw(`${prefix}/transcript?profile=fixture-cell`)).status, 400);
  assert.equal((await f.raw(`${prefix}/transcript?profile=other&wi=${wi}`)).status, 403);
  await f.raw(transcript('&step=build&round=2147483648&after=4611686018427387904&limit=1000'));
  assert.deepEqual(await f.calls(), [['file', 'show', wi],
    ['watch', wi, '--transcript', '--step', 'build', '--round', '2147483648', '--after', '4611686018427387904', '--limit', '1000']]);
});

test('the transcript degrades for a work item without a local capsule and refuses an unreadable or foreign one', async t => {
  const f = await fixture(t);
  await f.replies({ transcript: onExit('CORE-404', 'no capsule of wi_fixture1 on this machine') });
  assert.deepEqual((await f.raw(transcript())).body, { transcript: null, unavailable: '此主机无此工单的步骤记录' });
  await f.replies({ transcript: { stdout: '{"work_item":"wi_other"}' } });
  assert.equal((await f.raw(transcript())).status, 503);
  await f.replies({ 'file show': { json: { ...row, project: 'other', slug: 'other#286' } } });
  assert.equal((await f.raw(transcript())).status, 403);
  await f.replies({ 'file show': onExit('CORE-404', 'work item not found') });
  assert.equal((await f.raw(transcript())).status, 404);
  assert.deepEqual((await f.calls()).filter(([verb]) => verb === 'watch').length, 2);
});

test('a list pf cannot read carries why: pf\'s code and words, its time limit or its unreadable output, masked, also in the host log', async t => {
  const logged = t.mock.method(console, 'error', () => {});
  const logs = () => logged.mock.calls.map(call => String(call.arguments[0]));
  const f = await fixture(t);
  await f.replies({ queue: { exit: 1, stderr: `pf: queue: using token=${secret}\n${JSON.stringify({ code: 'AUTH-403',
    detail: `project polyforge not readable (Authorization: Bearer ${secret.replaceAll('-', '')})` })}\n` } });
  const declined = (await f.raw(`${prefix}/work-items`)).body;
  assert.equal(declined.unavailable, '无法读取工单。');
  assert.equal(declined.reason, 'fixture-cell·polyforge：pf 返回 AUTH-403：project polyforge not readable (Authorization: Bearer ***)。');
  const blocks = declined.detail.split('\n\n');
  assert.equal(blocks.length, 7);
  assert.deepEqual(blocks[0].split('\n'), ['fixture-cell·polyforge', '步骤：读取工单队列',
    `调用：进程内调用 queue（AIHub fixture-cell，目录 ${f.a}）`, '时限：65 秒',
    '原因：pf 返回 AUTH-403：project polyforge not readable (Authorization: Bearer ***)', '错误码：AUTH-403',
    '信息：project polyforge not readable (Authorization: Bearer ***)']);
  assert.doesNotMatch(JSON.stringify(declined), /synthetic|secretnever/);
  assert.equal(logs().length, 1);
  assert.ok(logs()[0].startsWith(`[work-items] 无法读取工单。${declined.reason}\n${declined.detail}`));
  assert.doesNotMatch(logs()[0], /synthetic|secretnever/);

  const slow = await fixture(t, { listTimeoutMs: 300 });
  await slow.replies({ queue: { delay: 3000, json: { items: [] } }, 'task list': { delay: 3000, json: { tasks: [] } } });
  const timedOut = (await slow.raw(`${prefix}/work-items`)).body;
  assert.equal(timedOut.reason, 'fixture-cell·polyforge：pf 未在 0.3 秒内返回。');
  assert.match(timedOut.detail, /\n时限：0\.3 秒\n原因：pf 未在 0\.3 秒内返回\n信息：pf 未在时限内返回。$/);
  const tasks = (await slow.raw(`${prefix}/tasks`)).body;
  assert.deepEqual([tasks.unavailable, tasks.reason], ['无法读取任务。', 'fixture-cell：pf 未在 0.3 秒内返回。']);
  assert.match(tasks.detail, /^fixture-cell\n步骤：读取任务列表\n调用：进程内调用 task list（AIHub fixture-cell，目录 .+）\n/);

  await f.replies({ queue: { stdout: '{"items": [' }, 'task list': { json: { error: 'x' } }, 'ops status': { json: { jobs: [] } } });
  const broken = (await f.raw(`${prefix}/work-items`)).body;
  assert.equal(broken.reason, 'fixture-cell·polyforge：Unexpected end of JSON input。');
  assert.match(broken.detail, /\n信息：Unexpected end of JSON input(?:\n|$)/);
  const shapeless = (await f.raw(`${prefix}/tasks`)).body;
  assert.equal(shapeless.reason, 'fixture-cell：pf 的输出缺少任务列表（tasks）。');
  assert.match(shapeless.detail, /\n内容：顶层字段 error$/);
  const jobs = (await f.raw(`${prefix}/cards`)).body;
  assert.deepEqual([jobs.cards, jobs.error, jobs.failures], [null, '无法读取运行工单。',
    [{ profile: 'fixture-cell', reason: 'pf 的输出缺少运行队列（queue 与 jobs）；pf 的输出缺少任务列表（tasks）' }]]);

  const missing = await fixture(t, { missing: true });
  assert.equal((await missing.raw(`${prefix}/work-items`)).body.reason, 'fixture-cell·polyforge：pf 返回 DAEMON-410：the station engine is not running。');
  assert.equal(logs().length, 7);
  assert.ok(logs().every(line => line.startsWith('[work-items] 无法读取')));
});

test('each view reads its statuses\' summary lists: active the unfinished ones, one status, or all; any other view is refused', async t => {
  const f = await fixture(t);
  const at = (minute: number) => `2026-11-29T15:${String(minute).padStart(2, '0')}:00Z`;
  const done = (seq: number, status: string) => ({ ...row, id: `wi_done${seq}`, slug: `polyforge#${seq}`, status, created_at: at(seq - 200) });
  const queued = { ...row, id: 'wi_queued', slug: 'polyforge#287', status: 'ready', created_at: '2026-11-29T16:30:00Z' };
  await f.replies({ queue: { json: { items: [queued, row, done(202, 'canceled'), done(201, 'failed'), done(200, 'done')] } },
    'ops status': { json: { queue: {}, jobs: [] } } });
  const slugs = (body: { items: { slug: string }[] }) => body.items.map(item => item.slug);
  const active = (await f.raw(`${prefix}/work-items`)).body;
  assert.deepEqual([slugs(active), active.nextCursor], [['polyforge#287', 'polyforge#286'], undefined]);
  assert.deepEqual(unordered((await f.calls()).filter(([verb]) => verb === 'queue')), unordered(activeQueue('polyforge')));
  for (const [view, expected, statuses] of [['done', ['polyforge#200'], ['done']],
    ['failed', ['polyforge#201'], ['failed']], ['canceled', ['polyforge#202'], ['canceled']],
    ['ready', ['polyforge#287'], ['ready']], ['running', ['polyforge#286'], ['running', 'wrapping']],
    ['all', ['polyforge#287', 'polyforge#286', 'polyforge#202', 'polyforge#201', 'polyforge#200'], []]] as const) {
    const before = (await f.calls()).length;
    const body = (await f.raw(`${prefix}/work-items?status=${view}&project=polyforge`)).body;
    assert.deepEqual([slugs(body), body.nextCursor], [expected, undefined], view);
    const queues = view === 'all' ? [['queue', '--project', 'polyforge', '--summary', '--limit', '50']]
      : statuses.map(status => ['queue', '--project', 'polyforge', '--summary', '--status', status, '--limit', '50']);
    assert.deepEqual((await f.calls()).slice(before).filter(([verb]) => verb === 'queue'), queues, view);
  }
  const count = (await f.calls()).length;
  for (const path of ['/work-items?status=wrapped', '/work-items?status=', '/work-items?status=all&status=all', '/work-items?status=needs_owner',
    '/work-items?status=running,running', '/work-items?status=running,', '/work-items?status=active,wrapped', '/work-items?status=all,queued',
    '/tasks?status=all', '/cards?status=active', `/work-items/${wi}?profile=fixture-cell&status=all`,
    '/tasks?cursor=abc', `/work-items/${wi}?profile=fixture-cell&cursor=abc`]) {
    const res = await f.raw(prefix + path);
    assert.equal(res.status, 400, path);
    assert.equal(res.body.outcome, 'refused', path);
  }
  assert.equal((await f.calls()).length, count);
});

test('a view of several AIHub statuses (the client\'s status filter) merges their lists newest first across pages; finished ones read no jobs', async t => {
  const f = await fixture(t);
  const rows = series(90, { statuses: ['ready', 'running', 'done', 'failed', 'paused'] });
  await f.replies({ queue: { json: { items: rows } }, 'ops status': { json: { queue: {}, jobs: [] } } });
  const read = await pages(f, '/work-items?status=running,done');
  const expected = rows.filter(item => item.status === 'running' || item.status === 'done');
  assert.deepEqual(read.flatMap(page => page.items.map(item => item.slug)), expected.map(item => item.slug));
  assert.deepEqual(read.map(page => page.items.length), [36]);
  const first = (await f.calls()).filter(([verb]) => verb === 'queue').slice(0, 3);
  assert.deepEqual(unordered(first), unordered(['running', 'wrapping', 'done'].map(status =>
    ['queue', '--project', 'polyforge', '--summary', '--status', status, '--limit', '50'])));
  assert.ok((await f.calls()).some(([verb]) => verb === 'ops'));
  const many = series(130, { statuses: ['failed', 'canceled', 'ready'] });
  await f.replies({ queue: { json: { items: many } }, 'ops status': { json: { queue: {}, jobs: [] } } });
  const before = (await f.calls()).length;
  const ended = await pages(f, '/work-items?status=failed,canceled');
  assert.deepEqual(ended.map(page => page.items.length), [50, 37]);
  assert.deepEqual(ended.flatMap(page => page.items.map(item => item.slug)),
    many.filter(item => item.status !== 'ready').map(item => item.slug));
  assert.ok((await f.calls()).slice(before).every(([verb]) => verb === 'queue'));
  const { nextCursor } = (await f.raw(`${prefix}/work-items?status=failed,canceled`)).body;
  assert.equal((await f.raw(`${prefix}/work-items?status=canceled,failed&cursor=${nextCursor}`)).status, 400);
  assert.equal((await f.raw(`${prefix}/work-items?status=failed&cursor=${nextCursor}`)).status, 400);
});

function series(count: number, { project = 'polyforge', statuses = ['ready'], from = 0, start = Date.parse('2026-11-01T00:00:00Z') } = {}) {
  return Array.from({ length: count }, (_, index) => {
    const seq = from + count - index;
    return { ...row, id: `wi_${project.replace(/\W/g, '')}${seq}`, slug: `${project}#${seq}`, project, status: statuses[index % statuses.length],
      created_at: new Date(start + seq * 60_000).toISOString().replace('.000Z', 'Z') };
  });
}

async function pages(f: Awaited<ReturnType<typeof fixture>>, path: string, max = 20) {
  const read: { items: { id: string; slug: string; createdAt: string }[]; nextCursor?: string; unavailable?: string; reason?: string }[] = [];
  let cursor: string | undefined;
  do {
    const join = path.includes('?') ? '&' : '?';
    const res = await f.raw(`${prefix}${path}${cursor ? `${join}cursor=${cursor}` : ''}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    read.push(res.body);
    cursor = res.body.nextCursor;
  } while (cursor && read.length < max);
  return read;
}

test('a list pages by 50 through pf\'s cursor: each row once, the latest by creation first, no cursor after the last page', async t => {
  const f = await fixture(t);
  const rows = series(120);
  await f.replies({ queue: { json: { items: rows } }, 'ops status': { json: { queue: {}, jobs: [] } } });
  const read = await pages(f, '/work-items?status=all');
  assert.deepEqual(read.map(page => page.items.length), [50, 50, 20]);
  assert.equal(read.at(-1)!.nextCursor, undefined);
  assert.deepEqual(read.flatMap(page => page.items.map(item => item.slug)), rows.map(item => item.slug));
  const queues = (await f.calls()).filter(([verb]) => verb === 'queue');
  assert.equal(queues.length, 3);
  assert.deepEqual(queues[0], ['queue', '--project', 'polyforge', '--summary', '--limit', '50']);
  for (const call of queues.slice(1)) assert.deepEqual(call.slice(0, 7), ['queue', '--project', 'polyforge', '--summary', '--limit', '50', '--after']);
  assert.ok(queues.every(call => call.includes('--summary')));
});

test('the active view merges its four status lists and two Cells into one order, each row once across pages', async t => {
  const f = await fixture(t, { pairs: multi });
  const mine = series(70, { statuses: ['ready', 'running', 'ready', 'paused', 'parked', 'done'], start: Date.parse('2026-11-01T00:00:00Z') });
  const docs = series(45, { project: 'docs', statuses: ['running', 'ready'], start: Date.parse('2026-11-01T00:00:30Z') });
  await f.replies({ queue: { json: { items: mine } }, 'queue/web': { json: { items: [] } }, 'other-cell/queue/docs': { json: { items: docs } },
    'ops status': { json: { queue: {}, jobs: [] } } });
  const read = await pages(f, '/work-items');
  const shown = read.flatMap(page => page.items);
  const expected = [...mine.filter(item => item.status !== 'done'), ...docs]
    .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
  assert.deepEqual(shown.map(item => item.slug), expected.map(item => item.slug));
  assert.ok(read.slice(0, -1).every(page => page.items.length === 50), JSON.stringify(read.map(page => page.items.length)));
  assert.equal(read.at(-1)!.nextCursor, undefined);
});

test('rows created or changed while paging: the rows of the first page\'s moment show once, a new one waits for the next first page', async t => {
  const f = await fixture(t);
  const rows = series(80, { statuses: ['ready', 'running', 'done'] });
  await f.replies({ queue: { json: { items: rows } }, 'ops status': { json: { queue: {}, jobs: [] } } });
  const first = (await f.raw(`${prefix}/work-items?status=all`)).body;
  assert.equal(first.items.length, 50);
  const fresh = series(1, { from: 500 })[0];
  const changed = rows.map(item => item.slug === rows[60].slug ? { ...item, status: 'done' } : item);
  await f.replies({ queue: { json: { items: [fresh, ...changed] } }, 'ops status': { json: { queue: {}, jobs: [] } } });
  const second = (await f.raw(`${prefix}/work-items?status=all&cursor=${first.nextCursor}`)).body;
  assert.equal(second.nextCursor, undefined);
  assert.deepEqual([...first.items, ...second.items].map((item: { slug: string }) => item.slug), rows.map(item => item.slug));
  assert.equal(second.items.find((item: { slug: string }) => item.slug === rows[60].slug).status, 'done');
  assert.equal((await f.raw(`${prefix}/work-items?status=all`)).body.items[0].slug, fresh.slug);
});

test('a cursor is the station\'s own for the same view and scope: anything else is refused before pf runs', async t => {
  const f = await fixture(t, { pairs: multi });
  await f.replies({ queue: { json: { items: series(60) } }, 'ops status': { json: { queue: {}, jobs: [] } } });
  const { nextCursor } = (await f.raw(`${prefix}/work-items?status=all&project=polyforge`)).body;
  assert.ok(nextCursor);
  const count = (await f.fullCalls()).length;
  const forged = (doc: unknown) => deflateRawSync(JSON.stringify(doc)).toString('base64url');
  assert.equal((await f.raw(`${prefix}/work-items?status=all&cursor=${Buffer.from(JSON.stringify({ v: 1, view: 'all',
    lists: [['fixture-cell', 'polyforge', '', '']] })).toString('base64url')}`)).status, 400);
  for (const cursor of ['not+base64', forged({ v: 1, view: 'all', lists: [['fixture-cell', 'polyforge', '', '--help']] }),
    forged({ v: 2, view: 'all', lists: [['fixture-cell', 'polyforge', '', '']] }), forged({ v: 1, view: 'all', lists: [] }),
    forged({ v: 1, view: 'all', lists: [['fixture-cell', 'polyforge', 'ready', '']] }),
    forged({ v: 1, view: 'all', lists: [['fixture-cell', 'polyforge', '', '', 'yesterday', wi]] })]) {
    assert.equal((await f.raw(`${prefix}/work-items?status=all&cursor=${encodeURIComponent(cursor)}`)).status, 400, cursor);
  }
  for (const path of [`/work-items?status=done&cursor=${nextCursor}`, `/work-items?status=all&project=web&cursor=${nextCursor}`,
    `/work-items?status=all&cursor=${nextCursor}&cursor=${nextCursor}`]) {
    const res = await f.raw(prefix + path);
    assert.equal(res.status, 400, path);
    assert.equal(res.body.error ?? '', path.includes('&cursor=') && path.split('cursor=').length > 2 ? '查询参数无效。' : '翻页位置无效，请刷新列表。', path);
  }
  assert.equal((await f.fullCalls()).length, count);
  assert.equal((await f.raw(`${prefix}/work-items?status=all&project=polyforge&cursor=${nextCursor}`)).body.items.length, 10);
});

test('rows filed while paging may push the last row shown past its re-read page: every row of the list still shows once', async t => {
  const f = await fixture(t);
  const running = series(10, { statuses: ['running'], start: Date.parse('2026-11-01T00:00:00Z') });
  const queued = series(48, { statuses: ['ready'], from: 100, start: Date.parse('2026-11-01T00:00:00Z') });
  await f.replies({ queue: { json: { items: [...queued, ...running] } }, 'ops status': { json: { queue: {}, jobs: [] } } });
  const first = (await f.raw(`${prefix}/work-items`)).body;
  assert.deepEqual(first.items.map((item: { slug: string }) => item.slug), [...queued, ...running.slice(0, 2)].map(item => item.slug));
  const filed = series(49, { statuses: ['running'], from: 500, start: Date.parse('2026-11-01T00:00:00Z') });
  await f.replies({ queue: { json: { items: [...filed, ...queued, ...running] } }, 'ops status': { json: { queue: {}, jobs: [] } } });
  const second = (await f.raw(`${prefix}/work-items?cursor=${first.nextCursor}`)).body;
  assert.deepEqual(second.items.map((item: { slug: string }) => item.slug), running.slice(2).map(item => item.slug));
  assert.equal(second.nextCursor, undefined);
});

test('a refused summary read, or a page without its cursor, fails with its reason and never reads the whole list', async t => {
  const logged = t.mock.method(console, 'error', () => {});
  const f = await fixture(t);
  await f.replies({ queue: onExit('CORE-500', 'database is locked') });
  const refused = (await f.raw(`${prefix}/work-items?status=all`)).body;
  assert.equal(refused.reason, 'fixture-cell·polyforge：pf 返回 CORE-500：database is locked。');
  await f.replies({ queue: { pageless: true, json: { items: [row] } } });
  const pageless = (await f.raw(`${prefix}/work-items?status=all`)).body;
  assert.equal(pageless.reason, 'fixture-cell·polyforge：pf 的输出缺少翻页游标（next_cursor）。');
  await f.replies({ queue: { json: { items: series(60) } }, 'ops status': { json: { queue: {}, jobs: [] } } });
  const { nextCursor } = (await f.raw(`${prefix}/work-items?status=all`)).body;
  await f.replies({ queue: { pageless: true, json: { items: series(60) } }, 'ops status': { json: { queue: {}, jobs: [] } } });
  const second = (await f.raw(`${prefix}/work-items?status=all&cursor=${nextCursor}`)).body;
  assert.deepEqual([second.items, second.nextCursor, second.unavailable], [[], undefined, '无法读取工单。']);
  assert.equal(second.reason, 'fixture-cell·polyforge：pf 的输出缺少翻页游标（next_cursor）。');
  assert.ok((await f.calls()).filter(([verb]) => verb === 'queue').every(call => call.includes('--summary')));
  assert.equal(logged.mock.callCount(), 3);
});

test('a later page that fails for one pair lists the others and drops it; one that fails for all is no page', async t => {
  const logged = t.mock.method(console, 'error', () => {});
  const f = await fixture(t, { pairs: multi });
  const docs = series(60, { project: 'docs', statuses: ['running'], start: Date.parse('2026-11-01T00:00:30Z') });
  await f.replies({ queue: { json: { items: series(60, { statuses: ['running'] }) } }, 'queue/web': { json: { items: [] } },
    'other-cell/queue/docs': { json: { items: docs } }, 'ops status': { json: { queue: {}, jobs: [] } } });
  const first = (await f.raw(`${prefix}/work-items?status=running`)).body;
  assert.equal(first.items.length, 50);
  await f.replies({ queue: { json: { items: series(60, { statuses: ['running'] }) } }, 'queue/web': { json: { items: [] } },
    'other-cell/queue/docs': { exit: 1, stderr: 'docs down' }, 'ops status': { json: { queue: {}, jobs: [] } } });
  const partial = (await f.raw(`${prefix}/work-items?status=running&cursor=${first.nextCursor}`)).body;
  assert.equal(partial.unavailable, '无法读取 other-cell·docs 的工单。');
  assert.equal(partial.reason, 'other-cell·docs：pf 返回 DAEMON-500：docs down。');
  assert.ok(partial.items.every((item: { project: string }) => item.project === 'polyforge'));
  const rest = partial.nextCursor ? await pages(f, `/work-items?status=running&cursor=${partial.nextCursor}`) : [];
  const polyforge = [...first.items, ...partial.items, ...rest.flatMap(page => page.items)]
    .filter((item: { project: string }) => item.project === 'polyforge').map((item: { slug: string }) => item.slug);
  assert.deepEqual(polyforge, series(60).map(item => item.slug));
  assert.ok(rest.every(page => page.unavailable === undefined));
  await f.replies({ queue: { exit: 1, stderr: 'down' }, 'ops status': { json: { queue: {}, jobs: [] } } });
  const failed = (await f.raw(`${prefix}/work-items?status=running&cursor=${first.nextCursor}`)).body;
  assert.deepEqual([failed.items, failed.nextCursor, failed.unavailable], [[], undefined, '无法读取工单。']);
  assert.ok(logged.mock.callCount() >= 2);
});

test('a single work item is read by its wi_ ID or by its slug, within the scope', async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.raw(`${prefix}/work-items/${encodeURIComponent('polyforge#286')}?profile=fixture-cell`)).body,
    { item: { ...projectedWork, content: '# 工单正文' } });
  assert.deepEqual(await f.calls(), [['file', 'show', 'polyforge#286'], ['file', 'note', 'list', wi]]);
  for (const path of ['/work-items/polyforge%23?profile=fixture-cell', '/work-items/%23286?profile=fixture-cell', '/work-items/a%2Fb%23286?profile=fixture-cell',
    '/work-items/%E0%A4%A?profile=fixture-cell', '/work-items/--help%231?profile=fixture-cell']) {
    assert.equal((await f.raw(prefix + path)).status, 400, path);
  }
  await f.replies({ 'file show': onExit('CORE-404', 'work item not found') });
  assert.equal((await f.raw(`${prefix}/work-items/${encodeURIComponent('polyforge#9')}?profile=fixture-cell`)).status, 404);
  await f.replies({ 'file show': { json: { ...row, project: 'other', slug: 'other#286' } } });
  assert.equal((await f.raw(`${prefix}/work-items/${encodeURIComponent('other#286')}?profile=fixture-cell`)).status, 403);
  assert.equal((await f.calls()).length, 4);
});

test('a list request that ends while its pf reads wait for a slot runs none of them later', async t => {
  const f = await fixture(t);
  const busy = Array.from({ length: pfConcurrency }, () => f.station.pf.local('hold', { cwd: f.a }, () => delay(1500)));
  const client = new AbortController();
  const list = f.raw(`${prefix}/work-items?project=polyforge`, { signal: client.signal });
  await delay(200);
  client.abort();
  await assert.rejects(list, { name: 'AbortError' });
  await Promise.all(busy);
  await delay(300);
  assert.deepEqual(await f.calls(), []);
  assert.equal((await f.raw(`${prefix}/work-items?project=polyforge`)).status, 200);
});

const reviewedBody = '**做什么：** 甲\n**为什么：** 乙\n**做完后：** 丙\n\n## 验收\n\n- AC1 x\n\n## 分析\n\n### 1. 改动范围\n\n组件：0 个\n';
const waiting = { ...row, status: 'needs_owner', updated_at: at, content: reviewedBody };
const written = (f: Awaited<ReturnType<typeof fixture>>) => f.station.seen.filter(line => /\|(?:PATCH|POST) /.test(line));

test('submit confirms and submits in one call: the ticket ready, an approval on the move, then claimed or queued with its reason', async t => {
  const f = await fixture(t);
  const submit = (extra = {}) => f.raw(`${prefix}/prep`, { method: 'POST', body: { wi, profile: 'fixture-cell', action: 'submit', ...extra } });
  await f.replies({ 'file show': { json: { ...waiting, source: 'ai' } }, door: { json: { ...waiting, status: 'ready' } },
    claim: { json: { accepted: true, state: 'queued', queued_reason: 'starting on this host' } } });
  const refused = await submit();
  assert.deepEqual([refused.status, refused.body.outcome, refused.body.stage], [409, 'refused', 'before_ready'], JSON.stringify(refused.body));
  assert.equal(refused.body.error, '这张工单是 AI 建的，要维护者同意；刷新后点「确认并执行」');
  assert.deepEqual(written(f), []);
  const taken = await submit({ approve: true });
  assert.deepEqual([taken.status, taken.body], [200, { ok: true, action: 'submit', state: 'queued', queuedReason: 'starting on this host' }]);
  const [move, claim] = written(f);
  assert.equal(written(f).length, 2, written(f).join('\n'));
  assert.match(move!, /PATCH .*"transition":\{"from":"needs_owner","to":"ready","note":"pf submit","approve":true\}/);
  assert.match(claim!, /POST \/jobs\/wi_[^/]+\/claim/);
  await f.replies({ 'file show': { json: { ...waiting, status: 'ready' } }, claim: { json: { accepted: true, state: 'claimed' } } });
  assert.deepEqual((await submit()).body, { ok: true, action: 'submit', state: 'claimed' }, 'the same click on a ready ticket only claims');
});

test('a submit of a ticket this host already claimed opens its run again: no check, no move and no second claim', async t => {
  let held = true;
  const asked: string[][] = [];
  const f = await fixture(t, { retryClaimed: (profile, id) => {
    asked.push([profile, id]);
    return held ? { accepted: true, state: 'queued', queued_reason: 'starting on this host' } : undefined;
  } });
  const send = (action: string) => f.raw(`${prefix}/prep`, { method: 'POST', body: { wi, profile: 'fixture-cell', action } });
  await f.replies({ 'file show': { json: { ...waiting, status: 'running' } }, claim: { json: { accepted: true, state: 'claimed' } } });
  assert.deepEqual((await send('submit')).body, { ok: true, action: 'submit', state: 'queued', queuedReason: 'starting on this host' });
  assert.deepEqual([asked, written(f)], [[['fixture-cell', wi]], []]);
  assert.equal((await send('close')).status, 409);
  assert.equal(asked.length, 1, 'only a submit opens a run');
  held = false;
  await f.replies({ 'file show': { json: { ...waiting, status: 'ready' } }, claim: { json: { accepted: true, state: 'claimed' } } });
  assert.deepEqual((await send('submit')).body, { ok: true, action: 'submit', state: 'claimed' });
  assert.equal(written(f).length, 1);
});

test('a refused submit says whether the ticket was ready by then; an answer that never came is unknown', async t => {
  const f = await fixture(t);
  const submit = async () => (await f.raw(`${prefix}/prep`, { method: 'POST', body: { wi, profile: 'fixture-cell', action: 'submit' } })).body;
  const door = { json: { ...waiting, status: 'ready' } };
  const cases: [name: string, replies: Record<string, unknown>, stage: string | undefined, error: RegExp][] = [
    ['no acceptance', { 'file show': { json: { ...waiting, content: '## 分析\n\nx\n' } } }, 'before_ready', /^工单里没有验收，先在会话里补上$/],
    ['not reviewed', { 'file show': { json: { ...waiting, status: 'draft' } } }, 'before_ready', /^这张工单的方案还没审过，先在会话里审查一次再执行$/],
    ['no permission', { 'file show': { json: waiting }, door: onExit('AUTH-403', 'requires its reporter') }, 'before_ready', /^只有工单的报告人、项目维护者或管理员能确认这张工单，请他们来点$/],
    ['edited meanwhile', { 'file show': { json: waiting }, door: onExit('CORE-409', 'changed since it was read', 'CONTENT_STALE') }, 'before_ready', /^这张工单刚被别人改过，刷新后看一眼再试$/],
    ['a canceled predecessor', { 'file show': { json: waiting }, door: { json: waiting }, dependencies: { json: { blocked_by: [{ slug: 'polyforge#9', status: 'canceled', kind: 'blocks' }] } } },
      'before_ready', /^前置工单 polyforge#9 已取消，不会再完成；去掉这条依赖或改方案$/],
    ['a failed predecessor', { 'file show': { json: waiting }, door: { json: waiting }, dependencies: { json: { blocked_by: [{ slug: 'polyforge#9', status: 'failed', kind: 'blocks' }] } } },
      'before_ready', /^前置工单 polyforge#9 已失败，不会再完成；去掉这条依赖或改方案$/],
    ['parked elsewhere meanwhile', { 'file show': { json: { ...waiting, status: 'parked' } }, claim: onExit('DAEMON-409', 'is parked, not ready') }, 'before_ready', /^这张工单停着等人，先答复它$/],
    ['no such work item', { 'file show': onExit('CORE-404', 'work item not found') }, 'before_ready', /未找到此工单/],
    ['another workspace\'s project', { 'file show': { json: { ...waiting, project: 'other', slug: 'other#286' } } }, 'before_ready', /不属于此工作空间/],
    ['the AIHub is unreachable', { 'file show': onExit('CORE-503', 'unavailable') }, 'before_ready', /无法读取工单/],
    ['a move whose outcome is unknown', { 'file show': { json: waiting }, door: onExit('CORE-503', 'unavailable') }, undefined, /unavailable/],
    ['an unfinished predecessor', { 'file show': { json: { ...waiting, waiting_for: [{ slug: 'polyforge#7', status: 'running' }] } }, door, claim: onExit('CORE-409', 'work item has unfinished blockers', 'DEPENDENCY_BLOCKED') }, 'after_ready', /^前置工单 polyforge#7 还没完成，等它做完再执行$/],
    ['the engine is down', { 'file show': { json: waiting }, door, claim: onExit('DAEMON-503', 'engine is starting') }, 'after_ready', /engine is starting/],
  ];
  for (const [name, replies, stage, error] of cases) {
    await f.replies(replies as Parameters<typeof f.replies>[0]);
    const body = await submit();
    assert.deepEqual([body.ok, body.outcome, body.stage], [false, stage ? 'refused' : 'unknown', stage], `${name}: ${JSON.stringify(body)}`);
    assert.match(body.error, error, name);
  }
});

test('prep refuses confirm as an invalid action and writes nothing', async t => {
  const f = await fixture(t);
  await f.replies({ 'file show': { json: waiting } });
  const reply = await f.raw(`${prefix}/prep`, { method: 'POST', body: { wi, profile: 'fixture-cell', action: 'confirm' } });
  assert.equal(reply.status, 400);
  assert.equal(reply.body.outcome, 'refused');
  assert.equal(written(f).length, 0);
});

test('「核对通过，关票」 closes a ticket that waits for the check with its note; any other is refused in Chinese and stays as it is', async t => {
  const told: string[][] = [];
  const f = await fixture(t, { closed: (...ticket) => { told.push(ticket); } });
  const checked = { ...row, status: 'ready', bundle_name: null, waiting_on: 'owner' };
  const close = (extra = {}) => f.raw(`${prefix}/prep`, { method: 'POST', body: { wi, profile: 'fixture-cell', action: 'close', ...extra } });
  await f.replies({ 'file show': { json: checked }, wrap: { json: { ...checked, status: 'done', waiting_on: null } } });
  const done = await close();
  assert.deepEqual([done.status, done.body], [200, { ok: true, action: 'close' }]);
  assert.equal(written(f).length, 1, written(f).join('\n'));
  assert.match(written(f)[0]!, /POST .*\/work-items\/wi_fixture1\/wrap \{"note":"用户核对通过"\}$/);
  assert.deepEqual(told.splice(0), [['fixture-cell', 'polyforge', wi]], 'the pages that show it are told');

  const changed = '这张工单已经变了，不再等你核对，没有关；刷新后再看';
  const cases: [string, Record<string, unknown>, unknown, number, string][] = [
    ['with a workflow', { ...checked, bundle_name: 'develop' }, undefined, 409, '这张工单带着工作流，由工作流收尾，不能在这里关'],
    ['worked by the main session', { ...checked, bundle_name: 'session' }, undefined, 409, '这张工单在会话里直接做，由会话收尾，不能在这里关'],
    ['the mark cleared', { ...checked, waiting_on: null }, undefined, 409, changed],
    ['back to a draft', { ...checked, status: 'draft' }, undefined, 409, changed],
    ['canceled meanwhile', { ...checked, status: 'canceled', waiting_on: null }, undefined, 409, changed],
    ['done by its workflow', { ...checked, status: 'done', bundle_name: 'develop' }, undefined, 409, '这张工单带着工作流，由工作流收尾，不能在这里关'],
    ['another project', { ...checked, project: 'other', slug: 'other#286' }, undefined, 403, workOutOfScope],
    ['not its reporter', checked, onExit('AUTH-403', 'wrap requires reporter, maintainer or admin'), 403, '只有工单的报告人、项目维护者或管理员能关这张工单，请他们来点'],
    ['open children', checked, onExit('CORE-409', 'work item has 1 child ticket(s) that are not terminal', 'OPEN_CHILDREN'), 409, '这张工单还有没结束的子工单，子工单都结束后才能关'],
    ['a workflow bound between the read and the close', checked, onExit('CORE-409', 'work item has bundle "develop"'), 409, changed],
    ['ended between the read and the close', checked, onExit('CORE-410', 'work item is already terminal (done)', 'TERMINAL_STATE'), 410, '这张工单已经结束了，刷新后再看'],
  ];
  for (const [name, ticket, wrap, status, error] of cases) {
    f.station.reset();
    await f.replies({ 'file show': { json: ticket }, ...(wrap ? { wrap } : {}) });
    const reply = await close();
    assert.deepEqual([reply.status, reply.body.ok, reply.body.outcome, reply.body.error], [status, false, 'refused', error], `${name}: ${JSON.stringify(reply.body)}`);
    assert.equal(written(f).length, wrap ? 1 : 0, name);
  }
  await f.replies({ 'file show': { json: checked }, wrap: onExit('CORE-503', 'unavailable') });
  assert.equal((await close()).body.outcome, 'unknown', 'an answer that never came may have closed it');
  assert.deepEqual(told, [], 'nothing was closed');
  f.station.reset();
  await f.replies({ 'file show': { json: { ...checked, status: 'done', waiting_on: null } } });
  const again = await close();
  assert.deepEqual([again.status, again.body, written(f)], [200, { ok: true, action: 'close' }, []], 'it had: the second press says so and sends nothing');
  assert.deepEqual(told, [['fixture-cell', 'polyforge', wi]], 'a page that still shows it reads again');
});

test('a draft or waiting ticket carries its plan review; one past the preparation does not', async t => {
  const f = await fixture(t);
  const review = async (status: string, section: string) => {
    await f.replies({ 'file show': { json: { ...waiting, status, content: `${reviewedBody}\n## 方案审查\n\n${section}\n` } } });
    return (await f.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`)).body.item.review;
  };
  assert.deepEqual(await review('draft', '结论：退回\n\n- 漏了测试'), { verdict: 'reject', text: '结论：退回\n\n- 漏了测试' });
  assert.deepEqual(await review('needs_owner', '免审查（2026-12-23，usr_o）：小改'), { verdict: 'waived', text: '免审查（2026-12-23，usr_o）：小改' });
  assert.equal(await review('ready', '结论：通过'), undefined);
});

test('a row names its parked dependency blockers (前置被搁置)', async t => {
  const f = await fixture(t);
  await f.replies({ queue: { json: { items: [{ ...row, status: 'ready', waiting_for: [{ slug: 'polyforge#9', status: 'parked' },
    { slug: 'polyforge#8', status: 'parked', via: 'child' }, { slug: 'polyforge#7', status: 'running' }] }], total: 1, next_cursor: '' } } });
  const listed = await f.raw(`${prefix}/work-items?status=ready`);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.items[0].blockerParked, ['polyforge#9']);
});

test('tickets carrying legacy attrs.release display as ordinary tickets with no version field', async t => {
  const f = await fixture(t);
  for (const [status, displayStatus] of [['draft', 'draft'], ['needs_owner', 'awaiting_analysis'], ['done', 'done']] as const) {
    const legacy = { ...row, status, bundle_name: null, milestone: 'v2', attrs: { release: { milestone: 'v2' } }, updated_at: at, content: '## 已定\n' };
    await f.replies({ 'file show': { json: legacy }, notes: { json: { notes: [], tickets: [] } } });
    const detail = await f.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.item.displayStatus, displayStatus);
    assert.equal(Object.hasOwn(detail.body.item, 'version'), false);
  }
});
