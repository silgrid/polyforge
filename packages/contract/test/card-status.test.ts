import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cardStatuses, deriveCardStatus, deriveWorkItemStatus, displayStatusReads, type CardStatusFacts } from '../src/index.ts';
const run = (over: Partial<NonNullable<CardStatusFacts['run']>> = {}) => ({ status: 'active' as const, awaiting: 'session' as const, returnedToDraft: false, claimed: true, ownerPaused: false, ...over });
const W = (over: Partial<NonNullable<CardStatusFacts['run']>>, extra: Partial<CardStatusFacts> = {}): CardStatusFacts => ({ aiStatus: 'running', run: run(over), ...extra });
test('each status table row yields its status, group and reason', () => {
  const cases: [CardStatusFacts, ReturnType<typeof deriveCardStatus>][] = [
    [W({ status: 'done', awaiting: null, finishReason: '推送失败：boom' }), { status: 'wrapping', group: 'running', reason: '推送失败：boom' }],
    [W({ status: 'fail', awaiting: null, failWhy: '测试挂了' }), { status: 'wrapping', group: 'running', reason: '测试挂了' }],
    [W({}, { hasQuestion: true }), { status: 'awaiting_answer', group: 'waiting' }],
    [W({ status: 'needs_owner', awaiting: 'owner', ownerPaused: true }), { status: 'paused', group: 'running' }],
    [W({ status: 'needs_owner', awaiting: 'owner', parkWhy: 'engine: exited 1' }), { status: 'parked', group: 'waiting', reason: 'engine: exited 1' }],
    [W({ status: 'needs_owner', awaiting: 'owner', parkWhy: 'env: no token' }), { status: 'parked', group: 'waiting', reason: 'env: no token' }],
    [W({ status: 'needs_owner', awaiting: 'owner', unmappedReason: 'Project p is not mapped' }), { status: 'parked', group: 'waiting', reason: 'Project p is not mapped' }],
    [{ aiStatus: 'parked', run: run({ status: 'needs_owner', awaiting: 'owner' }) }, { status: 'parked', group: 'waiting' }],
    [{ aiStatus: 'paused', run: run({ status: 'needs_owner', awaiting: 'owner', reworkWhy: '测试没过' }) }, { status: 'awaiting_answer', group: 'waiting', reason: '返工次数已用完：测试没过' }],
    [W({}), { status: 'running', group: 'running' }], [{ manualState: 'executing' }, { status: 'running', group: 'running' }],
    [{ manualState: 'paused' }, { status: 'paused', group: 'running' }], [{ submitted: {} }, { status: 'queued', group: 'queue' }],
    [{ submitted: { reason: '前置票还没完成' } }, { status: 'queued', group: 'queue', reason: '前置票还没完成' }],
    [{ aiStatus: 'running', submitted: { failed: 'clone failed' } }, { status: 'start_failed', group: 'queue', reason: 'clone failed', retry: 'submit' }],
    [W({ butler: { state: 'no-model', reason: '没有模型' } }), { status: 'butler_down', group: 'waiting', reason: '没有模型', retry: 'butler' }],
    [W({ butler: { state: 'stopped', reason: '拉不起来' } }), { status: 'butler_down', group: 'waiting', reason: '拉不起来', retry: 'butler' }],
    [W({ butler: { state: 'starting' } }), { status: 'butler_starting', group: 'running' }],
    [W({ butler: { state: 'restarting', reason: 'exited' } }), { status: 'butler_starting', group: 'running' }],
    [W({ butler: { state: 'running' } }), { status: 'running', group: 'running' }],
    [W({ status: 'needs_owner', awaiting: 'owner', stuck: true }, { hasQuestion: true }), { status: 'stuck', group: 'waiting' }],
    [W({ status: 'needs_owner', awaiting: 'owner' }, { hasQuestion: true }), { status: 'awaiting_answer', group: 'waiting' }],
    [{ aiStatus: 'needs_owner' }, { status: 'awaiting_analysis', group: 'queue' }],
    [{ aiStatus: 'ready' }, { status: 'ready', group: 'queue' }], [{ aiStatus: 'ready', behind: true }, { status: 'queued', group: 'queue' }],
    [{ aiStatus: 'ready', behind: true, submitted: { failed: 'clone failed' } }, { status: 'start_failed', group: 'queue', reason: 'clone failed', retry: 'submit' }],
    [{ aiStatus: 'draft' }, { status: 'draft', group: 'queue' }],
    [{ aiStatus: 'draft', run: run({ status: 'needs_owner', awaiting: null, returnedToDraft: true }) }, { status: 'draft', group: 'queue' }],
    [{ aiStatus: 'parked' }, { status: 'parked', group: 'waiting' }],
  ];
  for (const [facts, expected] of cases) assert.deepEqual(deriveCardStatus(facts), expected, JSON.stringify(facts));
});
test('the three butler statuses have their words and groups, and a filter by one reads the tickets that can hold it', () => {
  const row = (value: string) => cardStatuses.find(status => status.value === value);
  assert.deepEqual([row('stuck'), row('butler_down'), row('butler_starting')], [{ value: 'stuck', label: '停票等你', group: 'waiting' },
    { value: 'butler_down', label: '票管家没起来', group: 'waiting' }, { value: 'butler_starting', label: '票管家启动中', group: 'running' }]);
  for (const status of ['stuck', 'butler_down', 'butler_starting'] as const) {
    for (const read of ['running', 'paused', 'wrapping']) assert.ok(displayStatusReads[status].includes(read), `${status} ${read}`);
  }
});
test('version tickets, old runs and tickets another host runs make no card', () => {
  for (const facts of [{ aiStatus: 'needs_owner', versionTicket: true }, { aiStatus: 'done', run: run({ status: 'done', awaiting: null, claimed: false }) },
    { aiStatus: 'draft', versionTicket: true }, { aiStatus: 'running' }, { aiStatus: 'paused' }, { aiStatus: 'wrapping' }] as CardStatusFacts[]) assert.equal(deriveCardStatus(facts), undefined);
});
test('table order decides when several rows hold', () => {
  const cases: [CardStatusFacts, string | undefined][] = [
    [{ aiStatus: 'parked', run: run({ status: 'done', awaiting: null, finishReason: '关票失败：x' }), hasQuestion: true, submitted: {} }, 'wrapping'],
    [{ aiStatus: 'parked', run: run({ status: 'needs_owner', awaiting: 'owner', ownerPaused: true }), hasQuestion: true, submitted: {} }, 'awaiting_answer'],
    [{ aiStatus: 'needs_owner', submitted: {} }, 'queued'],
    [{ manualState: 'executing', submitted: {} }, 'running'],
  ];
  for (const [facts, status] of cases) assert.equal(deriveCardStatus(facts)?.status, status);
});
test('work-item display status uses the table first, then the AIHub status fallback', () => {
  const cases: [CardStatusFacts, string][] = [[{ aiStatus: 'running', run: run(), hasQuestion: true }, 'awaiting_answer'],
    [{ aiStatus: 'needs_owner', versionTicket: true }, 'awaiting_release'], [{ aiStatus: 'needs_owner' }, 'awaiting_analysis'],
    ...['draft', 'ready', 'running', 'paused', 'parked', 'wrapping', 'done', 'canceled', 'failed'].map(status => [{ aiStatus: status }, status] as [CardStatusFacts, string])];
  for (const [facts, status] of cases) assert.equal(deriveWorkItemStatus(facts), status, JSON.stringify(facts));
});
