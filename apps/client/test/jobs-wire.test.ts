import assert from 'node:assert/strict';
import test from 'node:test';
import {
  jobDetail, jobDispatchChange, jobDispatchResult, jobDispatchView, jobExecution, jobList, jobTranscript, listFailure, parseCandidate, refusalReason,
  runningTask, taskElapsed, taskList, workflowSteps, workListing, workRow,
} from '../src/shared/jobs-wire.ts';
import { PiWeb } from '../src/shared/pi-web.ts';
import { Workstation } from '../src/shared/workstation.ts';

const wi = 'wi_A1';
const askedAt = '2026-11-10T10:00:00.000001Z';
const at = '2026-11-10T10:00:01.000000123Z';
const question = { id: askedAt, question: '  选哪一个？\n', step: 'build', askedAt };
const card = (profile?: string, status = 'needs_input') => ({
  job: { wi, slug: 'work', profile, status }, goal: '目标', currentStep: 'build', progress: { available: false, entries: [] },
});
const snapshot = {
  wi, slug: 'work', workflowStatus: 'running', currentStep: 'build',
  steps: [{ name: 'build', status: 'in_progress', startedAt: askedAt }, { name: 'test', status: 'pending' }],
  pendingQuestion: question,
};
const ack = { kind: 'reply', at, askAt: askedAt, step: 'build', delivered: false, disposition: 'queued' };
const opts = { address: 'https://work.example', auth: 'cookie', password: 'mock' };
const cardResponse = () => Response.json({ pfPresent: true, cards: [card('lab')] });
const detailResponse = () => Response.json({ status: snapshot });

function mockStation() {
  const calls: { url: URL; init: RequestInit }[] = [];
  const mock = {
    calls,
    cards: (): Response | Promise<Response> => cardResponse(),
    running: (): Response | Promise<Response> => Response.json({ running: 2 }),
    detail: (): Response | Promise<Response> => detailResponse(),
    answer: (): Response | Promise<Response> => Response.json({ ok: true, ack }),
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
      case '/api/polyforge/running': return mock.running();
      case '/api/polyforge/watch': return mock.detail();
      case '/api/polyforge/answer': return mock.answer();
      case '/api/polyforge/override': return mock.override(url, init);
      default: throw new Error('Unexpected mock path');
    }
  };
  const ws = new Workstation(address => new PiWeb(address, false, fetchImpl), () => undefined);
  const connect = async () => {
    const reply = await ws.call('connect', opts);
    assert.ok(reply.ok && reply.value && typeof reply.value === 'object' && 'key' in reply.value);
    return reply.value.key;
  };
  return { calls, mock, ws, connect };
}

function submit(key: string, profile = 'lab') {
  return { key, wi, profile, expected: question, text: '- 保留原文\r\n\n  ' };
}

function kind(reply: Awaited<ReturnType<Workstation['call']>>) {
  assert.ok(reply.ok && reply.value && typeof reply.value === 'object' && 'kind' in reply.value);
  return reply.value.kind;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test('cards projects explicit Cells and distinguishes empty, unavailable and ambiguous rows', async t => {
  const { ws, connect, mock } = mockStation();
  t.after(() => ws.close());
  const key = await connect();
  mock.cards = () => Response.json({ pfPresent: true, cards: [card('default'), card('lab')] });
  assert.deepEqual(await ws.call('jobs', { key }), { ok: true, value: { jobs: ['default', 'lab'].map(profile => ({
    ...card(profile).job, goal: '目标', currentStep: 'build',
  })) } });
  mock.cards = () => Response.json({ pfPresent: true, cards: [] });
  assert.deepEqual(await ws.call('jobs', { key }), { ok: true, value: { jobs: [] } });
  const failures = [
    [() => Response.json({ pfPresent: false, cards: null }), /未安装/],
    [() => Response.json({ pfPresent: true, cards: null, error: '无法读取运行工单。' }), /无法读取运行工单/],
    [() => Response.json({ pfPresent: false, cards: null, unavailable: '无法读取运行工单。' }), /无法读取运行工单/],
    [() => Response.json({ pfPresent: true, cards: [], error: '无法读取 lab 的运行工单。' }), /lab/],
    [() => Response.json({ pfPresent: true, cards: {} }), /^无法读取工单列表。$/],
    [() => Response.json({ error: 'gateway' }, { status: 503 }), /请检查连接/],
    [() => Response.json({ pfPresent: true, cards: [card()] }), /AIHub/],
    [() => Response.json({ pfPresent: true, cards: [card('lab'), card('lab')] }), /AIHub/],
  ] as const;
  for (const [response, reason] of failures) {
    mock.cards = response;
    const reply = await ws.call('jobs', { key });
    assert.ok(reply.ok && reply.value && typeof reply.value === 'object' && 'jobs' in reply.value);
    assert.equal(reply.value.jobs, null);
    assert.match(reply.value.reason ?? '', reason);
  }
  mock.cards = () => Response.json({ pfPresent: true, cards: [card(), card('lab')] });
  const partial = await ws.call('jobs', { key });
  assert.ok(partial.ok && partial.value && typeof partial.value === 'object' && 'jobs' in partial.value);
  assert.deepEqual(partial.value.jobs?.map(row => row.profile), ['lab']);
  assert.match(partial.value.reason ?? '', /AIHub/);
  // One Cell unreadable: the others' rows stay, the failure is named.
  mock.cards = () => Response.json({ pfPresent: true, pairs: [], error: '无法读取 lab 的运行工单。',
    cards: [{ ...card('default'), job: { ...card('default').job, project: 'polyforge' } }] });
  const some = await ws.call('jobs', { key });
  assert.ok(some.ok && some.value && typeof some.value === 'object' && 'jobs' in some.value);
  assert.deepEqual(some.value.jobs?.map(row => [row.profile, row.project]), [['default', 'polyforge']]);
  assert.equal(some.value.reason, '无法读取 lab 的运行工单。');
});

test('the running count is one light read; an unreadable count is null, never a guess', async t => {
  const { ws, connect, calls, mock } = mockStation();
  t.after(() => ws.close());
  const key = await connect();
  assert.deepEqual(await ws.call('runningJobs', { key }), { ok: true, value: 2 });
  assert.deepEqual(calls.map(({ url, init }) => [init.method, url.pathname + url.search]), [['GET', '/api/polyforge/running']]);
  for (const response of [() => Response.json({ running: null, error: '无法读取运行工单。' }), () => Response.json({ running: -1 }),
    () => Response.json({ running: 1.5 }), () => new Response('not found', { status: 404 })]) {
    mock.running = response;
    assert.deepEqual(await ws.call('runningJobs', { key }), { ok: true, value: null });
  }
  assert.equal((await ws.call('runningJobs', { key: 'stale' })).ok, false);
});

test('detail pins the Cell and projects the real watch shape', async t => {
  const { ws, connect, calls, mock } = mockStation();
  t.after(() => ws.close());
  const key = await connect();
  assert.deepEqual(await ws.call('jobDetail', { key, profile: 'default', wi }), { ok: true, value: {
    wi, slug: 'work', status: 'running', currentStep: 'build', question,
    steps: [{ name: 'build', status: 'in_progress' }, { name: 'test', status: 'pending' }],
  } });
  assert.equal(calls[0].url.pathname + calls[0].url.search, `/api/polyforge/watch?wi=${wi}&profile=default`);
  mock.detail = () => Response.json({ status: { ...snapshot, wi: 'wi_Other' } });
  assert.deepEqual(await ws.call('jobDetail', { key, profile: 'default', wi }), { ok: true, value: null });
});

test('answer preflights cards and watch, reuses credentials and sends only verbatim owner text with explicit profile', async t => {
  const { ws, connect, calls, mock } = mockStation();
  t.after(() => ws.close());
  const key = await connect();
  for (const profile of ['lab', 'default']) {
    calls.length = 0;
    mock.cards = () => Response.json({ pfPresent: true, cards: [card('lab'), card('default')] });
    const input = submit(key, profile);
    assert.deepEqual(await ws.call('jobAnswer', input), { ok: true, value: { kind: 'ack', ack } });
    assert.deepEqual(calls.map(({ url, init }) => [init.method, url.pathname + url.search]), [
      ['GET', '/api/polyforge/cards'], ['GET', `/api/polyforge/watch?wi=${wi}&profile=${profile}`], ['POST', '/api/polyforge/answer'],
    ]);
    for (const { init } of calls) {
      assert.equal(init.redirect, 'error');
      assert.equal(init.credentials, 'omit');
      assert.equal(new Headers(init.headers).get('cookie'), 'pi_web_session=mock.token');
    }
    assert.equal(new Headers(calls[2].init.headers).get('content-type'), 'application/json');
    assert.deepEqual(JSON.parse(String(calls[2].init.body)), { wi, profile, text: input.text });
  }
});

test('invalid inputs and stale connection keys cause no network requests', async t => {
  const { ws, connect, calls } = mockStation();
  t.after(() => ws.close());
  const key = await connect();
  for (const patch of [
    { wi: 'my-slug' }, { wi: `${wi}\n` }, { wi: 'wi_A?profile=lab' }, { wi: `wi_${'A'.repeat(65)}` },
    { profile: 'Default' }, { profile: 'lab/other' }, { profile: undefined }, { profile: 'a'.repeat(33) },
    { text: ' ' }, { text: 'text\0text' }, { text: 'text\u001b' }, { text: '字'.repeat(16_001) },
    { expected: { ...question, id: '' } }, { expected: { ...question, id: 'id bad' } },
    { expected: { ...question, askedAt: 1 } },
  ]) assert.equal(kind(await ws.call('jobAnswer', { ...submit(key), ...patch })), 'refused');
  assert.equal(kind(await ws.call('jobAnswer', submit('stale'))), 'refused');
  assert.deepEqual(await ws.call('jobDetail', { key, wi: '../x', profile: 'lab' }), { ok: true, value: null });
  assert.deepEqual(calls, []);
});

test('preflight blocks outdated questions, ended work, missing profile and malformed reads before any write', async t => {
  const { ws, connect, calls, mock } = mockStation();
  t.after(() => ws.close());
  const key = await connect();
  for (const patch of [
    { pendingQuestion: { ...question, id: 'new-id' } },
    { pendingQuestion: { ...question, question: question.question.trim() } },
    { pendingQuestion: { ...question, step: 'test' } },
    { pendingQuestion: { ...question, askedAt: '2026-11-11T10:00:00Z' } },
    { pendingQuestion: { id: question.id, question: question.question } },
    { pendingQuestion: undefined }, { workflowStatus: 'completed' }, { currentStep: 'test' },
  ]) {
    mock.detail = () => Response.json({ status: { ...snapshot, ...patch } });
    assert.equal(kind(await ws.call('jobAnswer', submit(key))), 'changed');
  }
  for (const response of [
    () => Response.json({ status: { ...snapshot, pendingQuestion: { question: question.question } } }),
    () => Response.json({ status: { ...snapshot, steps: ['build'] } }),
    () => Response.json({ status: { ...snapshot, profile: 'default' } }),
    () => Response.json({ status: snapshot, error: 'inconsistent response' }),
    () => Response.json({ status: null, error: 'unavailable' }),
    () => new Response('{', { headers: { 'content-type': 'application/json' } }),
    () => new Response('login required', { status: 401 }),
  ]) {
    mock.detail = response;
    assert.equal(kind(await ws.call('jobAnswer', submit(key))), 'refused');
  }
  mock.detail = detailResponse;
  mock.cards = () => Response.json({ pfPresent: true, cards: [card()] });
  assert.equal(kind(await ws.call('jobAnswer', submit(key, 'default'))), 'refused');
  mock.cards = () => Response.json({ pfPresent: true, cards: [card('default'), card('lab', 'wrapped')] });
  assert.equal(kind(await ws.call('jobAnswer', submit(key, 'lab'))), 'changed');
  assert.ok(calls.every(call => call.init.method === 'GET'));
});

test('recorded message ack remains an ack even if the current step changed after preflight', async t => {
  const { ws, connect, mock } = mockStation();
  t.after(() => ws.close());
  const key = await connect();
  const messageAck = { kind: 'message', at, delivered: false, disposition: 'wake', step: 'test' };
  mock.answer = () => Response.json({ ok: true, ack: messageAck });
  assert.deepEqual(await ws.call('jobAnswer', submit(key)), { ok: true, value: { kind: 'ack', ack: messageAck } });
});

test('an answer is refused only when the workstation marks outcome refused; anything else stays unknown', async t => {
  const { ws, connect, mock } = mockStation();
  t.after(() => ws.close());
  const key = await connect();
  for (const [status, error] of [
    [409, 'DAEMON-409: the park’s agent cannot start (nothing was recorded)'],
    [403, '工单所属项目不属于此工作空间。'],
    [404, '未找到此工单。'],
  ] as const) {
    mock.answer = () => Response.json({ ok: false, outcome: 'refused', error }, { status });
    assert.deepEqual(await ws.call('jobAnswer', submit(key)), { ok: true, value: { kind: 'refused', message: error } }, String(status));
  }
  for (const response of [
    () => { throw new DOMException('mock post timed out', 'TimeoutError'); },
    () => new Response('{', { headers: { 'content-type': 'application/json' } }),
    () => Response.json({ ok: true, ack: { kind: 'message', delivered: false } }),
    () => Response.json({ ok: true, ack: { ...ack, delivered: 'no' } }),
    // A familiar refusal text without the workstation's outcome is not proof that nothing was recorded.
    () => Response.json({ ok: false, error: 'DAEMON-409: the park’s agent cannot start', reason: 'WAKE_CANNOT_START' }, { status: 409 }),
    () => Response.json({ ok: false, error: 'Forbidden' }, { status: 403 }),
    () => Response.json({ ok: false, outcome: 'unknown', error: '无法确认工单答复是否已记录。' }, { status: 502 }),
    () => Response.json({ ok: false, outcome: 'refused', error: '' }, { status: 409 }),
  ]) {
    mock.answer = response;
    assert.equal(kind(await ws.call('jobAnswer', submit(key))), 'unknown');
  }
});

test('a refusal carries the short Chinese reason it ends with; English-only or long text carries none', () => {
  assert.equal(refusalReason('DAEMON-409: execution is disabled on this Cell: 当前 AIHub 禁用了运行。'), '当前 AIHub 禁用了运行。');
  assert.equal(refusalReason(`answer: ${wi} is parked blocked; opening its door was refused, so nothing was recorded:\nCORE-403: 当前身份无权恢复工单。`),
    '当前身份无权恢复工单。');
  assert.equal(refusalReason(`DAEMON-409: no live driver for work item ${wi}: 当前没有运行步骤。`), '当前没有运行步骤。');
  assert.equal(refusalReason(' 已有工单答复正在处理，请等待并刷新工单。\n'), '已有工单答复正在处理，请等待并刷新工单。');
  assert.equal(refusalReason('DAEMON-404: work item is not running on this daemon'), undefined);
  assert.equal(refusalReason('DAEMON-409: driver: the workflow is done; no step agent to talk to'), undefined);
  assert.equal(refusalReason(`CORE-409: ${'一二三四五六七八九十'.repeat(4)}`), '一二三四五六七八九十'.repeat(4));
  assert.equal(refusalReason(`CORE-409: ${'一二三四五六七八九十'.repeat(4)}。`), undefined);
});

test('disconnect and reconnect during preflight prevents the old POST', async t => {
  const { ws, connect, calls, mock } = mockStation();
  t.after(() => ws.close());
  const key = await connect();
  const started = deferred<void>();
  const watch = deferred<Response>();
  mock.detail = () => { started.resolve(); return watch.promise; };
  const old = ws.call('jobAnswer', submit(key));
  await started.promise;
  const nextKey = await connect();
  assert.notEqual(nextKey, key);
  watch.resolve(detailResponse());
  assert.equal(kind(await old), 'refused');
  assert.ok(calls.every(call => call.init.method === 'GET'));
  mock.detail = detailResponse;
  assert.equal(kind(await ws.call('jobAnswer', submit(nextKey))), 'ack');
});

test('the in-flight guard prevents parallel POSTs to the same Cell/WI', async t => {
  const { ws, connect, calls, mock } = mockStation();
  t.after(() => ws.close());
  const key = await connect();
  const started = deferred<void>();
  const post = deferred<Response>();
  mock.answer = () => { started.resolve(); return post.promise; };
  const first = ws.call('jobAnswer', submit(key));
  await started.promise;
  assert.equal(kind(await ws.call('jobAnswer', submit(key))), 'refused');
  assert.equal(calls.filter(call => call.init.method === 'POST').length, 1);
  post.resolve(Response.json({ ok: true, ack }));
  assert.equal(kind(await first), 'ack');
});

test('cards and watch carry the running step, open question, in-flight model and context usage', () => {
  // A step's context use in the session's shape (@polyforge/shared ContextUsage).
  const context = { usedTokens: 68_600, contextWindow: 272_000, stats: { model: 'gpt-6.1-sol' } };
  assert.deepEqual(jobList({ pfPresent: true, cards: [{ ...card('lab'), question: '选哪一个？', model: 'pi:gpt-6.1-sol:high',
    context: { ...context, asOf: 'ignored' } }] }).jobs, [
    { wi, slug: 'work', profile: 'lab', status: 'needs_input', goal: '目标', currentStep: 'build', question: '选哪一个？',
      model: 'pi:gpt-6.1-sol:high', context },
  ]);
  // Unreadable display facts are dropped; the card stays.
  assert.deepEqual(jobList({ pfPresent: true, cards: [{ ...card('lab'), question: 'a\nb', model: 7, context: { usedTokens: -1 } }] }).jobs,
    [{ wi, slug: 'work', profile: 'lab', status: 'needs_input', goal: '目标', currentStep: 'build' }]);
  const receipt = { step: 'build', askedAt, recordedAt: at, deliveredAt: at };
  const detail = jobDetail({ status: { ...snapshot, context, updatedAt: '2026-11-10T10:00:02Z',
    declared_steps: [{ id: 'build', skippable: false }, { id: 'test' }, { id: 'merge', skippable: true }, { id: 7 }],
    events: [{ at, kind: 'step_started', step: 'build' }, { at: 'later', kind: 'x' }],
    replyReceipts: [receipt, { step: 'build', askedAt: 'bad', recordedAt: at }] } }, wi, 'lab');
  assert.ok(detail);
  assert.deepEqual(detail.declaredSteps, [{ id: 'build', skippable: false }, { id: 'test', skippable: false }, { id: 'merge', skippable: true }]);
  assert.deepEqual(detail.events, [{ at, kind: 'step_started', step: 'build' }]);
  assert.deepEqual(detail.replyReceipts, [receipt]);
  assert.deepEqual(detail.context, context);
  assert.equal(detail.updatedAt, '2026-11-10T10:00:02Z');
  assert.deepEqual(workflowSteps(detail), [{ name: 'build', status: 'in_progress' }, { name: 'test', status: 'pending' }, { name: 'merge', status: 'pending' }]);
});

test('candidates parse the way pf does: a trailing word of the harness effort set is the effort', () => {
  assert.deepEqual(parseCandidate('claude:claude-opus-5-5:high'), { harness: 'claude', model: 'claude-opus-5-5', effort: 'high' });
  assert.deepEqual(parseCandidate('pi:ollama/llama3:8b'), { harness: 'pi', model: 'ollama/llama3:8b' });
  assert.deepEqual(parseCandidate('pi:ollama/llama3:8b:off'), { harness: 'pi', model: 'ollama/llama3:8b', effort: 'off' });
  for (const value of ['codex:gpt', 'claude:opus:off', 'pi:', 'opus', 'pi:a b']) assert.equal(parseCandidate(value), undefined, value);
});

test('dispatch view, write answer and change are validated before they reach the editor or the workstation', () => {
  const step = { id: 'merge', skippable: true, canOverrideModels: true, skip: true, effective: ['claude:claude-opus-5-5:high'], source: 'step override' };
  assert.deepEqual(jobDispatchView({ view: { wi, posture: 'running', steps: [step, { id: 'build', skippable: false, canOverrideModels: false,
    status: 'done', modelOverrideReason: 'no next dispatch' }] } }, wi), { wi, posture: 'running', steps: [step,
    { id: 'build', skippable: false, canOverrideModels: false, status: 'done', modelOverrideReason: 'no next dispatch' }] });
  assert.equal(jobDispatchView({ view: { wi: 'wi_Other', posture: 'running', steps: [] } }, wi), null);
  assert.equal(jobDispatchView({ view: { wi, posture: 'running', steps: [{ id: '--help' }] } }, wi), null);
  assert.deepEqual(jobDispatchResult({ ok: true, result: { changed: true, posture: 'paused', published: false, note: 'held here', step } }),
    { changed: true, posture: 'paused', published: false, note: 'held here', step });
  assert.equal(jobDispatchResult({ ok: true, result: { changed: true, posture: 'running' } }), null);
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
  for (const input of [{ key, wi, profile: 'lab', step: '--help', change: { action: 'skip' } },
    { key, wi, profile: 'lab', step: 'merge', change: { action: 'skip', by: 'x' } }]) {
    const reply = await ws.call('jobOverride', input);
    assert.equal(reply.ok, false);
  }
  mock.override = () => Response.json({ ok: false, outcome: 'refused', error: 'DAEMON-409: skip: step merge already started' }, { status: 409 });
  const refused = await ws.call('jobOverride', { key, wi, profile: 'lab', step: 'merge', change: { action: 'skip' } });
  assert.deepEqual(refused, { ok: false, error: 'DAEMON-409: skip: step merge already started', outcome: 'refused' });
  mock.override = () => Response.json({ ok: false, outcome: 'unknown', error: '无法确认派发设置是否已保存，请刷新核对。' }, { status: 502 });
  const unknown = await ws.call('jobOverride', { key, wi, profile: 'lab', step: 'merge', change: { action: 'skip' } });
  assert.ok(!unknown.ok && unknown.outcome !== 'refused');
  assert.match(unknown.error, /无法确认派发设置是否已保存/);
  assert.equal(calls.length, 4);
});

test('transcript pages keep the pf timeline, skip unreadable entries and name why a transcript is unavailable', () => {
  const page = {
    work_item: 'wi_A1', slug: 'polyforge#287',
    dispatches: [
      { spawn: 1, step: 'build', round: 1, harness: 'pi', started_at: '2026-11-30T10:00:00.12Z' },
      { spawn: 3, step: 'build', round: 2, harness: 'pi', resume: true, started_at: '2026-11-30T10:31:00.7Z', running: true },
      { spawn: 2, step: 'review', harness: 'claude', missing: true },
    ],
    selection: { step: 'build', round: 2, spawns: [3] },
    entries: [
      { seq: 1, spawn: 3, at: '2026-11-30T10:31:00.912Z', role: 'user', kind: 'text', text: '# This dispatch', truncated: true, full_chars: 9120 },
      { seq: 2, spawn: 3, role: 'assistant', kind: 'thinking', text: 'The review failed' },
      { seq: 3, spawn: 3, role: 'assistant', kind: 'tool_call', tool: 'bash', tool_call_id: 'call_1', input: '{"command":"go test"}' },
      { seq: 4, spawn: 3, role: 'tool', kind: 'tool_result', tool: 'bash', tool_call_id: 'call_1', text: '--- FAIL', is_error: true },
      { seq: 5, spawn: 3, role: 'robot', kind: 'text', text: 'unknown role' },
    ],
    total: 5, after: 0, next_after: 5, more: false,
  };
  const read = jobTranscript({ transcript: page }, 'wi_A1');
  assert.ok(read?.page);
  assert.deepEqual(read.page.dispatches.map(row => [row.spawn, row.round, row.running, row.missing]),
    [[1, 1, undefined, undefined], [3, 2, true, undefined], [2, undefined, undefined, true]]);
  assert.deepEqual(read.page.selection, { step: 'build', round: 2, spawns: [3] });
  assert.deepEqual(read.page.entries.map(entry => [entry.seq, entry.kind]), [[1, 'text'], [2, 'thinking'], [3, 'tool_call'], [4, 'tool_result']]);
  assert.deepEqual(read.page.entries[0], { seq: 1, spawn: 3, role: 'user', kind: 'text', at: '2026-11-30T10:31:00.912Z',
    text: '# This dispatch', truncated: true, fullChars: 9120 });
  assert.deepEqual(read.page.entries[2], { seq: 3, spawn: 3, role: 'assistant', kind: 'tool_call', tool: 'bash', toolCallId: 'call_1',
    input: '{"command":"go test"}' });
  assert.equal(read.page.entries[3].isError, true);
  assert.equal(read.page.nextAfter, 5);
  assert.equal(read.page.more, false);

  // Another work item's page, a broken cursor or a dispatch without its step is no page at all.
  assert.equal(jobTranscript({ transcript: { ...page, work_item: 'wi_B2' } }, 'wi_A1'), null);
  assert.equal(jobTranscript({ transcript: { ...page, next_after: -1 } }, 'wi_A1'), null);
  assert.equal(jobTranscript({ transcript: { ...page, dispatches: [{ spawn: 1, harness: 'pi' }] } }, 'wi_A1'), null);
  assert.equal(jobTranscript({ transcript: { ...page, selection: { spawns: ['3'] } } }, 'wi_A1'), null);
  // A dispatch journaled without a round is selected by its spawn alone.
  assert.deepEqual(jobTranscript({ transcript: { ...page, selection: { spawn: 2, spawns: [2] } } }, 'wi_A1')?.page?.selection, { spawn: 2, spawns: [2] });
  assert.equal(jobTranscript({}, 'wi_A1'), null);

  assert.deepEqual(jobTranscript({ transcript: null, unavailable: '本机无此工单的步骤记录' }, 'wi_A1'), { unavailable: '本机无此工单的步骤记录' });
  assert.equal(jobTranscript({ transcript: null }, 'wi_A1'), null);
  assert.equal(jobTranscript({ transcript: null, unavailable: '' }, 'wi_A1'), null);
});

test('the side panel task list keeps rows that name their Cell, hides the rest and reports unread Cells', () => {
  const task = { id: 'task_01', profile: 'public', project: 'polyforge', status: 'running', goal: '核对范围',
    summary: '进行中', model: 'claude:claude-opus-5-5:high', startedAt: '2026-12-01T09:00:00Z', wallMs: 1_500 };
  assert.deepEqual(taskList({ tasks: [task], pairs: [] }), { tasks: [task] });
  assert.deepEqual(taskList({ tasks: [{ ...task, startedAt: 'yesterday', wallMs: -1, summary: '' }] }), {
    tasks: [{ id: 'task_01', profile: 'public', project: 'polyforge', status: 'running', goal: '核对范围', model: 'claude:claude-opus-5-5:high' }],
  });
  // Without a Cell, or twice the same id in one Cell, a row is hidden and the reason says so.
  assert.deepEqual(taskList({ tasks: [{ ...task, profile: 'Bad Cell' }, task, task, { ...task, id: 'task_02' }] }), {
    tasks: [{ ...task, id: 'task_02' }], reason: '部分任务的 AIHub 或编号无法确认，已隐藏。',
  });
  assert.deepEqual(taskList({ tasks: [task], unavailable: '无法读取 lab 的任务。' }), { tasks: [task], reason: '无法读取 lab 的任务。' });
  assert.deepEqual(taskList({ tasks: [], unavailable: '无法读取任务。' }), { tasks: null, reason: '无法读取任务。' });
  assert.deepEqual(taskList({ error: 'boom' }), { tasks: null, reason: 'boom' });
  assert.deepEqual(taskList({}), { tasks: null, reason: '无法读取任务列表。' });
});

test('no AIHub · 项目 linked is an empty list, not a failure; an unreadable scope still is one', () => {
  const unconfigured = { pairs: [], unavailable: '工作空间未配置 AIHub · 项目。', unconfigured: true };
  assert.deepEqual(jobList({ pfPresent: null, cards: null, ...unconfigured }), { jobs: [], unconfigured: true });
  assert.deepEqual(taskList({ tasks: [], ...unconfigured }), { tasks: [], unconfigured: true });
  const unreadable = { pairs: [], unavailable: '无法读取工作空间的 AIHub 配置。' };
  assert.deepEqual(jobList({ pfPresent: null, cards: null, ...unreadable }), { jobs: null, reason: unreadable.unavailable });
  assert.deepEqual(taskList({ tasks: [], ...unreadable }), { tasks: null, reason: unreadable.unavailable });
  // Only the host's flag counts: a lookalike value is the failure it says.
  assert.deepEqual(jobList({ pfPresent: null, cards: null, ...unconfigured, unconfigured: 'yes' }), { jobs: null, reason: unconfigured.unavailable });
});

test('a list the host could not read carries the host\'s reason and detail to copy; a malformed one is dropped', () => {
  const failure = { reason: 'public：pf 返回 DAEMON-503：context deadline exceeded。',
    detail: 'public\n步骤：读取运行状态\n命令：pf --profile public --json ops status\n退出码：1\n--- pf 输出末尾 ---\ntoken=***' };
  assert.deepEqual(jobList({ pfPresent: true, cards: null, error: '无法读取运行工单。', ...failure }),
    { jobs: null, reason: '无法读取运行工单。', failure });
  assert.deepEqual(jobList({ pfPresent: false, cards: null, unavailable: '无法读取运行工单。', reason: 'public：pf 无法启动（未安装或不可执行）。' }),
    { jobs: null, reason: '无法读取运行工单。', failure: { reason: 'public：pf 无法启动（未安装或不可执行）。' } });
  const task = { id: 'task_01', profile: 'public', project: 'polyforge', status: 'running', goal: '核对范围' };
  assert.deepEqual(taskList({ tasks: [task], unavailable: '无法读取 lab 的任务。', ...failure }),
    { tasks: [task], reason: '无法读取 lab 的任务。', failure });
  assert.deepEqual(taskList({ tasks: [], unavailable: '无法读取任务。', ...failure }), { tasks: null, reason: '无法读取任务。', failure });
  // A reason without the failure it explains, a reason over several lines, a detail that is no text.
  assert.deepEqual(jobList({ pfPresent: true, cards: [], ...failure }), { jobs: [] });
  assert.deepEqual(taskList({ tasks: [], unavailable: '无法读取任务。', reason: '两\n行', detail: 'x' }), { tasks: null, reason: '无法读取任务。' });
  assert.deepEqual(listFailure({ reason: failure.reason, detail: 42 }), { reason: failure.reason });
  assert.equal(listFailure({ detail: failure.detail }), undefined);
});

test('the 工单 page\'s rows: a work item keeps its lane as bundle, a task its times; a row that does not name itself is refused', { timeout: 10_000 }, () => {
  const item = { id: wi, project: 'sandbox', goal: '目标', status: 'running', profile: 'lab', slug: 'sandbox#7', bundle_name: 'develop',
    currentStep: 'build', awaiting: true, childCount: 2, updatedAt: '2026-12-04T19:15:00Z', model: 'pi:glm', startedAt: '2026-12-04T19:15:00Z' };
  assert.deepEqual(workRow(item, false), { id: wi, project: 'sandbox', goal: '目标', status: 'running', profile: 'lab', slug: 'sandbox#7',
    bundle: 'develop', summary: undefined, content: undefined, updatedAt: '2026-12-04T19:15:00Z', currentStep: 'build', model: undefined,
    startedAt: undefined, endedAt: undefined, wallMs: undefined, awaiting: true, childCount: 2 });
  const task = workRow({ id: 't1', project: 'sandbox', goal: '收集', status: 'completed', profile: 'lab', summary: '完成', model: 'pi:glm',
    startedAt: '2026-12-04T19:15:00Z', endedAt: '2026-12-04T19:16:09Z', wallMs: 69_400, bundle_name: 'develop', awaiting: true }, true);
  assert.deepEqual([task.bundle, task.slug, task.awaiting, task.summary, task.model, task.wallMs], [undefined, undefined, undefined, '完成', 'pi:glm', 69_400]);
  for (const bad of [{ ...item, id: '..' }, { ...item, slug: ' ' }, { ...item, profile: 'Lab' }, { ...item, project: '' }, { ...item, status: 1 }, null]) {
    assert.throws(() => workRow(bad, false), /主机返回了无效的记录。/);
  }
});

test('a work item\'s detail carries its run notes as the host sent them, or why they could not be read; a note that does not read is left out', { timeout: 10_000 }, () => {
  const item = { id: wi, project: 'sandbox', goal: '目标', status: 'running', profile: 'lab', slug: 'sandbox#7' };
  const note = { id: 'win_a', kind: 'decision', state: 'pending', title: '选了保守做法', body: '理由', evidence: 'go test 0', step: 'build', round: 2,
    notedAt: '2026-12-04T19:15:00Z', markReason: '要人定', resolutionReason: '同意', followupWi: 'wi_F1', deferMilestone: 'rc.3', deferWi: 'wi_D1' };
  const bare = { id: 'win_b', kind: 'risk', state: 'open', title: '注意并发', notedAt: '2026-12-04T19:16:00Z' };
  const read = workRow({ ...item, notes: [note, bare, { ...note, id: 'x' }, { ...note, kind: 'gossip' }, { ...note, notedAt: 'soon' }, { ...note, title: '' },
    { ...note, round: -1, id: 'win_c' }, 'x'] }, false);
  const { round: _round, ...unrounded } = note;
  assert.deepEqual(read.notes, [note, bare, { ...unrounded, id: 'win_c' }]);
  assert.equal(read.notesError, undefined);
  assert.equal('notes' in workRow({ ...item, notes: [] }, false), false);
  assert.equal(workRow({ ...item, notesError: '无法读取此工单的运行记录。' }, false).notesError, '无法读取此工单的运行记录。');
  // A task has no run notes.
  assert.equal(workRow({ ...item, notes: [note], notesError: 'x' }, true).notes, undefined);
});

test('a page of the 工单 list: its rows, the next cursor and what could not be read; a malformed page is refused', { timeout: 10_000 }, () => {
  const row = (id: string) => ({ id, project: 'sandbox', goal: 'g', status: 'queued', profile: 'lab', slug: `sandbox#${id.length}` });
  assert.deepEqual(workListing({ items: [row('wi_1'), row('wi_22')], nextCursor: 'c2' }, false).rows.map(found => found.id), ['wi_1', 'wi_22']);
  assert.equal(workListing({ items: [row('wi_1')], nextCursor: 'c2' }, false).next, 'c2');
  const partial = workListing({ items: [row('wi_1')], unavailable: 'lab · sandbox', reason: 'pf 读不到 lab', detail: 'exit 1' }, false);
  assert.deepEqual([partial.unavailable, partial.failure], ['lab · sandbox', { reason: 'pf 读不到 lab', detail: 'exit 1' }]);
  assert.deepEqual(workListing({ tasks: [] }, true), { rows: [] });
  assert.throws(() => workListing({ tasks: [] }, false), /主机返回了无效的列表。/);
  assert.throws(() => workListing({ items: [], nextCursor: 'c1' }, false, 'c1'), /主机返回了无效的列表。/);
  assert.throws(() => workListing({ items: [row('wi_1'), row('wi_1')] }, false), /主机返回了重复的记录标识。/);
  // A later page nothing could read is no page: it fails with the host's reason.
  assert.throws(() => workListing({ items: [], unavailable: 'lab', reason: 'pf 读不到 lab' }, false, 'c1'), /pf 读不到 lab/);
  assert.throws(() => workListing({ items: [], unavailable: '' }, false, 'c1'), /无法读取更多工单。/);
});

test('a work item\'s execution: its steps, why there are none here, or why the host could not read them', { timeout: 10_000 }, () => {
  const read = jobExecution({ status: snapshot }, wi, 'lab');
  assert.deepEqual([read?.watch?.wi, read?.watch?.reportedSlug, read?.watch?.steps.length], [wi, 'work', 2]);
  // pf's status without a slug: the page's own wi stands in, and no slug is reported.
  const { slug: _slug, ...bare } = snapshot;
  assert.deepEqual([jobExecution({ status: bare }, wi, 'lab')?.watch?.slug, jobExecution({ status: bare }, wi, 'lab')?.watch?.reportedSlug], [wi, undefined]);
  assert.deepEqual(jobExecution({ status: null, note: '在另一台机器上执行' }, wi, 'lab'), { note: '在另一台机器上执行' });
  assert.deepEqual(jobExecution({ status: null }, wi, 'lab'), { note: '暂无执行步骤' });
  assert.deepEqual(jobExecution({ status: null, error: '读不到', reason: 'pf watch 失败', detail: 'exit 2' }, wi, 'lab'),
    { failed: '读不到', failure: { reason: 'pf watch 失败', detail: 'exit 2' } });
  assert.equal(jobExecution({ status: { ...snapshot, wi: 'wi_other' } }, wi, 'lab'), null);
  assert.equal(jobExecution({ status: snapshot }, null, 'lab'), null);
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
