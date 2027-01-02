// carries: packages/ui/src/execution/run-steps.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LaneStep } from '@polyforge/contract';
import { budgetToMs, stateIcon, stateText, stepWord, runSteps, turnRounds, type RunStepsInput } from '../src/execution/run-steps.ts';
import { causeWords } from '../src/session/ticket-input.ts';
import { startedStates } from '../src/session/started-session.ts';
import { runStatusText } from '../src/workitem/dashboard/board.ts';

type LedgerEntry = RunStepsInput['ledger'][number];
type Change = LedgerEntry['change'];
type Options = { max_rework?: number; steps?: LaneStep[]; skip?: string[]; woken?: RunStepsInput['woken']; quota?: RunStepsInput['quota'] };
const steps: LaneStep[] = [
  { id: 'build', run: 'session', budget: '60m' },
  { id: 'review', run: 'session', budget: '30m' },
  { id: 'verify', run: 'session' },
];
const t = (hms: string) => `2026-12-23T${hms}Z`;
const start = (session: string, step: string, model?: string): Change =>
  ({ kind: 'step.started', session, step, ...(model === undefined ? {} : { model }) });
const end = (session: string): Change => ({ kind: 'step.handed_off', session });
const trace = (rows: [string, Change][], options: Options = {}): LedgerEntry[] => [
  { seq: 1, at: t('09:59:00'), change: { kind: 'run.opened', lane: { project: 'polyforge',
    header: { lane: 'develop', ...(options.max_rework === undefined ? {} : { max_rework: options.max_rework }), steps: options.steps ?? steps } },
  settings: {} } },
  ...rows.map(([hms, change], index) => ({ seq: index + 2, at: t(hms), change })),
];
const viewOf = (rows: [string, Change][], now: string, options: Options = {}) =>
  runSteps({ header: { steps: options.steps ?? steps }, ledger: trace(rows, options), now: Date.parse(t(now)), ...(options.skip ? { skip: options.skip } : {}), woken: options.woken, quota: options.quota });

test('a reworked step runs its second round while the later steps that ran wait for theirs', () => {
  const view = viewOf([
    ['10:00:00', start('s1', 'build', 'claude:claude-opus-5-5:high')],
    ['10:30:00', end('s1')],
    ['10:30:00', start('s2', 'review', 'pi:zai/glm-5.3:medium')],
    ['10:40:00', end('s2')],
    ['10:40:00', { kind: 'decision', action: 'rework', target: 'build', why: '3 个阻断问题', evidence: ['review.md'] }],
    ['10:41:00', start('s3', 'build', 'claude:claude-opus-5-5:high')],
  ], '10:51:00');
  const [build, review, verify] = view.steps;
  assert.deepEqual([build!.state, build!.durationMs, build!.reworks, build!.round, build!.model],
    ['running', 10 * 60_000, 1, 2, 'claude:claude-opus-5-5:high']);
  assert.deepEqual(build!.sessions.map(row => [row.session, row.round]), [['s1', 1], ['s3', 2]]);
  assert.deepEqual([review!.state, review!.sessions.length, verify!.state, view.defaultStep, view.running],
    ['pending', 1, 'pending', 'build', 'build']);
  assert.deepEqual([build, review, verify].map(row => [row!.round, stepWord(row!)]), [[2, undefined], [2, '等第 2 轮'], [1, undefined]]);
});

test('an unstarted step is skipped when configured or when a later step has started', () => {
  const configured = viewOf([['10:00:00', start('s1', 'build')]], '10:01:00', { skip: ['verify'] });
  assert.deepEqual([configured.steps[2]!.state, configured.steps[2]!.skipped, configured.steps[1]!.state], ['skipped', true, 'pending']);
  assert.equal(viewOf([['10:00:00', start('s1', 'build')]], '10:01:00', { skip: ['build'] }).steps[0]!.state, 'running');
  const jumped = viewOf([
    ['10:00:00', start('s1', 'build')],
    ['10:01:00', end('s1')],
    ['10:01:00', { kind: 'decision', action: 'next', target: 'verify', why: '跳过审查' }],
    ['10:02:00', start('s2', 'verify')],
  ], '10:03:00');
  assert.deepEqual([jumped.steps[1]!.state, jumped.steps[0]!.state], ['skipped', 'done']);
});

test('a step without a recorded model leaves the value absent for the caller to word as 模型未知', () => {
  const view = viewOf([['10:00:00', start('s1', 'build')]], '10:01:00');
  assert.deepEqual([view.steps[0]!.state, view.steps[0]!.model], ['running', undefined]);
});

test('a rework stopped at the rework limit is not counted', () => {
  const view = viewOf([
    ['10:00:00', start('s1', 'build')],
    ['10:01:00', end('s1')],
    ['10:01:00', { kind: 'decision', action: 'rework', target: 'build', why: '第一轮返工' }],
    ['10:02:00', start('s2', 'build')],
    ['10:03:00', end('s2')],
    ['10:03:00', { kind: 'decision', action: 'rework', target: 'build', why: '已到上限' }],
  ], '10:04:00', { max_rework: 1 });
  assert.deepEqual([view.steps[0]!.reworks, view.steps[0]!.round, view.status, view.awaiting], [1, 2, 'needs_owner', 'owner']);
});

test('an empty ledger selects the first step', () => {
  const view = runSteps({ header: { steps }, ledger: [], now: Date.parse(t('10:00:00')) });
  assert.deepEqual([view.defaultStep, view.current, view.running], ['build', undefined, undefined]);
  assert.deepEqual(view.steps.map(row => [row.id, row.state, row.round, row.reworks]),
    [['build', 'pending', 1, 0], ['review', 'pending', 1, 0], ['verify', 'pending', 1, 0]]);
  assert.equal(runSteps({ header: { steps }, ledger: trace([]), now: Date.parse(t('10:00:00')) }).defaultStep, 'build');
});

test('a pause by the owner is told apart from a run that stopped to ask', () => {
  const view = viewOf([
    ['10:00:00', start('s1', 'build')],
    ['10:00:30', end('s1')],
    ['10:01:00', { kind: 'decision', action: 'park', why: '要你定' }],
    ['10:02:00', { kind: 'decision', action: 'park', why: '先停一下', held: true }],
  ], '10:03:00');
  assert.deepEqual(view.whole.map(row => [row.why, row.held]), [['要你定', undefined], ['先停一下', true]]);
  const old = viewOf([['10:00:00', { kind: 'decision', action: 'park', why: 'owner 暂停' }]], '10:01:00');
  assert.equal(old.whole[0]!.held, true);
});

test('whole-ticket decisions stay out of steps, including a targeted park', () => {
  for (const action of ['accept', 'done', 'fail', 'park'] as const) {
    const view = viewOf([
      ['10:00:00', start('s1', 'build')],
      ['10:01:00', end('s1')],
      ['10:01:00', { kind: 'decision', action, why: '整票决定', ...(action === 'park' ? { target: 'build' } : {}) }],
    ], '10:02:00');
    assert.deepEqual(view.whole.map(row => [row.action, row.target]), [[action, action === 'park' ? 'build' : undefined]]);
    assert.ok(view.steps.every(row => row.decisions.length === 0));
  }
});

test('a rework shows its reason, evidence and quoted owner words on the step it goes back to', () => {
  const view = viewOf([
    ['10:00:00', start('s1', 'build')],
    ['10:01:00', end('s1')],
    ['10:01:00', { kind: 'decision', action: 'accept', why: '送验' }],
    ['10:02:00', { kind: 'decision', action: 'rework', target: 'build', why: '缺证据', evidence: ['report.txt'], perOwner: '再看一遍' }],
  ], '10:03:00');
  assert.deepEqual([view.steps[0]!.state, view.steps[0]!.reworks], ['pending', 1]);
  const last = view.steps[0]!.decisions.at(-1)!;
  assert.deepEqual([last.action, last.why, last.evidence, last.perOwner, view.whole.map(row => row.action)],
    ['rework', '缺证据', ['report.txt'], '再看一遍', ['accept']]);
});

test('a ledger that breaks the guard sequence is rejected', () => {
  const broken = trace([['10:00:00', { kind: 'decision', action: 'next', target: 'nowhere', why: '坏序列' }]]);
  assert.throws(() => runSteps({ header: { steps }, ledger: broken, now: Date.parse(t('10:01:00')) }), /Unknown target/);
});

test('an abnormally ended step splits manual stop from unexpected interruption until it starts again, and tools record no session', () => {
  const interrupted = viewOf([
    ['10:00:00', start('s1', 'build')],
    ['10:01:00', { kind: 'step.ended', session: 's1', cause: 'station_restart' }],
  ], '10:02:00');
  assert.deepEqual([interrupted.steps[0]!.state, interrupted.steps[0]!.durationMs], ['interrupted', 60_000]);
  const manualStop = viewOf([
    ['10:00:00', start('s1', 'build')],
    ['10:01:00', { kind: 'step.ended', session: 's1', cause: 'stopped' }],
  ], '10:02:00');
  assert.deepEqual([manualStop.steps[0]!.state, manualStop.steps[0]!.durationMs], ['stopped', 60_000]);
  const overtime = viewOf([
    ['10:00:00', start('s1', 'build')],
    ['10:01:00', { kind: 'step.overtime', session: 's1' }],
  ], '10:02:00');
  assert.equal(overtime.steps[0]!.state, 'failed');
  const aborted = viewOf([
    ['10:00:00', start('s1', 'build')],
    ['10:01:00', { kind: 'step.ended', session: 's1', cause: 'aborted' }],
  ], '10:02:00');
  assert.equal(aborted.steps[0]!.state, 'interrupted');
  const resumed = viewOf([
    ['10:00:00', start('s1', 'build')],
    ['10:01:00', { kind: 'step.ended', session: 's1', cause: 'station_restart' }],
    ['10:02:00', start('s2', 'build')],
  ], '10:05:00');
  assert.deepEqual([resumed.steps[0]!.state, resumed.steps[0]!.durationMs], ['running', 3 * 60_000]);
  const tools: LaneStep[] = [{ id: 'sync', run: 'tool:sync' }];
  const toolView = viewOf([
    ['10:00:00', { kind: 'tool.started', tool: 'sync' }],
    ['10:01:00', { kind: 'tool.done', tool: 'sync' }],
  ], '10:02:00', { steps: tools });
  assert.deepEqual([toolView.steps[0]!.state, toolView.steps[0]!.durationMs, toolView.steps[0]!.sessions.length], ['done', 60_000, 0]);
  const toolStopped = viewOf([
    ['10:00:00', { kind: 'tool.started', tool: 'sync' }],
    ['10:01:00', { kind: 'tool.done', tool: 'sync', cause: 'stopped' }],
  ], '10:02:00', { steps: tools });
  assert.equal(toolStopped.steps[0]!.state, 'stopped');
  const toolInterrupted = viewOf([
    ['10:00:00', { kind: 'tool.started', tool: 'sync' }],
    ['10:01:00', { kind: 'tool.done', tool: 'sync', cause: 'station_restart' }],
  ], '10:02:00', { steps: tools });
  assert.equal(toolInterrupted.steps[0]!.state, 'interrupted');
  const scriptSteps: LaneStep[] = [{ id: 'verify', run: 'tool:script' }];
  const scriptFailed = viewOf([
    ['10:00:00', { kind: 'tool.started', tool: 'script', step: 'verify' }],
    ['10:01:00', { kind: 'tool.done', tool: 'script', result: { status: 'fail', exit: 1, text: '测试未通过', fields: {}, log: 'a.log', output: '' } }],
  ], '10:02:00', { steps: scriptSteps });
  assert.equal(scriptFailed.steps[0]!.state, 'failed');
  const scriptAsk = viewOf([
    ['10:00:00', { kind: 'tool.started', tool: 'script', step: 'verify' }],
    ['10:01:00', { kind: 'tool.done', tool: 'script', result: { status: 'ask', exit: 1, text: '用哪个？', fields: {}, log: 'a.log', output: '' } }],
  ], '10:02:00', { steps: scriptSteps });
  assert.equal(scriptAsk.steps[0]!.state, 'done');
  const scriptError = viewOf([
    ['10:00:00', { kind: 'tool.started', tool: 'script', step: 'verify' }],
    ['10:01:00', { kind: 'tool.done', tool: 'script', cause: 'script_error', result: { status: 'fail', exit: 1, text: '未完成：脚本报错了', fields: {}, log: 'a.log', output: '' } }],
  ], '10:02:00', { steps: scriptSteps });
  assert.equal(scriptError.steps[0]!.state, 'failed');
  const scriptNoResult = viewOf([
    ['10:00:00', { kind: 'tool.started', tool: 'script', step: 'verify' }],
    ['10:01:00', { kind: 'tool.done', tool: 'script', cause: 'no_result', result: { status: 'fail', exit: 1, text: '未完成：没交结果就退出了', fields: {}, log: 'a.log', output: '' } }],
  ], '10:02:00', { steps: scriptSteps });
  assert.equal(scriptNoResult.steps[0]!.state, 'failed');
  const endedFailed = viewOf([
    ['10:00:00', start('s1', 'build')],
    ['10:01:00', { kind: 'step.ended', session: 's1', cause: 'rate_limited' }],
  ], '10:02:00');
  assert.equal(endedFailed.steps[0]!.state, 'failed');
});

test('step budgets convert to milliseconds, concatenated units included', () => {
  assert.equal(budgetToMs('500ms'), 500);
  assert.equal(budgetToMs('30s'), 30_000);
  assert.equal(budgetToMs('60m'), 3_600_000);
  assert.equal(budgetToMs('1h30m'), 5_400_000);
  assert.equal(budgetToMs('1h2m3s4ms'), 3_723_004);
  assert.equal(budgetToMs('2m30s'), 150_000);
  for (const bad of [undefined, '', '  ', '30', 'm', '1h 30m', 'abc', '-5m']) assert.equal(budgetToMs(bad), undefined);
  const view = viewOf([['10:00:00', start('s1', 'build')]], '10:01:00',
    { steps: [{ id: 'build', run: 'session', budget: '1h30m' }, { id: 'verify', run: 'session', budget: 'bad' }] });
  assert.deepEqual(view.steps.map(step => [step.id, step.budgetMs]),
    [['build', 5_400_000], ['verify', undefined]]);
  assert.equal(Object.hasOwn(view.steps[0]!, 'budget'), false);
});

test('the rounds a step is shown by are its starts, not the run\'s turns, which its decisions raise too', () => {
  const roundOf = turnRounds(trace([
    ['10:00:00', start('s1', 'build')], ['10:01:00', end('s1')], ['10:02:00', { kind: 'decision', action: 'next', target: 'review', why: '进入审查' }],
    ['10:03:00', start('s2', 'review')], ['10:04:00', end('s2')], ['10:05:00', { kind: 'decision', action: 'rework', target: 'build', why: '退回' }],
    ['10:06:00', start('s3', 'build')],
  ]));
  assert.deepEqual([roundOf('build', 1), roundOf('review', 3), roundOf('build', 5), roundOf('build', 4)], [1, 1, 2, undefined]);
});

test('a step started again without a rework is in its next round', () => {
  const rows: [string, Change][] = [
    ['10:00:00', start('s1', 'build')], ['10:01:00', end('s1')], ['10:02:00', { kind: 'decision', action: 'next', target: 'build', why: '再改一次' }],
    ['10:03:00', start('s1', 'build')], ['10:04:00', { kind: 'step.ended', session: 's1', cause: 'station_restart' }], ['10:05:00', start('s1', 'build')],
  ];
  const build = viewOf(rows, '10:06:00').steps[0]!, roundOf = turnRounds(trace(rows));
  assert.deepEqual([build.round, build.turn, build.reworks], [3, 4, 0]);
  assert.deepEqual(build.sessions.map(({ round, turn }) => [round, turn, roundOf('build', turn)]), [[1, 1, 1], [2, 3, 2], [3, 4, 3]]);
  const back = viewOf([...rows, ['10:06:00', end('s1')], ['10:07:00', { kind: 'decision', action: 'rework', target: 'build', why: '退回' }]], '10:08:00').steps[0]!;
  assert.deepEqual([back.round, back.turn, stepWord(back), back.sessions.length], [4, undefined, '等第 4 轮', 3]);
});

test('a woken step runs beside the current one and counts no round', () => {
  const lane: LaneStep[] = [{ id: 'build', run: 'session' }, { id: 'review', run: 'session', metric: 'review' }, { id: 'verify', run: 'session' }, { id: 'sync', run: 'tool:sync' }];
  const working = { session: 'w1', live: true, model: 'pi:zai/glm-5.3:medium' }, stopped = { ...working, live: false };
  const building: [string, Change][] = [['10:00:00', start('s1', 'build', 'claude:claude-opus-5-5:high')]];
  const reviewing: [string, Change][] = [...building, ['10:30:00', end('s1')], ['10:30:00', start('w1', 'review')]];
  const look = (rows: [string, Change][], woken: RunStepsInput['woken']) => {
    const view = viewOf(rows, '10:40:00', { steps: lane, woken });
    const words = (id: string) => { const step = view.steps.find(row => row.id === id)!; return [step.state, stepWord(step), step.woken?.session, step.model]; };
    return { view, words, review: view.steps[1]! };
  };

  const now = look(building, { review: working });
  assert.deepEqual(now.view.steps.map(row => row.state), ['running', 'running', 'pending', 'pending']);
  assert.deepEqual([now.view.running, now.view.defaultStep], ['build', 'build']);
  assert.deepEqual(now.words('review'), ['running', '在审单元', 'w1', working.model]);
  assert.deepEqual([now.review.durationMs, now.review.startedAt, now.review.round, now.review.reworks, now.review.sessions], [undefined, undefined, 1, 0, []]);
  assert.deepEqual(look(building, { review: stopped }).words('review'), ['pending', '等下一块', 'w1', working.model]);
  assert.deepEqual(look(building, { verify: working }).words('verify'), ['running', '处理来信', 'w1', working.model]);

  assert.deepEqual(look(reviewing, { review: working }).words('review'), ['running', undefined, undefined, undefined]);
  assert.deepEqual(look(reviewing, { build: working }).words('build'), ['running', '处理来信', 'w1', working.model]);
  assert.equal(look(reviewing, { build: working }).view.defaultStep, 'review');
  const done = look(reviewing, { build: stopped });
  assert.deepEqual(done.words('build'), ['done', undefined, undefined, 'claude:claude-opus-5-5:high']);
  assert.deepEqual(done.view.steps[0]!.sessions.map(row => row.session), ['s1']);

  const synced: [string, Change][] = [...reviewing, ['10:31:00', end('w1')], ['10:32:00', { kind: 'decision', action: 'next', target: 'sync', why: '同步' }]];
  assert.deepEqual(look(synced, { sync: stopped }).words('sync'), ['pending', '等下一块', 'w1', working.model]);
  assert.deepEqual(look([...synced, ['10:33:00', { kind: 'tool.started', tool: 'sync' }], ['10:34:00', { kind: 'tool.done', tool: 'sync' }]], { sync: stopped }).words('sync'),
    ['done', undefined, undefined, undefined]);

  const back: [string, Change][] = [...reviewing, ['10:31:00', end('w1')], ['10:32:00', { kind: 'decision', action: 'rework', target: 'build', why: '退回' }], ['10:33:00', start('s2', 'build')]];
  assert.deepEqual([undefined, working, stopped].map(review => look(back, review ? { review } : {}).words('review').slice(0, 2)),
    [['pending', '等第 2 轮'], ['running', '在审单元'], ['pending', '等下一块']]);

  const parked: [string, Change][] = [...building, ['10:01:00', end('s1')], ['10:01:00', { kind: 'decision', action: 'park', why: '停' }]];
  for (const review of [working, stopped]) assert.deepEqual(look(parked, { review }).words('review').slice(0, 2), ['pending', undefined]);
});

test('a step waiting for its allowance counts only its work', () => {
  const look = (now: string, quota?: RunStepsInput['quota'], readAt?: string, rows: [string, Change][] = []) => {
    const build = runSteps({ header: { steps }, ledger: trace([['10:00:00', start('s1', 'build')], ...rows]), now: Date.parse(t(now)),
      quota, ...(readAt ? { readAt: Date.parse(t(readAt)) } : {}) }).steps[0]!;
    return [build.state, stepWord(build), build.quotaUntil, build.durationMs! / 60_000];
  };
  const until = t('20:01:00');
  for (const now of ['10:30:00', '19:59:00']) {
    assert.deepEqual(look(now, { build: { until, heldMs: 10 * 60_000 } }, '10:30:00'), ['running', '等额度', until, 20]);
  }
  assert.deepEqual(look('20:06:00', { build: { heldMs: 581 * 60_000 } }, '20:02:00'), ['running', undefined, undefined, 25]);
  assert.deepEqual(look('10:30:00', { butler: { until, heldMs: 0 } }, '10:30:00'), ['running', undefined, undefined, 30]);

  const woken = viewOf([['10:00:00', start('s1', 'build')], ['10:20:00', end('s1')], ['10:20:00', start('s2', 'review')]], '11:00:00',
    { woken: { build: { session: 's1', live: true } }, quota: { build: { until, heldMs: 60_000 } } }).steps[0]!;
  assert.deepEqual([woken.state, stepWord(woken), woken.quotaUntil, woken.durationMs], ['running', '等额度', until, 20 * 60_000]);
});

test('a step that ended keeps its wait out of its time', () => {
  const took = (change: Change) => viewOf([['10:00:00', start('s1', 'build')], ['16:00:00', change]], '17:00:00').steps[0]!.durationMs! / 60_000;
  assert.equal(took(end('s1')), 360);
  assert.equal(took({ kind: 'step.handed_off', session: 's1', heldMs: 300 * 60_000 }), 60);
});

test('a sync that queues for the landing lock is not done', () => {
  const lane: LaneStep[] = [{ id: 'build', run: 'session' }, { id: 'sync', run: 'tool:sync' }];
  const begun: Change = { kind: 'tool.started', tool: 'sync', step: 'sync' };
  const queued: [string, Change][] = [['10:00:00', start('s1', 'build')], ['10:01:00', end('s1')], ['10:02:00', { kind: 'decision', action: 'next', target: 'sync', why: '同步' }],
    ['10:03:00', begun], ['10:03:01', { kind: 'tool.done', tool: 'sync', result: { status: 'waiting', repos: [] } }]];
  const look = (rows: [string, Change][], woken?: RunStepsInput['woken']) => {
    const step = viewOf(rows, '10:09:00', { steps: lane, woken }).steps[1]!;
    return [step.state, stepWord(step), step.durationMs, step.round];
  };
  assert.deepEqual(look(queued), ['pending', '等合并锁', undefined, 1]);
  assert.deepEqual(look(queued, { sync: { session: 'w1', live: true } }), ['running', '处理来信', undefined, 1]);
  assert.deepEqual(look([...queued, ['10:04:00', { kind: 'decision', action: 'park', why: '停票' }]]), ['pending', undefined, undefined, 1]);
  assert.deepEqual(look([...queued, ['10:04:00', begun], ['10:04:10', { kind: 'tool.done', tool: 'sync', result: { status: 'ff', repos: [] } }]]), ['done', undefined, 10_000, 2]);
});

const queueLane: LaneStep[] = [{ id: 'build', run: 'session' }, { id: 'sync', run: 'tool:sync' }, { id: 'verify', run: 'session' }];
const syncing: Change = { kind: 'tool.started', tool: 'sync', step: 'sync' };
const synced = (status: string): Change => ({ kind: 'tool.done', tool: 'sync', result: { status, repos: [] } });
const words = (...changes: Change[]) => viewOf(changes.map((change, index) => [`10:${10 + index}:00`, change]), '11:00:00', { steps: queueLane })
  .steps.map(step => [step.state, stepWord(step)]);

test('a ticket that left the landing queue has its sync and what follows ahead of it again', () => {
  const next = (target: string): Change => ({ kind: 'decision', action: 'next', target, why: '再改一次' });
  const queued = [start('s1', 'build'), end('s1'), next('sync'), syncing, synced('waiting')];
  assert.deepEqual(words(...queued, next('sync'))[1], ['pending', '等合并锁']);
  assert.deepEqual(words(...queued, next('build'), start('s1', 'build')), [['running', undefined], ['pending', '等第 2 轮'], ['pending', undefined]]);
  assert.deepEqual(words(start('s1', 'build'), end('s1'), syncing, synced('ff'), start('s2', 'verify'), end('s2'), next('sync'), syncing, synced('waiting'), next('build')),
    [['done', undefined], ['pending', '等第 3 轮'], ['pending', '等第 2 轮']]);
  assert.deepEqual(words(...queued, { kind: 'decision', action: 'park', why: '停票' }, { kind: 'run.resumed' })[1], ['pending', '等第 2 轮']);
});

test('a second round that queued does not wait for itself once the ticket stops', () => {
  const twice = [start('s1', 'build'), end('s1'), syncing, synced('ff'), syncing, synced('waiting')];
  assert.deepEqual(words(...twice)[1], ['pending', '等合并锁']);
  assert.deepEqual(words(...twice, { kind: 'decision', action: 'park', why: '停票' })[1], ['pending', undefined]);
});

test('each step state has one word and one icon, matching dashboard and session terms, and waiting shows !', () => {
  const states = Object.keys(stateText) as (keyof typeof stateText)[];
  assert.deepEqual(states.map(state => [state, stateText[state], stateIcon(state)]), [
    ['pending', '未开始', ''], ['running', '运行中', ''], ['done', '已完成', '✓'], ['failed', '失败', '✕'], ['skipped', '已跳过', '–'], ['stopped', '已停止', '✕'], ['interrupted', '已中断', '✕'],
  ]);
  assert.equal(stateIcon('running', true), '!');
  assert.deepEqual(
    [stateText.running, runStatusText({ state: 'running' }), startedStates.running],
    ['运行中', '运行中', '运行中'],
  );
  assert.deepEqual(
    [stateText.done, runStatusText({ state: 'done' }), startedStates.completed],
    ['已完成', '已完成', '已完成'],
  );
  assert.deepEqual(
    [stateText.failed, runStatusText({ state: 'failed' }), startedStates.failed],
    ['失败', '失败', '失败'],
  );
  assert.deepEqual(
    [stateText.stopped, runStatusText({ state: 'stopped' }), causeWords('stopped'), startedStates.stopped],
    ['已停止', '已停止', '已停止', '已停止'],
  );
  assert.deepEqual(
    [stateText.interrupted, runStatusText({ state: 'broken' }), causeWords('aborted')],
    ['已中断', '已中断', '已中断'],
  );
});

test('conditional branches stay pending when bypassed, activate when taken, and backFrom distinguishes rework vs non-rework returns', () => {
  const dagSteps: LaneStep[] = [
    { id: 'build', run: 'session', budget: '180m' },
    { id: 'review', run: 'session', metric: 'review', back: ['build'], next: [{ to: 'sync', when: '全部审过' }] },
    { id: 'sync', run: 'tool:sync' },
    { id: 'verify', run: 'tool:script', back: ['build'], next: [{ to: 'publish', when: '全部通过' }, { to: 'diagnose', when: '没过' }] },
    { id: 'diagnose', run: 'session', back: ['build'], next: [{ to: 'publish', when: '补跑通过' }] },
    { id: 'publish', run: 'tool:publish', back: ['build'] },
    { id: 'merge', run: 'tool:merge', back: ['sync'], next: [] },
  ];
  const passView = viewOf([
    ['10:00:00', start('s1', 'build')],
    ['10:01:00', end('s1')],
    ['10:02:00', start('s2', 'review')],
    ['10:03:00', end('s2')],
    ['10:04:00', { kind: 'tool.started', tool: 'sync', step: 'sync' }],
    ['10:05:00', { kind: 'tool.done', tool: 'sync' }],
    ['10:06:00', { kind: 'tool.started', tool: 'script', step: 'verify' }],
    ['10:07:00', { kind: 'tool.done', tool: 'script' }],
    ['10:08:00', { kind: 'tool.started', tool: 'publish', step: 'publish' }],
  ], '10:09:00', { steps: dagSteps });
  const diagBypass = passView.steps.find(step => step.id === 'diagnose')!;
  assert.equal(diagBypass.state, 'pending');
  assert.equal(diagBypass.skipped, false);
  assert.equal(diagBypass.conditional, true);
  assert.equal(diagBypass.branchWhen, '没过');

  const failView = viewOf([
    ['10:00:00', start('s1', 'build')],
    ['10:01:00', end('s1')],
    ['10:02:00', { kind: 'tool.started', tool: 'script', step: 'verify' }],
    ['10:03:00', { kind: 'tool.done', tool: 'script', result: { status: 'fail', exit: 1, text: '红灯', fields: {}, log: 'v.log', output: '' } }],
    ['10:04:00', { kind: 'decision', action: 'next', target: 'diagnose', why: '查红灯' }],
    ['10:05:00', start('s3', 'diagnose')],
  ], '10:06:00', { steps: dagSteps });
  const diagActive = failView.steps.find(step => step.id === 'diagnose')!;
  assert.equal(diagActive.state, 'running');
  assert.equal(diagActive.conditional, true);
  assert.equal(diagActive.branchWhen, '没过');

  const reworkView = viewOf([
    ['10:00:00', start('s1', 'build')],
    ['10:01:00', end('s1')],
    ['10:02:00', start('s2', 'review')],
    ['10:03:00', end('s2')],
    ['10:04:00', { kind: 'decision', action: 'rework', target: 'build', why: '修改阻断项' }],
    ['10:05:00', start('s3', 'build')],
  ], '10:06:00', { steps: dagSteps });
  const buildRework = reworkView.steps.find(step => step.id === 'build')!;
  assert.equal(buildRework.reworks, 1);
  assert.equal(buildRework.round, 2);
  assert.deepEqual(buildRework.backFrom, ['review']);

  const baseMovedView = viewOf([
    ['10:00:00', start('s1', 'build')],
    ['10:01:00', end('s1')],
    ['10:02:00', { kind: 'tool.started', tool: 'sync', step: 'sync' }],
    ['10:03:00', { kind: 'tool.done', tool: 'sync' }],
    ['10:04:00', { kind: 'tool.started', tool: 'merge', step: 'merge' }],
    ['10:05:00', { kind: 'tool.done', tool: 'merge' }],
    ['10:06:00', { kind: 'decision', action: 'next', target: 'sync', why: 'base-moved' }],
  ], '10:07:00', { steps: dagSteps });
  const syncAgain = baseMovedView.steps.find(step => step.id === 'sync')!;
  assert.equal(syncAgain.reworks, 0);
  assert.equal(syncAgain.round, 2);
  assert.deepEqual(syncAgain.backFrom, ['merge']);

  const reorderedSteps: LaneStep[] = [
    { id: 'a', run: 'session', next: ['c'] },
    { id: 'b', run: 'session', next: [] },
    { id: 'c', run: 'session', next: ['b'] },
  ];
  const reorderedWhileC = viewOf([
    ['10:00:00', start('s1', 'a')],
    ['10:01:00', end('s1')],
    ['10:02:00', { kind: 'decision', action: 'next', target: 'c', why: 'forward' }],
    ['10:03:00', start('s2', 'c')],
  ], '10:04:00', { steps: reorderedSteps });
  assert.equal(reorderedWhileC.steps.find(s => s.id === 'b')!.state, 'pending');

  const reorderedAtB = viewOf([
    ['10:00:00', start('s1', 'a')],
    ['10:01:00', end('s1')],
    ['10:02:00', { kind: 'decision', action: 'next', target: 'c', why: 'forward' }],
    ['10:03:00', start('s2', 'c')],
    ['10:04:00', end('s2')],
    ['10:05:00', { kind: 'decision', action: 'next', target: 'b', why: 'forward to b' }],
    ['10:06:00', start('s3', 'b')],
  ], '10:07:00', { steps: reorderedSteps });
  const stepB = reorderedAtB.steps.find(s => s.id === 'b')!;
  assert.equal(stepB.round, 1);
  assert.equal(stepB.backFrom, undefined);

  const reorderedReturn = viewOf([
    ['10:00:00', start('s1', 'a')],
    ['10:01:00', end('s1')],
    ['10:02:00', { kind: 'decision', action: 'next', target: 'c', why: 'forward' }],
    ['10:03:00', start('s2', 'c')],
    ['10:04:00', end('s2')],
    ['10:05:00', { kind: 'decision', action: 'next', target: 'b', why: 'forward to b' }],
    ['10:06:00', start('s3', 'b')],
    ['10:07:00', end('s3')],
    ['10:08:00', { kind: 'decision', action: 'next', target: 'c', why: 'return to c' }],
  ], '10:09:00', { steps: reorderedSteps });
  const returnedC = reorderedReturn.steps.find(s => s.id === 'c')!;
  assert.equal(returnedC.state, 'pending');
  assert.equal(returnedC.round, 2);
  assert.equal(returnedC.reworks, 0);
  assert.deepEqual(returnedC.backFrom, ['b']);
  assert.equal(reorderedReturn.steps.find(s => s.id === 'b')!.state, 'pending');

  const verifyResync = viewOf([
    ['10:00:00', start('s1', 'build')],
    ['10:01:00', end('s1')],
    ['10:02:00', { kind: 'tool.started', tool: 'sync', step: 'sync' }],
    ['10:03:00', { kind: 'tool.done', tool: 'sync' }],
    ['10:04:00', { kind: 'tool.started', tool: 'script', step: 'verify' }],
    ['10:05:00', { kind: 'tool.done', tool: 'script', result: { status: 'fail', exit: 1, text: '版本已变动', fields: {}, log: 'v.log', output: '' } }],
    ['10:06:00', { kind: 'decision', action: 'next', target: 'sync', why: '版本已变动' }],
  ], '10:07:00', { steps: dagSteps });
  const resyncStep = verifyResync.steps.find(s => s.id === 'sync')!;
  assert.equal(resyncStep.state, 'pending');
  assert.equal(resyncStep.round, 2);
  assert.equal(resyncStep.reworks, 0);
  assert.deepEqual(resyncStep.backFrom, ['verify']);
});
