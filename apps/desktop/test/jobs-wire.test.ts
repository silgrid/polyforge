import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  jobDetail, jobDispatchChange, jobDispatchResult, jobDispatchView, jobList, listFailure, parseCandidate, runningTask, taskElapsed,
  workflowSteps, workListing, workRow,
} from '@polyforge/contract';
import type { JobDispatchChange } from '@polyforge/contract';
import { isCandidateParts } from '@polyforge/contract';
import { PageTransport } from '@polyforge/ui/kit/requests';
import { Workstation } from '@polyforge/ui/session/connection';
import { replying, type StationReply } from './station-reply.ts';

const wi = 'wi_A1';
const askedAt = '2026-11-10T10:00:00.000001Z';
const at = '2026-11-10T10:00:01.000000123Z';
const card = (profile = 'lab', over: Record<string, unknown> = {}) => ({
  key: `wi:${profile}:${wi}`, wi, profile, workspace: '/tmp/work', project: 'polyforge', slug: 'work',
  goal: '目标', status: 'running', group: 'running', step: 'build', ...over,
});
const snapshot = {
  wi, slug: 'work', workflowStatus: 'running', currentStep: 'build',
  steps: [{ name: 'build', status: 'in_progress', startedAt: askedAt }, { name: 'test', status: 'pending' }],
};
const opts = { address: 'https://work.example', auth: 'cookie' as const, password: 'mock' };
const cardResponse = () => Response.json({ cards: [card('lab')], failures: [] });
const detailResponse = () => Response.json({ status: snapshot });

function mockStation() {
  const calls: { url: URL; init: RequestInit }[] = [];
  const mock = {
    calls,
    cards: (): Response | Promise<Response> => cardResponse(),
    detail: (): Response | Promise<Response> => detailResponse(),
    override: (_url: URL, _init: RequestInit): Response | Promise<Response> => Response.json({}, { status: 404 }),
  };
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    assert.equal(url.origin, opts.address);
    switch (url.pathname) {
      case '/api/web-auth': return init.method === 'POST'
        ? Response.json({ ok: true }, { headers: { 'set-cookie': 'pi_web_session=mock.token; Secure; HttpOnly' } })
        : Response.json({ enabled: true, authenticated: true });
      case '/api/sessions': return Response.json({ sessions: [] });
      case '/api/harnesses': return Response.json({ harnesses: [{ id: 'pi', state: 'ready' }, { id: 'claude', state: 'missing' }] });
    }
    calls.push({ url, init });
    switch (url.pathname) {
      case '/api/polyforge/cards': return mock.cards();
      case '/api/polyforge/watch': return mock.detail();
      case '/api/polyforge/override': return mock.override(url, init);
      default: throw new Error('Unexpected mock path');
    }
  };
  const ws = replying(new Workstation(address => new PageTransport(address, false, fetchImpl), () => undefined));
  const connect = async () => {
    const reply = await ws.call('connect', opts);
    assert.ok(reply.ok && reply.value && typeof reply.value === 'object' && 'key' in reply.value);
    return reply.value.key;
  };
  return { calls, mock, ws, connect };
}

function kind(reply: StationReply<unknown>) {
  assert.ok(reply.ok && reply.value && typeof reply.value === 'object' && 'kind' in reply.value);
  return reply.value.kind;
}

test('cards project explicit Cells and distinguish empty, partial failure and unreadable replies', async t => {
  const { ws, connect, mock } = mockStation();
  t.after(() => ws.close());
  const key = await connect();
  mock.cards = () => Response.json({ cards: [card('default'), card('lab')], failures: [] });
  assert.deepEqual(await ws.call('jobs', { key }), { ok: true, value: { cards: [card('default'), card('lab')], failures: [] } });
  mock.cards = () => Response.json({ cards: [], failures: [] });
  assert.deepEqual(await ws.call('jobs', { key }), { ok: true, value: { cards: [], failures: [] } });
  mock.cards = () => Response.json({ cards: null, unconfigured: true, failures: [] });
  assert.deepEqual(await ws.call('jobs', { key }), { ok: true, value: { cards: null, unconfigured: true, failures: [] } });
  // One Cell unreadable: the others' cards stay, the failure is named.
  mock.cards = () => Response.json({ cards: [card('default', { project: 'polyforge' })],
    failures: [{ profile: 'lab', project: 'sandbox', reason: 'pf 读不到 lab' }] });
  const partial = await ws.call('jobs', { key });
  assert.ok(partial.ok && partial.value && typeof partial.value === 'object' && 'cards' in partial.value);
  assert.deepEqual(partial.value.cards?.map(row => [row.profile, row.project]), [['default', 'polyforge']]);
  assert.deepEqual(partial.value.failures, [{ profile: 'lab', project: 'sandbox', reason: 'pf 读不到 lab' }]);
  mock.cards = () => Response.json({ cards: null, error: '无法读取运行工单。', failures: [{ profile: 'lab', reason: 'pf 没答' }] });
  const failed = await ws.call('jobs', { key });
  assert.ok(failed.ok && failed.value && typeof failed.value === 'object' && 'cards' in failed.value);
  assert.equal(failed.value.cards, null);
  assert.equal(failed.value.error, '无法读取运行工单。');
  assert.deepEqual(failed.value.failures, [{ profile: 'lab', reason: 'pf 没答' }]);
  for (const [response, error] of [
    [() => Response.json({ cards: null, failures: [] }), '无法读取工单列表。'],
    [() => Response.json({ error: 'gateway' }, { status: 503 }), '无法读取工单列表，请检查连接。'],
  ] as const) {
    mock.cards = response;
    const reply = await ws.call('jobs', { key });
    assert.ok(reply.ok && reply.value && typeof reply.value === 'object' && 'cards' in reply.value);
    assert.equal(reply.value.cards, null);
    assert.equal(reply.value.error, error);
    assert.deepEqual(reply.value.failures, []);
  }
  assert.equal((await ws.call('jobs', { key: 'stale' })).ok, false);
});

test('detail pins the Cell and projects the real watch shape', async t => {
  const { ws, connect, calls, mock } = mockStation();
  t.after(() => ws.close());
  const key = await connect();
  assert.deepEqual(await ws.call('jobDetail', { key, profile: 'default', wi }), { ok: true, value: {
    wi, slug: 'work', status: 'running', currentStep: 'build',
    steps: snapshot.steps,
  } });
  assert.equal(calls[0].url.pathname + calls[0].url.search, `/api/polyforge/watch?wi=${wi}&profile=default`);
  for (const other of [{ status: { ...snapshot, wi: 'wi_Other' } }, { status: { ...snapshot, profile: 'lab' } }, { status: { ...snapshot, lockOnly: true } },
    { status: null, error: '无法读取工单运行状态。' }]) {
    mock.detail = () => Response.json(other);
    assert.deepEqual(await ws.call('jobDetail', { key, profile: 'default', wi }), { ok: true, value: null });
  }
});

test('watch gives the lane\'s declared steps and its last 40 events', () => {
  // In the session's shape (@polyforge/contract ContextUsage).
  const context = { usedTokens: 68_600, contextWindow: 272_000, stats: { model: 'gpt-6.1-sol' } };
  const events = Array.from({ length: 41 }, (_, index) => ({ at, kind: 'step_started', step: `s${index}` }));
  const detail = jobDetail({ status: { ...snapshot, context, updatedAt: '2026-11-10T10:00:02Z', events,
    declared_steps: [{ id: 'build', skippable: false }, { id: 'test', skippable: false }, { id: 'merge', skippable: true }] } }, wi, 'lab');
  assert.ok(detail);
  assert.deepEqual(detail.declaredSteps, [{ id: 'build', skippable: false }, { id: 'test', skippable: false }, { id: 'merge', skippable: true }]);
  assert.deepEqual(detail.events, events.slice(1));
  assert.deepEqual(detail.context, context);
  assert.equal(detail.updatedAt, '2026-11-10T10:00:02Z');
  assert.deepEqual(workflowSteps(detail), [...snapshot.steps, { name: 'merge', status: 'pending' }]);
});

test('candidates parse the way pf does: a trailing word of the harness effort set is the effort', () => {
  assert.deepEqual(parseCandidate('claude:claude-opus-5-5:high'), { harness: 'claude', model: 'claude-opus-5-5', effort: 'high' });
  assert.deepEqual(parseCandidate('pi:ollama/llama3:8b'), { harness: 'pi', model: 'ollama/llama3:8b' });
  assert.deepEqual(parseCandidate('pi:ollama/llama3:8b:off'), { harness: 'pi', model: 'ollama/llama3:8b', effort: 'off' });
  for (const value of ['codex:gpt', 'claude:opus:off', 'pi:', 'opus', 'pi:a b']) assert.equal(parseCandidate(value), undefined, value);
});

test('the page reads the shared candidate cases as pf does, and validates the parts the host does', () => {
  const doc = JSON.parse(readFileSync(new URL('../../../conformance/tables/candidate-vectors.json', import.meta.url), 'utf8')) as {
    cases: { input: string; page: { harness: string; model: string; effort: string } | null }[];
    parts: { value: unknown; valid: boolean }[];
  };
  assert.ok(doc.cases.length > 0 && doc.parts.length > 0);
  for (const { input, page } of doc.cases) {
    assert.deepEqual(parseCandidate(input), page ? { harness: page.harness, model: page.model, ...(page.effort ? { effort: page.effort } : {}) } : undefined, input);
  }
  for (const { value, valid } of doc.parts) assert.equal(isCandidateParts(value), valid, JSON.stringify(value));
});

test('a dispatch view is of the ticket asked for, a write answer one that was saved, and a change is validated before it is sent', () => {
  const step = { id: 'merge', skippable: true, canOverrideModels: true, skip: true, effective: ['claude:claude-opus-5-5:high'], source: 'step override' };
  assert.deepEqual(jobDispatchView({ view: { wi, posture: 'running', steps: [step, { id: 'build', skippable: false, canOverrideModels: false,
    status: 'done', modelOverrideReason: 'no next dispatch' }] } }, wi), { wi, posture: 'running', steps: [step,
    { id: 'build', skippable: false, canOverrideModels: false, status: 'done', modelOverrideReason: 'no next dispatch' }] });
  assert.equal(jobDispatchView({ view: { wi: 'wi_Other', posture: 'running', steps: [] } }, wi), null);
  assert.deepEqual(jobDispatchResult({ ok: true, result: { changed: true, posture: 'paused', published: false, note: 'held here', step } }),
    { changed: true, posture: 'paused', published: false, note: 'held here', step });
  assert.equal(jobDispatchResult({ ok: false, error: 'x' }), null);
  assert.deepEqual(jobDispatchChange({ action: 'skip' }), { action: 'skip' });
  const models = [{ harness: 'claude', model: 'claude-opus-5-5', effort: 'max' }];
  assert.deepEqual(jobDispatchChange({ action: 'models', models }), { action: 'models', models });
  for (const change of [{ action: 'tier' }, { action: 'skip', models }, { action: 'models', models: [] },
    { action: 'models', models: [{ harness: 'claude', model: 'opus', effort: 'off' }] }, { action: 'clear-models', by: 'x' }]) {
    assert.throws(() => jobDispatchChange(change), /派发设置参数无效/, JSON.stringify(change));
  }
});

test('dispatch settings travel through the connected workstation with the selected Cell and one validated change', async t => {
  const { ws, connect, calls, mock } = mockStation();
  t.after(() => ws.close());
  const key = await connect();
  const step = { id: 'merge', skippable: true, canOverrideModels: true, skip: true };
  mock.override = (url, init) => init.method === 'POST'
    ? Response.json({ ok: true, result: { changed: true, posture: 'running', published: true, step } })
    : Response.json({ view: { wi: url.searchParams.get('wi'), posture: 'running', steps: [step] } });
  assert.deepEqual(await ws.call('jobDispatch', { key, wi, profile: 'lab' }), { ok: true, value: { wi, posture: 'running', steps: [step] } });
  assert.deepEqual(await ws.call('jobOverride', { key, wi, profile: 'lab', step: 'merge', change: { action: 'skip' } }),
    { ok: true, value: { changed: true, posture: 'running', published: true, step } });
  assert.deepEqual(calls.map(({ url, init }) => [init.method, url.pathname + url.search, init.body]), [
    ['GET', `/api/polyforge/override?wi=${wi}&profile=lab`, undefined],
    ['POST', '/api/polyforge/override', JSON.stringify({ wi, profile: 'lab', step: 'merge', action: 'skip' })],
  ]);
  // The contract's own refusal, before anything is sent.
  assert.equal((await ws.call('jobOverride', { key, wi, profile: 'lab', step: 'merge',
    change: { action: 'skip', by: 'x' } as unknown as JobDispatchChange })).ok, false);
  mock.override = () => Response.json({ ok: false, outcome: 'refused', error: 'DAEMON-409: skip: step merge already started' }, { status: 409 });
  const refused = await ws.call('jobOverride', { key, wi, profile: 'lab', step: 'merge', change: { action: 'skip' } });
  assert.deepEqual(refused, { ok: false, error: 'DAEMON-409: skip: step merge already started', outcome: 'refused' });
  mock.override = () => Response.json({ ok: false, outcome: 'unknown', error: '无法确认派发设置是否已保存，请刷新核对。' }, { status: 502 });
  const unknown = await ws.call('jobOverride', { key, wi, profile: 'lab', step: 'merge', change: { action: 'skip' } });
  assert.ok(!unknown.ok && unknown.outcome !== 'refused');
  assert.match(unknown.error, /无法确认派发设置是否已保存/);
  assert.equal(calls.length, 4);
});

test('no AIHub · 项目 linked is an empty list, not a failure; an unreadable scope still is one', () => {
  assert.deepEqual(jobList({ cards: null, unconfigured: true, failures: [] }), { cards: null, unconfigured: true, failures: [] });
  assert.deepEqual(jobList({ cards: null, error: '无法读取工作空间的 AIHub 配置。', failures: [] }),
    { cards: null, error: '无法读取工作空间的 AIHub 配置。', failures: [] });
});

test('list failures carry reasons', () => {
  const failure = { profile: 'public', project: 'polyforge', reason: 'public·polyforge：pf 返回 DAEMON-503：context deadline exceeded。' };
  assert.deepEqual(jobList({ cards: null, error: '无法读取运行工单。', failures: [failure] }),
    { cards: null, error: '无法读取运行工单。', failures: [failure] });
  assert.deepEqual(listFailure({ reason: 'pf 读不到', detail: 42 }), { reason: 'pf 读不到' });
  assert.equal(listFailure({ detail: '没有原因' }), undefined);
});

test('the 工单 page\'s rows: a work item keeps its lane as bundle, a task its times', { timeout: 10_000 }, () => {
  const item = { id: wi, project: 'sandbox', goal: '目标', status: 'running', profile: 'lab', slug: 'sandbox#7', bundle_name: 'develop',
    currentStep: 'build', childCount: 2, updatedAt: '2026-12-04T19:15:00Z', review: { verdict: 'reject', text: '结论：退回' } };
  assert.deepEqual(workRow(item, false), { id: wi, project: 'sandbox', goal: '目标', status: 'running', profile: 'lab', slug: 'sandbox#7',
    bundle: 'develop', content: undefined, updatedAt: '2026-12-04T19:15:00Z', currentStep: 'build', childCount: 2,
    review: { verdict: 'reject', text: '结论：退回' } });
  const task = workRow({ id: 't1', project: 'sandbox', goal: '收集', status: 'completed', profile: 'lab', summary: '完成', model: 'pi:glm',
    startedAt: '2026-12-04T19:15:00Z', endedAt: '2026-12-04T19:16:09Z', wallMs: 69_400, bundle_name: 'develop' }, true);
  assert.deepEqual([task.bundle, task.slug, task.summary, task.model, task.wallMs], [undefined, undefined, '完成', 'pi:glm', 69_400]);
});

test('a page of the 工单 list: its rows, the next cursor and what could not be read; a page that repeats itself is refused', { timeout: 10_000 }, () => {
  const row = (id: string) => ({ id, project: 'sandbox', goal: 'g', status: 'ready', profile: 'lab', slug: `sandbox#${id.length}` });
  assert.deepEqual(workListing({ items: [row('wi_1'), row('wi_22')], nextCursor: 'c2' }, false).rows.map(found => found.id), ['wi_1', 'wi_22']);
  assert.equal(workListing({ items: [row('wi_1')], nextCursor: 'c2' }, false).next, 'c2');
  const partial = workListing({ items: [row('wi_1')], unavailable: 'lab · sandbox', reason: 'pf 读不到 lab', detail: 'exit 1' }, false);
  assert.deepEqual([partial.unavailable, partial.failure], ['lab · sandbox', { reason: 'pf 读不到 lab', detail: 'exit 1' }]);
  assert.deepEqual(workListing({ tasks: [] }, true), { rows: [] });
  assert.throws(() => workListing({ items: [], nextCursor: 'c1' }, false, 'c1'), /主机返回了无效的列表。/);
  assert.throws(() => workListing({ items: [row('wi_1'), row('wi_1')] }, false), /主机返回了重复的记录标识。/);
  // A later page nothing could read fails with the host's reason.
  assert.throws(() => workListing({ items: [], unavailable: 'lab', reason: 'pf 读不到 lab' }, false, 'c1'), /pf 读不到 lab/);
  assert.throws(() => workListing({ items: [], unavailable: '' }, false, 'c1'), /无法读取更多工单。/);
});

test('a task\'s length: its recorded wall time, else start to end, else start to now while it runs', { timeout: 10_000 }, () => {
  const startedAt = '2026-12-04T19:15:00Z';
  const now = Date.parse('2026-12-04T19:16:00Z');
  assert.equal(taskElapsed({ status: 'completed', wallMs: 69_400, startedAt }, now), 69_400);
  assert.equal(taskElapsed({ status: 'completed', startedAt, endedAt: '2026-12-04T19:15:30Z' }, now), 30_000);
  assert.equal(taskElapsed({ status: 'running', startedAt }, now), 60_000);
  assert.equal(taskElapsed({ status: 'failed', startedAt }, now), undefined);
  assert.equal(taskElapsed({ status: 'running' }, now), undefined);
  assert.deepEqual(['running', 'in_progress', 'completed', 'queued'].map(runningTask), [true, true, false, false]);
});
