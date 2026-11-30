// carries: v0.3.0/workstation/service/work-items.ts v0.3.0/workstation/service/data-scope.ts
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createWorkItemsRoute } from '../work-items.ts';
import type { Pair } from '../workspace-index.ts';
import { serveRoute, stubScope, unregistered } from './data-routes.ts';

const wi = 'wi_fixture1';
const taskId = 'task_0123456789abcdef';
const prefix = '/api/polyforge';
const watch = `/watch?wi=${wi}&profile=fixture-cell`;
const row = { id: wi, slug: 'polyforge#286', project: 'polyforge', goal: '验证工单与运行侧栏', status: 'running', bundle_name: 'quick-fix' };
const task = { id: taskId, spec: { project: 'polyforge' }, state: 'completed', prompt_summary: '验证任务', report_tail: '任务结论' };
const noPairs = '工作空间尚未配置 Cell 项目。';
const cellOutOfScope = '此 Cell 不在当前工作空间范围内。';
const pairOutOfScope = '此 Cell 项目不在当前工作空间范围内。';
const workOutOfScope = '工单所属项目不在当前工作空间范围内。';
const workMissing = '未找到此工单。';
const scopeUnavailable = '当前无法读取工作空间的 Cell 配置。';
type Call = { profile: string; cwd: string; argv: string[] };

// The station's credentials stay in its environment while it serves, as in the real service. The pf fixture reports
// every inherited variable that is one of them or carries the secret, and every request checks its answer and every pf
// call's argv and stdin for it (fixture().raw).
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

/** One workspace a whose fixture-cell maps polyforge, unless pairs names the scope; b is a second registered workspace. */
async function fixture(t: TestContext, options: { missing?: boolean; pairs?: (a: string, b: string) => Pair[]; unreadable?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-work-items-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const a = join(root, 'ws-a');
  const b = join(root, 'ws-b');
  const bin = join(root, "trusted pf ' $fixture.mjs");
  await mkdir(a);
  await mkdir(b);
  if (!options.missing) {
    await copyFile(new URL('./fixtures/pf-work-items.mjs', import.meta.url), bin);
    await chmod(bin, 0o700);
  }
  const replies = (overrides: Record<string, unknown> = {}) => writeFile(join(root, 'work-items-replies.json'), JSON.stringify(overrides));
  await replies();
  const pairs = options.pairs?.(a, b) ?? [{ workspace: a, profile: 'fixture-cell', project: 'polyforge' }];
  const { scope, state } = stubScope(options.unreadable ? undefined : pairs, [a, b]);
  const served = await serveRoute(t, createWorkItemsRoute(bin, scope));
  const lines = async (): Promise<Record<string, any>[]> => {
    const log = await readFile(join(root, 'work-items-calls.jsonl'), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    return log.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  };
  /** Every pf call: an explicit --profile and --json, no leaked credential. */
  const fullCalls = async (): Promise<Call[]> => (await lines()).filter(line => line.argv).map(call => {
    assert.equal(call.prefix[0], '--profile');
    assert.equal(call.prefix[2], '--json');
    assert.deepEqual(call.leakedEnv, []);
    return { profile: call.prefix[1], cwd: call.cwd, argv: call.argv };
  });
  /** One request: no station credential in its answer, none inherited by or passed to any pf call so far. */
  const raw: typeof served.raw = async (path, options) => {
    const reply = await served.raw(path, options);
    assert.ok(!JSON.stringify(reply.body).includes(secret), `a station credential reached the answer of ${path}`);
    for (const call of await lines()) {
      if (!call.argv) continue;
      assert.deepEqual(call.leakedEnv, [], `pf ${call.argv.join(' ')} inherited a station credential`);
      assert.ok(!JSON.stringify([call.argv, call.stdin]).includes(secret), `pf ${call.argv[0]} got a station credential`);
    }
    return reply;
  };
  return { ...served, raw, a, b, pairs, state, replies, lines, fullCalls,
    /** The argv of the calls, each of them by fixture-cell in workspace a. */
    async calls(): Promise<string[][]> {
      return (await fullCalls()).map(call => {
        assert.equal(call.profile, 'fixture-cell');
        assert.equal(call.cwd, a);
        return call.argv;
      });
    },
    async stdins(): Promise<string[]> {
      return (await lines()).flatMap(({ stdin }) => typeof stdin === 'string' ? [stdin] : []);
    },
  };
}

const projectedWork = { ...row, profile: 'fixture-cell' };
const baseTask = { id: taskId, project: 'polyforge', profile: 'fixture-cell', status: 'completed', goal: '验证任务' };
const post = (text = '确认', profile = 'fixture-cell') => ({ method: 'POST', body: { wi, profile, text } });
const unordered = (calls: unknown[]) => calls.map(call => JSON.stringify(call)).sort();
const onExit = (code: string, detail: string, reason?: string, context = '') => ({
  exit: 1, stderr: `${context ? `${context}\n` : ''}${JSON.stringify({ code, detail, extra: { reason } })}\n`,
});

test('list and detail commands project the official pf JSON onto the workstation wire', async t => {
  const f = await fixture(t);
  await f.replies({ queue: { json: { items: [{ ...row, content: 'body-on-list', attrs: { secret: true }, updated_at: '2026-11-29T16:27:41Z' },
    { ...row, id: 'wi_other', project: 'other', slug: 'other#286' }] } },
  'ops status': { json: { queue: {}, jobs: [] } },
  'task list': { json: { tasks: [{ ...task, report: 'report-on-list', spec: { ...task.spec, prompt: 'prompt-on-list' },
    candidate: 'claude:claude-opus-5-5:high', started_at: '2026-11-29T16:20:00Z', ended_at: '2026-11-29T16:24:03Z', wall_consumed_ns: 243_000_000_000 },
    { ...task, id: 'task_1111111111111111', spec: { project: 'other' } },
    { id: 'task_2222222222222222', state: 'running', spec: { ...task.spec, prompt: 'unexpected full prompt' },
      started_at: '2026-11-29T16:25:00Z', ended_at: '0001-01-01T00:00:00Z', wall_consumed_ns: 0 }] } } });
  assert.deepEqual((await f.raw(`${prefix}/work-items?project=polyforge`)).body, {
    items: [{ ...projectedWork, updatedAt: '2026-11-29T16:27:41Z' }], pairs: f.pairs });
  assert.deepEqual((await f.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`)).body, { item: { ...projectedWork, content: '# 工单正文' } });
  assert.deepEqual((await f.raw(`${prefix}/tasks`)).body, { pairs: f.pairs, tasks: [
    { ...baseTask, summary: '任务结论', model: 'claude:claude-opus-5-5:high', startedAt: '2026-11-29T16:20:00Z',
      endedAt: '2026-11-29T16:24:03Z', wallMs: 243_000 },
    { ...baseTask, id: 'task_2222222222222222', status: 'running', goal: '', startedAt: '2026-11-29T16:25:00Z' },
  ] });
  assert.deepEqual((await f.raw(`${prefix}/tasks/${taskId}?profile=fixture-cell`)).body, { task: { ...baseTask, content: '# 任务报告\n任务结论' } });
  assert.deepEqual(unordered(await f.calls()), unordered([['queue', '--project', 'polyforge'], ['ops', 'status'], ['file', 'show', wi],
    ['task', 'list'], ['task', 'show', taskId]]));
});

const multi = (a: string, b: string): Pair[] => [
  { workspace: a, profile: 'fixture-cell', project: 'polyforge' },
  { workspace: a, profile: 'fixture-cell', project: 'web' },
  { workspace: b, profile: 'other-cell', project: 'docs' },
  // The same Cell and project mapped in a second workspace: one queue read in the global view.
  { workspace: b, profile: 'fixture-cell', project: 'polyforge' },
];
const webRow = { ...row, id: 'wi_web1', slug: 'web#3', project: 'web', status: 'queued' };
const docsRow = { ...row, id: 'wi_docs1', slug: 'docs#9', project: 'docs' };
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
    { ...projectedWork, currentStep: 'build' }, { ...webRow, profile: 'fixture-cell' },
    { ...docsRow, profile: 'other-cell', currentStep: 'review' },
  ] });
  assert.deepEqual(unordered(await f.fullCalls()), unordered([
    { profile: 'fixture-cell', cwd: f.a, argv: ['queue', '--project', 'polyforge'] },
    { profile: 'fixture-cell', cwd: f.a, argv: ['queue', '--project', 'web'] },
    { profile: 'other-cell', cwd: f.b, argv: ['queue', '--project', 'docs'] },
    { profile: 'fixture-cell', cwd: f.a, argv: ['ops', 'status'] },
    { profile: 'other-cell', cwd: f.b, argv: ['ops', 'status'] },
    { profile: 'fixture-cell', cwd: f.a, argv: ['watch', wi, '--once'] },
    { profile: 'other-cell', cwd: f.b, argv: ['watch', 'wi_docs1', '--once'] },
  ]));

  const before = (await f.fullCalls()).length;
  const inB = await f.raw(`${prefix}/work-items?workspace=${encodeURIComponent(f.b)}`);
  assert.deepEqual(inB.body.pairs, f.pairs.slice(2));
  assert.deepEqual(inB.body.items.map((item: { slug: string; profile: string }) => [item.profile, item.slug]),
    [['other-cell', 'docs#9'], ['fixture-cell', 'polyforge#286']]);
  assert.ok((await f.fullCalls()).slice(before).every(call => call.cwd === f.b));
  assert.deepEqual((await f.raw(`${prefix}/work-items?profile=other-cell`)).body.items.map((item: { slug: string }) => item.slug), ['docs#9']);
  assert.deepEqual((await f.raw(`${prefix}/work-items?project=web`)).body.items.map((item: { slug: string }) => item.slug), ['web#3']);

  const count = (await f.fullCalls()).length;
  for (const path of ['/work-items?profile=other-cell&project=web', '/work-items?profile=nobody', '/tasks?project=elsewhere',
    `/cards?workspace=${encodeURIComponent(f.b)}&project=web`]) {
    assert.equal((await f.raw(prefix + path)).status, 403, path);
  }
  assert.deepEqual(await f.raw(`${prefix}/running?workspace=/elsewhere`), { status: 404, body: { error: unregistered } });
  assert.equal((await f.fullCalls()).length, count);
});

test('a failed pair leaves the others listed and names itself', async t => {
  const f = await fixture(t, { pairs: multi });
  await f.replies({ ...multiReplies, 'queue/web': { exit: 1, stderr: 'private failure' } });
  const { body } = await f.raw(`${prefix}/work-items`);
  assert.deepEqual(body.items.map((item: { slug: string }) => item.slug), ['polyforge#286', 'docs#9']);
  assert.equal(body.unavailable, '当前无法读取 fixture-cell·web 的工单。');
  assert.doesNotMatch(JSON.stringify(body), /private failure/);
  await f.replies({ ...multiReplies, 'other-cell/task list': { exit: 1, stderr: 'down' } });
  const tasks = (await f.raw(`${prefix}/tasks`)).body;
  assert.deepEqual(tasks.tasks.map((row: { profile: string }) => row.profile), ['fixture-cell']);
  assert.equal(tasks.unavailable, '当前无法读取 other-cell 的任务。');
});

test('pair queues run at most four at a time', async t => {
  const projects = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
  const f = await fixture(t, { pairs: a => projects.map(project => ({ workspace: a, profile: 'fixture-cell', project })) });
  await f.replies({ queue: { delay: 150, json: { items: [], total: 0 } }, 'ops status': { json: { queue: {}, jobs: [] } } });
  assert.deepEqual((await f.raw(`${prefix}/work-items`)).body.items, []);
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
    { profile: 'fixture-cell', cwd: f.a, argv: ['task', 'list'] }, { profile: 'other-cell', cwd: f.b, argv: ['task', 'list'] }]));
});

test('cards and running read one ops status per Cell and keep its jobs in scope', async t => {
  const f = await fixture(t, { pairs: multi });
  await f.replies(multiReplies);
  const cards = await f.raw(`${prefix}/cards`);
  assert.deepEqual(cards.body, { pfPresent: true, pairs: f.pairs, cards: [
    { job: { wi, slug: row.slug, status: 'needs_input', profile: 'fixture-cell', project: 'polyforge' }, goal: row.goal,
      currentStep: 'build', question: '从这里继续吗？' },
    { job: { wi: 'wi_docs1', slug: 'docs#9', status: 'running', profile: 'other-cell', project: 'docs' }, goal: row.goal,
      currentStep: 'review' },
  ] });
  // Goals come from the queues of the pairs with jobs only: web has none.
  const argv = (await f.fullCalls()).map(call => [call.profile, ...call.argv]);
  assert.deepEqual(argv.filter(call => call[1] === 'ops').length, 2);
  assert.deepEqual(argv.filter(call => call[1] === 'queue').sort(),
    [['fixture-cell', 'queue', '--project', 'polyforge'], ['other-cell', 'queue', '--project', 'docs']]);
  const before = argv.length;
  assert.deepEqual((await f.raw(`${prefix}/running`)).body, { running: 2, pairs: f.pairs });
  // The two Cells are read concurrently: the order pf records them in is not fixed.
  assert.deepEqual(unordered((await f.fullCalls()).slice(before).map(call => [call.profile, ...call.argv])),
    unordered([['fixture-cell', 'ops', 'status'], ['other-cell', 'ops', 'status']]));
  await f.replies({ ...multiReplies, 'other-cell/ops status': { exit: 1, stderr: 'daemon down' } });
  assert.deepEqual((await f.raw(`${prefix}/running`)).body, { running: 1, pairs: f.pairs, error: '当前无法读取 other-cell 的运行工单。' });
  const partial = (await f.raw(`${prefix}/cards`)).body;
  assert.equal(partial.cards.length, 1);
  assert.equal(partial.error, '当前无法读取 other-cell 的运行工单。');
});

test('the queue names the current step of each item this Cell runs', async t => {
  const f = await fixture(t);
  await f.replies({ queue: { json: { items: [row, { ...row, id: 'wi_queued', slug: 'polyforge#287', status: 'queued' }] } } });
  assert.deepEqual((await f.raw(`${prefix}/work-items`)).body.items, [
    { ...projectedWork, currentStep: 'build' }, { ...projectedWork, id: 'wi_queued', slug: 'polyforge#287', status: 'queued' },
  ]);
  assert.deepEqual(unordered(await f.calls()), unordered([['queue', '--project', 'polyforge'], ['ops', 'status'],
    ['watch', wi, '--once']]));
  // A failed daemon read leaves the queue intact without steps.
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
  assert.equal((await f.raw(`${prefix}/answer`)).status, 405);
  assert.equal((await f.raw(`${prefix}/answer`, post('确认', 'other'))).status, 403);
  assert.equal((await f.raw(`${prefix}/answer`, { method: 'POST', body: { wi, text: '确认' } })).status, 400);
  assert.equal((await f.raw(`${prefix}/answer`, post('答'.repeat(16_001)))).status, 400);
  assert.equal((await f.raw(`${prefix}/answer`, { ...post(), body: { ...post().body, argv: ['ops', 'shutdown'] } })).status, 400);
  assert.equal((await f.raw(`${prefix}/answer?profile=fixture-cell`, post())).status, 400);
  assert.equal((await f.raw(`${prefix}/answer`, { ...post(), body: { ...post().body, workspace: 'relative' } })).status, 400);
  assert.deepEqual(await f.raw(`${prefix}/answer`, { ...post(), body: { ...post().body, workspace: '/elsewhere' } }),
    { status: 404, body: { error: unregistered, ok: false, outcome: 'refused' } });
  assert.deepEqual(await f.calls(), []);
});

test('cards and watch expose only the scoped job, its steps and pending question', async t => {
  const f = await fixture(t);
  const job = { work_item_id: wi, slug: row.slug, status: 'needs_input' };
  await f.replies({ 'ops status': { json: { queue: {}, jobs: [job, { ...job, profile: 'other' },
    { ...job, work_item_id: 'wi_foreign', slug: 'polyforge-other#286' }], env_names: ['SECRET'] } } });
  assert.deepEqual((await f.raw(`${prefix}/cards`)).body, { pfPresent: true, pairs: f.pairs, cards: [{
    job: { wi, slug: row.slug, profile: 'fixture-cell', project: 'polyforge', status: 'needs_input' }, goal: row.goal,
    currentStep: 'build', question: '从这里继续吗？',
  }] });
  assert.deepEqual(unordered(await f.calls()), unordered([['ops', 'status'], ['queue', '--project', 'polyforge'],
    ['watch', wi, '--once']]));
  const { status } = (await f.raw(prefix + watch)).body;
  assert.equal(status.wi, wi);
  assert.equal(status.profile, 'fixture-cell');
  assert.equal(status.workflowStatus, 'running');
  assert.equal(status.currentStep, 'build');
  assert.deepEqual(status.steps, [{ name: 'build', status: 'needs_input', startedAt: '2026-11-29T16:27:40Z' }]);
  assert.deepEqual(status.pendingQuestion, { id: 'q_fixture', step: 'build', question: '从这里继续吗？', askedAt: '2026-11-29T16:27:40Z' });
  assert.deepEqual((await f.calls()).slice(3), [['file', 'show', wi], ['watch', wi, '--once']]);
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
  const answered = await f.raw(`${prefix}/answer`, post());
  assert.equal(answered.status, 403);
  assert.equal(answered.body.outcome, 'refused');
  assert.deepEqual(await f.calls(), [['file', 'show', wi], ['task', 'show', taskId], ['file', 'show', wi], ['file', 'show', wi],
    ['file', 'show', wi]]);
  await f.replies({ 'file show': onExit('CORE-404', 'work item not found') });
  assert.equal((await f.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`)).status, 404);
  assert.equal((await f.raw(`${prefix}/answer`, post())).status, 404);
  await f.replies({ 'file show': { json: { ...row, content: `${'x'.repeat(262_143)}🛠` } } });
  const result = await f.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`);
  assert.equal(result.body.item.content, 'x'.repeat(262_143));
});

test('answer preserves literal text and distinguishes accepted, refused and unknown writes', async t => {
  const f = await fixture(t);
  const text = '  --by=someone; $(ignored)\n@file\t确认  ';
  const accepted = await f.raw(`${prefix}/answer`, post(text));
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.body, { ok: true, ack: { kind: 'reply', at: '2026-11-29T16:27:41Z', askAt: '2026-11-29T16:27:40Z', step: 'build', spawnN: 1, delivered: true } });
  assert.deepEqual(await f.calls(), [['file', 'show', wi], ['answer', wi, `--text=${text}`]]);

  await f.replies({ answer: onExit('DAEMON-409', 'secret model error', 'WAKE_CANNOT_START') });
  const refused = await f.raw(`${prefix}/answer`, post());
  assert.equal(refused.status, 409);
  assert.equal(refused.body.outcome, 'refused');
  assert.equal(refused.body.reason, 'WAKE_CANNOT_START');
  assert.doesNotMatch(refused.body.error, /secret/);

  await f.replies({ answer: onExit('DAEMON-409', 'the message is recorded, but the paused session did not resume', undefined,
    `answer: ${wi}'s paused door is open, but the wake did not complete:`) });
  const unknown = await f.raw(`${prefix}/answer`, post());
  assert.equal(unknown.status, 502);
  assert.equal(unknown.body.outcome, 'unknown');
  await f.replies({ answer: onExit('DAEMON-404', 'work item is not running on this daemon') });
  assert.deepEqual((await f.raw(`${prefix}/answer`, post())).body,
    { error: 'DAEMON-404: work item is not running on this daemon', ok: false, outcome: 'refused' });
  const parked = `answer: ${wi} is parked blocked; opening its door was refused, so nothing was recorded:`;
  await f.replies({ answer: onExit('CORE-403', 'forbidden', undefined, parked) });
  assert.deepEqual((await f.raw(`${prefix}/answer`, post())).body,
    { error: `${parked}\nCORE-403: 当前身份无权恢复工单。`, ok: false, outcome: 'refused' });
  await f.replies({ answer: onExit('DAEMON-404', 'work item is not running on this daemon', undefined,
    `answer: ${wi}'s paused door is open, but the wake did not complete:`) });
  assert.equal((await f.raw(`${prefix}/answer`, post())).body.outcome, 'unknown');
  await f.replies({ answer: { exit: 1, stderr: 'pf: answer: --text is required\n' } });
  assert.equal((await f.raw(`${prefix}/answer`, post())).body.outcome, 'unknown');
  await f.replies({ answer: { json: { status: 'accepted', kind: 'reply', at: 'missing', note: 'private note' } } });
  assert.equal((await f.raw(`${prefix}/answer`, post())).body.outcome, 'unknown');
  await f.replies({ answer: { json: { status: 'accepted', kind: 'message', at: '2026-11-29T16:27:41Z', delivered: false, disposition: 'wake', note: 'private note' } } });
  assert.deepEqual((await f.raw(`${prefix}/answer`, post())).body, { ok: true, ack: { kind: 'message', at: '2026-11-29T16:27:41Z', delivered: false, disposition: 'wake' } });
});

test('a write runs in the named workspace of its Cell', async t => {
  const f = await fixture(t, { pairs: multi });
  const answered = await f.raw(`${prefix}/answer`, { method: 'POST', body: { ...post().body, workspace: f.b } });
  assert.equal(answered.status, 200);
  assert.deepEqual(await f.fullCalls(), [{ profile: 'fixture-cell', cwd: f.b, argv: ['file', 'show', wi] },
    { profile: 'fixture-cell', cwd: f.b, argv: ['answer', wi, '--text=确认'] }]);
  const foreign = await f.raw(`${prefix}/override`, { method: 'POST',
    body: { wi, profile: 'other-cell', workspace: f.a, step: 'merge', action: 'skip' } });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.body.outcome, 'refused');
  assert.equal((await f.fullCalls()).length, 2);
});

test('an in-progress answer excludes concurrent sends and auth is rechecked after the preflight', async t => {
  const f = await fixture(t);
  await f.replies({ 'file show': { delay: 650, json: row } });
  const first = f.raw(`${prefix}/answer`, post());
  const deadline = Date.now() + 4000;
  while ((await f.calls()).length === 0 && Date.now() < deadline) await delay(15);
  assert.deepEqual(await f.calls(), [['file', 'show', wi]]);
  const second = await f.raw(`${prefix}/answer`, post());
  assert.equal(second.status, 409);
  assert.equal(second.body.outcome, 'refused');
  f.logout();
  assert.deepEqual(await first, { status: 401,
    body: { error: '工作站登录已失效，请重新登录。', accepted: false, ok: false, outcome: 'refused' } });
  assert.deepEqual(await f.calls(), [['file', 'show', wi]]);
});

test('a login that ends while pf runs the write leaves its outcome unknown', async t => {
  const f = await fixture(t);
  await f.replies({ answer: { delay: 650, json: { status: 'accepted', kind: 'reply', at: '2026-11-29T16:27:41Z' } } });
  const pending = f.raw(`${prefix}/answer`, post());
  const deadline = Date.now() + 4000;
  while ((await f.calls()).length < 2 && Date.now() < deadline) await delay(15);
  assert.deepEqual(await f.calls(), [['file', 'show', wi], ['answer', wi, '--text=确认']]);
  f.logout();
  assert.deepEqual(await pending, { status: 401,
    body: { error: '工作站登录已失效，请重新登录。', accepted: false, ok: false, outcome: 'unknown' } });
});

test('every write the station turns down answers ok false and outcome refused, an unregistered workspace included', async t => {
  const f = await fixture(t, { pairs: multi });
  const refusal = (status: number, error: string) => ({ status, body: { error, ok: false, outcome: 'refused' } });
  const answer = (body: Record<string, unknown> = {}) => f.raw(`${prefix}/answer`, { method: 'POST', body: { ...post().body, ...body } });
  const override = (body: Record<string, unknown> = {}) => f.raw(`${prefix}/override`,
    { method: 'POST', body: { wi, profile: 'fixture-cell', step: 'merge', action: 'skip', ...body } });
  const create = (body: Record<string, unknown> = {}) => f.raw(`${prefix}/work-items`,
    { method: 'POST', body: { goal: 'g', content: 'c', profile: 'fixture-cell', project: 'polyforge', workspace: f.a, ...body } });
  // The scope: an unregistered workspace (the scope's own 404), a Cell or pair outside it.
  for (const write of [answer, override, create]) assert.deepEqual(await write({ workspace: '/elsewhere' }), refusal(404, unregistered));
  for (const write of [answer, override]) assert.deepEqual(await write({ profile: 'nobody' }), refusal(403, cellOutOfScope));
  assert.deepEqual(await create({ profile: 'other-cell', project: 'docs' }), refusal(403, pairOutOfScope));
  // The request itself: a query string, a body that is not JSON.
  assert.deepEqual(await f.raw(`${prefix}/answer?profile=fixture-cell`, post()), refusal(400, '查询参数无效。'));
  assert.deepEqual(await f.raw(`${prefix}/work-items`, { method: 'POST' }), refusal(415, 'Expected application/json.'));
  assert.deepEqual(await f.calls(), []);
  // The preflight of answer and override: a work item of a project outside the scope, or none.
  await f.replies({ 'file show': { json: { ...row, project: 'other', slug: 'other#286' } } });
  for (const write of [answer, override]) assert.deepEqual(await write(), refusal(403, workOutOfScope));
  await f.replies({ 'file show': onExit('CORE-404', 'work item not found') });
  for (const write of [answer, override]) assert.deepEqual(await write(), refusal(404, workMissing));
  assert.deepEqual(await f.calls(), Array(4).fill(['file', 'show', wi]));
  // A scope pf cannot read.
  const unreadable = await fixture(t, { unreadable: true });
  for (const [path, body] of [['answer', post().body], ['override', { wi, profile: 'fixture-cell', step: 'merge', action: 'skip' }],
    ['work-items', { goal: 'g', content: 'c', profile: 'fixture-cell', project: 'polyforge', workspace: unreadable.a }]] as const) {
    assert.deepEqual(await unreadable.raw(`${prefix}/${path}`, { method: 'POST', body }), refusal(503, scopeUnavailable), path);
  }
  assert.deepEqual(await unreadable.fullCalls(), []);
});

test('file creates run one at a time per Cell: another Cell creates meanwhile, the same Cell is refused', async t => {
  const f = await fixture(t, { pairs: multi });
  const createdRow = { ...row, id: 'wi_created1', slug: 'polyforge#287', status: 'queued', goal: '新建的工单' };
  const docsRow = { ...row, id: 'wi_created2', slug: 'docs#10', project: 'docs', status: 'queued', goal: '另一个 Cell 的工单' };
  await f.replies({ 'fixture-cell/file create': { delay: 1500, json: createdRow }, 'other-cell/file create': { delay: 300, json: docsRow } });
  const make = (profile: string, project: string, workspace: string) => f.raw(`${prefix}/work-items`,
    { method: 'POST', body: { goal: 'g', content: 'c', profile, project, workspace } });
  const first = make('fixture-cell', 'polyforge', f.a);
  const deadline = Date.now() + 4000;
  while ((await f.fullCalls()).length === 0 && Date.now() < deadline) await delay(15);
  const other = make('other-cell', 'docs', f.b);
  // The same Cell, even for another of its projects, waits for its create in flight.
  assert.deepEqual(await make('fixture-cell', 'web', f.a),
    { status: 409, body: { error: '已有工单正在创建，请稍候。', ok: false, outcome: 'refused' } });
  const [created, elsewhere] = await Promise.all([first, other]);
  assert.deepEqual([created.status, created.body.item.id, elsewhere.status, elsewhere.body.item.id],
    [200, 'wi_created1', 200, 'wi_created2']);
  // The other Cell's pf call started before the first Cell's ended.
  const log = await f.lines();
  const pid = (profile: string) => log.find(line => line.prefix?.[1] === profile && line.argv[0] === 'file').pid;
  const otherStart = log.findIndex(line => line.pid === pid('other-cell') && line.argv);
  const firstEnd = log.findIndex(line => line.end === pid('fixture-cell'));
  assert.ok(otherStart >= 0 && firstEnd > otherStart, `other-cell started at ${otherStart}, fixture-cell ended at ${firstEnd}`);
  assert.deepEqual((await f.fullCalls()).map(call => [call.profile, call.cwd]), [['fixture-cell', f.a], ['other-cell', f.b]]);
  // Once its create is answered, the Cell creates again.
  await f.replies();
  assert.equal((await make('fixture-cell', 'polyforge', f.a)).status, 200);
});

test('an empty or unreadable scope, a missing executable and malformed JSON degrade, while a valid empty queue stays empty', async t => {
  const empty = await fixture(t, { pairs: () => [] });
  for (const [name, key] of [['work-items', 'items'], ['tasks', 'tasks']]) {
    assert.deepEqual((await empty.raw(`${prefix}/${name}`)).body, { [key]: [], pairs: [], unavailable: noPairs });
  }
  assert.deepEqual((await empty.raw(`${prefix}/cards`)).body, { pfPresent: null, cards: null, pairs: [], unavailable: noPairs });
  assert.equal((await empty.raw(`${prefix}/answer`, post())).status, 403);
  assert.equal((await empty.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`)).status, 403);
  assert.deepEqual(await empty.fullCalls(), []);
  const unreadable = await fixture(t, { unreadable: true });
  assert.deepEqual((await unreadable.raw(`${prefix}/work-items`)).body, { items: [], pairs: [], unavailable: scopeUnavailable });
  assert.equal((await unreadable.raw(prefix + watch)).status, 503);
  assert.equal((await unreadable.raw(`${prefix}/answer`, post())).status, 503);
  assert.deepEqual(await unreadable.fullCalls(), []);
  const missing = await fixture(t, { missing: true });
  assert.equal((await missing.raw(`${prefix}/cards`)).body.pfPresent, false);
  assert.ok((await missing.raw(`${prefix}/tasks`)).body.unavailable);
  const f = await fixture(t);
  await f.replies({ queue: { json: { items: null, total: 0 } }, 'task list': { exit: 1, stderr: 'private failure' } });
  assert.deepEqual((await f.raw(`${prefix}/work-items`)).body, { items: [], pairs: f.pairs });
  const tasks = (await f.raw(`${prefix}/tasks`)).body;
  assert.ok(tasks.unavailable);
  assert.doesNotMatch(JSON.stringify(tasks), /private failure/);
  await f.replies({ 'file show': { stdout: '{' } });
  assert.equal((await f.raw(`${prefix}/work-items/${wi}?profile=fixture-cell`)).status, 503);
});

test('cards and watch carry the in-flight model and context usage, never the transcript', async t => {
  const f = await fixture(t);
  const context = { tokens: 68_600, window: 272_000, percent: 25.2, model: 'gpt-6.1-sol', as_of: '2026-11-29T16:27:41Z', text: 'private' };
  await f.replies({
    'ops status': { json: { queue: {}, jobs: [{ work_item_id: wi, slug: row.slug, status: 'running', candidate: 'pi:gpt-6.1-sol:high',
      context: { tokens: 1, model: 'stale' } }] } },
    watch: { json: { known: true, work_item: wi, slug: row.slug, progress: { context, command: 'secret command' },
      execution: { workflow_status: 'running', current_step: 'review', steps: { review: { status: 'in_progress' } },
        declared_steps: [{ id: 'build', on_fail: null }, { id: 'review', on_fail: 'build' }, { id: 'merge', on_fail: null, skippable: true }] },
      events: [] } },
  });
  const projected = { tokens: 68_600, window: 272_000, percent: 25.2, model: 'gpt-6.1-sol', asOf: '2026-11-29T16:27:41Z' };
  assert.deepEqual((await f.raw(`${prefix}/cards`)).body.cards[0], {
    job: { wi, slug: row.slug, profile: 'fixture-cell', project: 'polyforge', status: 'running' }, goal: row.goal,
    currentStep: 'review', model: 'pi:gpt-6.1-sol:high', context: projected,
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
  assert.equal(missing.status, 409);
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
    { step: 'review', action: 'models', models: [] }, { step: 'review', action: 'models', models: [{ harness: 'codex', model: 'x' }] },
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

test('creating a work item names its workspace Pair, passes the title as one flag and the goal text on stdin, and never submits', async t => {
  const f = await fixture(t, { pairs: multi });
  const created = { id: 'wi_created1', slug: 'polyforge#287', project: 'polyforge', profile: 'fixture-cell', status: 'queued',
    goal: '新建的工单', bundle_name: 'quick-fix', updatedAt: '2026-11-29T16:27:41Z' };
  const pair = { workspace: f.b, profile: 'fixture-cell', project: 'polyforge' };
  const make = (body: Record<string, unknown>) => f.raw(`${prefix}/work-items`, { method: 'POST', body });
  const body = '@/etc/passwd\n## Acceptance\n- AC1 构建通过';
  const first = await make({ goal: '-- 检查发布说明', content: body, bundle: 'develop', ...pair });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { ok: true, item: created });
  await make({ goal: '登记一个设计问题', content: '记录待定的设计问题。', ...pair, workspace: f.a });
  assert.deepEqual(await f.fullCalls(), [
    { profile: 'fixture-cell', cwd: f.b, argv: ['file', 'create', '--project=polyforge', '--goal=-- 检查发布说明', '--bundle=develop', '--content=-'] },
    { profile: 'fixture-cell', cwd: f.a, argv: ['file', 'create', '--project=polyforge', '--goal=登记一个设计问题', '--content=-'] },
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
  // A Pair of another workspace, or not mapped at all.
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
  assert.equal(refusedCreate.status, 409);
  assert.equal(refusedCreate.body.error, 'CORE-400: bundle "nope" is not a lane of project polyforge');
  await f.replies({ 'file create': { exit: 2, stderr: '{"code":"CORE-500","detail":"internal"}\n' } });
  const unknown = await make({ goal: 'g', content: 'c', ...pair });
  assert.equal(unknown.status, 502);
  assert.equal(unknown.body.outcome, 'unknown');
  assert.ok((await f.fullCalls()).every(({ argv: [verb] }) => verb !== 'submit'));
});

test('the running count reads ops status alone and counts the jobs that run or wait for an answer', async t => {
  const f = await fixture(t);
  const job = { work_item_id: wi, slug: row.slug, status: 'needs_input' };
  await f.replies({ 'ops status': { json: { queue: {}, jobs: [job, { ...job, work_item_id: 'wi_running', status: 'running' },
    { ...job, work_item_id: 'wi_paused', status: 'paused' }, { ...job, work_item_id: 'wi_other', profile: 'other' },
    { ...job, work_item_id: 'wi_foreign', slug: 'polyforge-other#286' }] } } });
  assert.deepEqual((await f.raw(`${prefix}/running`)).body, { running: 2, pairs: f.pairs });
  assert.deepEqual(await f.calls(), [['ops', 'status']]);
  await f.replies({ 'ops status': { exit: 1, stderr: 'daemon down' } });
  assert.deepEqual((await f.raw(`${prefix}/running`)).body, { running: null, pairs: f.pairs, error: '当前无法读取运行工单。' });
  assert.equal((await f.raw(`${prefix}/running?command=ops`)).status, 400);
  assert.equal((await f.raw(`${prefix}/running`, { method: 'POST', body: {} })).status, 405);
  const empty = await fixture(t, { pairs: () => [] });
  assert.deepEqual((await empty.raw(`${prefix}/running`)).body, { running: null, pairs: [], unavailable: noPairs });
  const missing = await fixture(t, { missing: true });
  assert.equal((await missing.raw(`${prefix}/running`)).body.running, null);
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
    ['file', 'show', wi], ['watch', wi, '--transcript'],
    ['file', 'show', wi], ['watch', wi, '--transcript', '--step', 'build', '--round', '2', '--after', '200', '--limit', '50'],
    ['file', 'show', wi], ['watch', wi, '--transcript', '--spawn', '3', '--after', '0'],
    ['file', 'show', wi], ['watch', wi, '--transcript', '--step', 'build'],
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
  // The bounds themselves are accepted.
  await f.raw(transcript('&step=build&round=2147483648&after=4611686018427387904&limit=1000'));
  assert.deepEqual(await f.calls(), [['file', 'show', wi],
    ['watch', wi, '--transcript', '--step', 'build', '--round', '2147483648', '--after', '4611686018427387904', '--limit', '1000']]);
});

test('the transcript degrades for a work item without a local capsule and refuses an unreadable or foreign one', async t => {
  const f = await fixture(t);
  await f.replies({ transcript: onExit('CORE-404', 'no capsule of wi_fixture1 on this machine') });
  assert.deepEqual((await f.raw(transcript())).body, { transcript: null, unavailable: '本机无此工单的步骤记录' });
  await f.replies({ transcript: { stdout: '{"work_item":"wi_other"}' } });
  assert.equal((await f.raw(transcript())).status, 503);
  await f.replies({ 'file show': { json: { ...row, project: 'other', slug: 'other#286' } } });
  assert.equal((await f.raw(transcript())).status, 403);
  await f.replies({ 'file show': onExit('CORE-404', 'work item not found') });
  assert.equal((await f.raw(transcript())).status, 404);
  assert.deepEqual((await f.calls()).filter(([verb]) => verb === 'watch').length, 2);
});
