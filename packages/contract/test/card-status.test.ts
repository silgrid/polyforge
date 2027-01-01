import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cardStatuses, deriveCardStatus, deriveWorkItemState, displayStatusReads, hostLaneNames, isMissingHostLane, missingWorkflowReason, startable, waitingWords, workItemDisplayStatuses, type CardStatusFacts } from '../src/index.ts';
const run = (over: Partial<NonNullable<CardStatusFacts['run']>> = {}) => ({ status: 'active' as const, awaiting: 'session' as const, returnedToDraft: false, claimed: true, ownerPaused: false, ...over });
const W = (over: Partial<NonNullable<CardStatusFacts['run']>>, extra: Partial<CardStatusFacts> = {}): CardStatusFacts => ({ aiStatus: 'running', run: run(over), ...extra });
test('each status table row yields its status, group and reason', () => {
  const cases: [CardStatusFacts, ReturnType<typeof deriveCardStatus>][] = [
    [W({ status: 'done', awaiting: null, finishReason: '推送失败：boom' }), { status: 'wrapping', group: 'running', reason: '推送失败：boom' }],
    [W({ status: 'fail', awaiting: null, failWhy: '测试挂了' }), { status: 'wrapping', group: 'running', reason: '测试挂了' }],
    [W({}, { hasQuestion: true }), { status: 'awaiting_answer', group: 'waiting' }],
    [W({ status: 'needs_owner', awaiting: 'owner', ownerPaused: true }), { status: 'paused', group: 'running' }],
    [W({ status: 'needs_owner', awaiting: 'owner', unmappedReason: 'Project p is not mapped' }), { status: 'parked', group: 'waiting', reason: 'Project p is not mapped' }],
    [{ aiStatus: 'parked', run: run({ status: 'needs_owner', awaiting: 'owner' }) }, { status: 'parked', group: 'waiting' }],
    [{ aiStatus: 'paused', run: run({ status: 'needs_owner', awaiting: 'owner', reworkWhy: '测试没过' }) }, { status: 'awaiting_answer', group: 'waiting', reason: '返工次数已用完：测试没过' }],
    [W({}), { status: 'running', group: 'running' }], [{ manualState: 'executing' }, { status: 'running', group: 'running' }],
    [{ manualState: 'paused' }, { status: 'paused', group: 'running' }], [{ submitted: { waiting: false } }, { status: 'queued', group: 'queue' }],
    [{ submitted: { waiting: false, reason: '前置票还没完成' } }, { status: 'queued', group: 'queue', reason: '前置票还没完成' }],
    [{ aiStatus: 'running', submitted: { waiting: false, failed: 'clone failed' } }, { status: 'start_failed', group: 'queue', reason: 'clone failed', retry: 'submit' }],
    [W({ butler: { state: 'no-model', reason: '没有模型' } }), { status: 'butler_down', group: 'waiting', reason: '没有模型', retry: 'butler' }],
    [W({ butler: { state: 'stopped', reason: '拉不起来' } }), { status: 'butler_down', group: 'waiting', reason: '拉不起来', retry: 'butler' }],
    [W({ butler: { state: 'starting' } }), { status: 'butler_starting', group: 'running' }],
    [W({ butler: { state: 'restarting', reason: 'exited' } }), { status: 'butler_starting', group: 'running' }],
    [W({ butler: { state: 'running' } }), { status: 'running', group: 'running' }],
    [W({ status: 'needs_owner', awaiting: 'owner', stuck: true }, { hasQuestion: true }), { status: 'stuck', group: 'waiting' }],
    [W({ status: 'needs_owner', awaiting: 'owner' }, { hasQuestion: true }), { status: 'awaiting_answer', group: 'waiting' }],
    [{ aiStatus: 'needs_owner' }, { status: 'awaiting_analysis', group: 'queue' }],
    [{ aiStatus: 'ready' }, { status: 'ready', group: 'queue' }],
    [{ aiStatus: 'draft' }, { status: 'draft', group: 'queue' }],
    [{ aiStatus: 'draft', run: run({ status: 'needs_owner', awaiting: null, returnedToDraft: true }) }, { status: 'draft', group: 'queue' }],
    [{ aiStatus: 'parked' }, { status: 'parked', group: 'waiting' }],
  ];
  for (const [facts, expected] of cases) assert.deepEqual(deriveCardStatus(facts), expected, JSON.stringify(facts));
});
test('a ticket that waits for an allowance is running and says until when; one that is not running does not', () => {
  const quota = { step: 'build', until: '2026-12-27T16:05:00.000Z' };
  assert.deepEqual(deriveCardStatus(W({ quota, butler: { state: 'running' } })), { status: 'running', group: 'running', quota });
  for (const facts of [W({ quota, status: 'needs_owner', awaiting: 'owner', ownerPaused: true }), W({ quota }, { hasQuestion: true }),
    W({ quota, status: 'done', awaiting: null })]) {
    const state = deriveCardStatus(facts)!;
    assert.notEqual(state.status, 'running');
    assert.equal(state.quota, undefined, state.status);
  }
  assert.deepEqual(deriveWorkItemState(W({ quota })), { status: 'running' });
});
test('the three butler statuses have their words and groups, and a filter by one reads the tickets that can hold it', () => {
  const row = (value: string) => cardStatuses.find(status => status.value === value);
  assert.deepEqual([row('stuck'), row('butler_down'), row('butler_starting')], [{ value: 'stuck', label: '没有进展，等你答复', group: 'waiting' },
    { value: 'butler_down', label: '启动智能体没起来', group: 'waiting' }, { value: 'butler_starting', label: '启动智能体启动中', group: 'running' }]);
  for (const status of ['stuck', 'butler_down', 'butler_starting'] as const) {
    for (const read of ['running', 'paused', 'wrapping']) assert.ok(displayStatusReads[status].includes(read), `${status} ${read}`);
  }
});
const ready = (over: Partial<NonNullable<CardStatusFacts['ready']>> = {}): CardStatusFacts => ({ aiStatus: 'ready', ready: { workflow: true, read: true, blockers: [], ...over } });
test('「开跑」 is offered on a ready ticket alone that nothing blocks; every other ready one says why not', () => {
  const behind = [{ slug: 'p#9', status: 'running' }], held = { reason: '等 p#7 做完：都改 core' };
  const cases: [CardStatusFacts, string, string | undefined][] = [
    [ready(), 'ready', undefined], [ready({ listed: {} }), 'ready', undefined], [ready({ unread: 'offline' }), 'ready', undefined],
    [ready({ blockers: behind }), 'ready', '等 p#9 完成'], [ready({ listed: held }), 'ready', held.reason],
    [ready({ read: false }), 'ready', '正在读就绪队列'],
    [ready({ read: false, unread: 'offline' }), 'ready', 'offline'], [ready({ read: false, blockers: behind }), 'ready', '等 p#9 完成'],
    [ready({ read: false, closed: '项目设置不合法' }), 'ready', '项目设置不合法'], [ready({ closed: '项目设置不合法', listed: {} }), 'ready', '项目设置不合法'],
    [ready({ workflow: false }), 'ready', '没有工作流，不能开跑：要先在会话里审查一次'],
  ];
  for (const [facts, status, reason] of cases) {
    for (const state of [deriveCardStatus(facts)!, deriveWorkItemState(facts)]) {
      assert.deepEqual([state.status, state.reason], [status, reason], JSON.stringify(facts));
      assert.equal(startable(state.status, state.reason), status === 'ready' && reason === undefined);
    }
  }
  const submitted = { ...ready({ listed: held }), submitted: { waiting: false, failed: 'clone failed' } };
  assert.deepEqual(deriveCardStatus(submitted), { status: 'start_failed', group: 'queue', reason: 'clone failed', retry: 'submit' });
  assert.deepEqual([true, false].map(waiting => deriveWorkItemState({ submitted: { waiting } })), [{ status: 'queued', reason: '等空位' }, { status: 'queued', reason: '正在开跑' }]);
});
test('a ready main session\'s ticket cannot be started', () => {
  const reason = '在会话里直接做，说一声就开始';
  for (const over of [{}, { listed: {} }, { listed: { reason: '等空位' } }, { closed: '项目设置不合法' }, { read: false }]) {
    const facts: CardStatusFacts = { ...ready(over), bySession: true };
    assert.deepEqual(deriveCardStatus(facts), { status: 'ready', group: 'queue', reason });
    assert.deepEqual(deriveWorkItemState(facts), { status: 'ready', reason });
    assert.equal(startable('ready', reason), false);
  }
  assert.deepEqual(deriveCardStatus({ aiStatus: 'needs_owner', bySession: true }), { status: 'awaiting_analysis', group: 'queue', reason });
  assert.deepEqual(deriveCardStatus({ aiStatus: 'draft', bySession: true }), { status: 'draft', group: 'queue' });
  assert.deepEqual(deriveCardStatus({ aiStatus: 'running', bySession: true, manualState: 'executing' }), { status: 'running', group: 'running' });
});
test('「等你核对」 is a ready ticket without a workflow that waits on its owner; without any one of the three it is not', () => {
  const words = '已经做完，等你核对；核对通过后关工单';
  for (const isReady of [true, false]) for (const workflow of [true, false]) for (const waitsOnOwner of [true, false]) {
    const facts: CardStatusFacts = isReady ? ready({ workflow, waitsOnOwner }) : { aiStatus: 'needs_owner' };
    const checked = isReady && !workflow && waitsOnOwner;
    for (const state of [deriveCardStatus(facts)!, deriveWorkItemState(facts)]) {
      assert.equal(state.status === 'awaiting_check', checked, JSON.stringify(facts));
      if (checked) assert.equal(state.reason, words);
      if (checked) assert.equal(startable(state.status, state.reason), false);
    }
  }
  for (const over of [{}, { closed: '项目设置不合法' }, { read: false }, { blockers: [{ slug: 'p#9', status: 'failed' }] }]) {
    assert.deepEqual(deriveCardStatus(ready({ workflow: false, waitsOnOwner: true, ...over })), { status: 'awaiting_check', group: 'queue', reason: words });
    assert.deepEqual(deriveCardStatus(ready({ waitsOnOwner: true, ...over })), deriveCardStatus(ready(over)));
  }
  assert.deepEqual(cardStatuses.find(({ value }) => value === 'awaiting_check'), { value: 'awaiting_check', label: '等你核对', group: 'queue' });
  assert.deepEqual(displayStatusReads.awaiting_check, ['ready']);
});
test('what a ticket waits for names its predecessors, apart from the ones that ended without being done', () => {
  assert.equal(waitingWords([]), undefined);
  assert.equal(waitingWords([{ slug: 'p#1', status: 'failed' }, { slug: 'p#2', status: 'ready' }, { slug: 'p#3', status: 'canceled' }, { slug: 'p#4', status: 'parked' }]),
    '前置工单 p#1 已失败；前置工单 p#3 已取消；等 p#2、p#4 完成');
});
test('old runs and tickets another host runs make no card', () => {
  for (const facts of [{ aiStatus: 'done', run: run({ status: 'done', awaiting: null, claimed: false }) },
    { aiStatus: 'running' }, { aiStatus: 'paused' }, { aiStatus: 'wrapping' }] as CardStatusFacts[]) assert.equal(deriveCardStatus(facts), undefined);
});
test('table order decides when several rows hold', () => {
  const cases: [CardStatusFacts, string | undefined][] = [
    [{ aiStatus: 'parked', run: run({ status: 'done', awaiting: null, finishReason: '关票失败：x' }), hasQuestion: true, submitted: { waiting: false } }, 'wrapping'],
    [{ aiStatus: 'parked', run: run({ status: 'needs_owner', awaiting: 'owner', ownerPaused: true }), hasQuestion: true, submitted: { waiting: false } }, 'awaiting_answer'],
    [{ aiStatus: 'needs_owner', submitted: { waiting: false } }, 'queued'],
    [{ manualState: 'executing', submitted: { waiting: false } }, 'running'],
  ];
  for (const [facts, status] of cases) assert.equal(deriveCardStatus(facts)?.status, status);
});
test('work-item display status uses the table first, then the AIHub status fallback', () => {
  assert.deepEqual(workItemDisplayStatuses.map(({ value }) => value), [
    'awaiting_answer', 'stuck', 'butler_down', 'awaiting_check', 'awaiting_analysis', 'parked', 'running',
    'butler_starting', 'wrapping', 'paused', 'start_failed', 'queued', 'ready', 'draft', 'done', 'canceled', 'failed',
  ]);
  assert.equal(Object.keys(displayStatusReads).length, 17);
  const cases: [CardStatusFacts, string][] = [[{ aiStatus: 'running', run: run(), hasQuestion: true }, 'awaiting_answer'],
    [{ aiStatus: 'needs_owner' }, 'awaiting_analysis'],
    ...['draft', 'ready', 'running', 'paused', 'parked', 'wrapping', 'done', 'canceled', 'failed'].map(status => [{ aiStatus: status }, status] as [CardStatusFacts, string])];
  for (const [facts, status] of cases) assert.equal(deriveWorkItemState(facts).status, status, JSON.stringify(facts));
});
test('an unstarted ticket bound to a removed workflow says so before running, even when queued or start_failed unclaimed, while claimed or running ones are unaffected', () => {
  for (const facts of [
    { ...ready(), missingWorkflow: true },
    { aiStatus: 'needs_owner', missingWorkflow: true },
    { aiStatus: 'draft', missingWorkflow: true },
    { ...ready(), missingWorkflow: true, submitted: { waiting: true } },
    { ...ready(), missingWorkflow: true, submitted: { waiting: false, failed: 'WFC-123 missing' } },
  ] as CardStatusFacts[]) {
    const card = deriveCardStatus(facts)!;
    assert.equal(card.reason, missingWorkflowReason, JSON.stringify(facts));
    assert.equal(card.retry, undefined, JSON.stringify(facts));
    assert.equal(deriveWorkItemState(facts).reason, missingWorkflowReason, JSON.stringify(facts));
    assert.equal(startable(card.status, card.reason), false);
  }
  assert.deepEqual(
    deriveCardStatus({ ...ready(), missingWorkflow: true, submitted: { waiting: true, claimed: true } }),
    { status: 'queued', group: 'queue' },
  );
  assert.deepEqual(
    deriveCardStatus({ ...ready(), missingWorkflow: true, submitted: { waiting: false, claimed: true, failed: 'clone error' } }),
    { status: 'start_failed', group: 'queue', reason: 'clone error', retry: 'submit' },
  );
  const active = W({}, { missingWorkflow: true });
  assert.deepEqual(deriveCardStatus(active), { status: 'running', group: 'running' });
  assert.deepEqual(deriveWorkItemState(active), { status: 'running' });
  for (const terminal of ['canceled', 'done', 'failed'] as const) {
    assert.equal(deriveCardStatus({ aiStatus: terminal, missingWorkflow: true }), undefined, terminal);
    assert.deepEqual(deriveWorkItemState({ aiStatus: terminal, missingWorkflow: true }), { status: terminal });
  }
  assert.deepEqual(deriveCardStatus({ aiStatus: 'parked', missingWorkflow: true }), { status: 'parked', group: 'waiting' });
  assert.deepEqual(deriveWorkItemState({ aiStatus: 'parked', missingWorkflow: true }), { status: 'parked' });
});
test('hostLaneNames keeps broken local workflows, excludes registry entries, and distinguishes read failures', () => {
  const names = hostLaneNames([
    { name: 'develop', source: 'factory' },
    { name: 'broken', source: 'workspace' },
    { name: 'remote', source: 'registry' },
  ]);
  assert.equal(isMissingHostLane('develop', names), false);
  assert.equal(isMissingHostLane('broken', names), false);
  assert.equal(isMissingHostLane('remote', names), true);
  assert.equal(isMissingHostLane('epic', names), true);
  assert.equal(isMissingHostLane('session', names), false);
  assert.equal(isMissingHostLane('epic', null), false);
});
