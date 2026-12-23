import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveCardStatus, deriveWorkItemStatus, type CardStatusFacts } from '../src/index.ts';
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
    [W({ awaiting: 'acceptance' }), { status: 'awaiting_acceptance', group: 'running' }],
    [{ aiStatus: 'paused', run: run({ status: 'needs_owner', awaiting: 'owner', reworkWhy: '测试没过' }) }, { status: 'awaiting_answer', group: 'waiting', reason: '返工次数已用完：测试没过' }],
    [W({}), { status: 'running', group: 'running' }], [{ manualState: 'executing' }, { status: 'running', group: 'running' }],
    [{ manualState: 'paused' }, { status: 'paused', group: 'running' }], [{ submitted: true }, { status: 'queued', group: 'queued' }],
    [{ analysisRunning: true }, { status: 'analyzing', group: 'running' }],
    [{ aiStatus: 'needs_owner', hasWorkflow: true }, { status: 'awaiting_analysis', group: 'waiting' }],
    [{ aiStatus: 'parked' }, { status: 'parked', group: 'waiting' }],
  ];
  for (const [facts, expected] of cases) assert.deepEqual(deriveCardStatus(facts), expected, JSON.stringify(facts));
});
test('version tickets, old runs and no-workflow needs_owner make no card', () => {
  for (const facts of [{ aiStatus: 'needs_owner', hasWorkflow: true, versionTicket: true }, { aiStatus: 'done', run: run({ status: 'done', awaiting: null, claimed: false }) },
    { aiStatus: 'draft', run: run({ status: 'needs_owner', awaiting: null, returnedToDraft: true }) }, { aiStatus: 'needs_owner', hasWorkflow: false }] as CardStatusFacts[]) assert.equal(deriveCardStatus(facts), undefined);
});
test('table order decides when several rows hold', () => {
  const cases: [CardStatusFacts, string | undefined][] = [
    [{ aiStatus: 'parked', run: run({ status: 'done', awaiting: null, finishReason: '关票失败：x' }), hasQuestion: true, submitted: true }, 'wrapping'],
    [{ aiStatus: 'parked', run: run({ status: 'needs_owner', awaiting: 'owner', ownerPaused: true }), hasQuestion: true, submitted: true }, 'awaiting_answer'],
    [{ aiStatus: 'wrapping', run: run({ awaiting: 'acceptance' }) }, 'awaiting_acceptance'],
    [{ aiStatus: 'needs_owner', hasWorkflow: true, submitted: true, analysisRunning: true }, 'queued'],
    [{ aiStatus: 'needs_owner', hasWorkflow: true, analysisRunning: true }, 'analyzing'],
    [{ manualState: 'executing', submitted: true }, 'running'],
  ];
  for (const [facts, status] of cases) assert.equal(deriveCardStatus(facts)?.status, status);
});
test('work-item display status uses the table first, then the AIHub status fallback', () => {
  const cases: [CardStatusFacts, string][] = [[{ aiStatus: 'running', run: run(), hasQuestion: true }, 'awaiting_answer'],
    [{ aiStatus: 'needs_owner', versionTicket: true }, 'awaiting_release'], [{ aiStatus: 'needs_owner' }, 'awaiting_analysis'],
    [{ aiStatus: 'needs_owner', analysisRunning: true }, 'analyzing'],
    ...['draft', 'ready', 'running', 'paused', 'parked', 'wrapping', 'done', 'canceled', 'failed'].map(status => [{ aiStatus: status }, status] as [CardStatusFacts, string])];
  for (const [facts, status] of cases) assert.equal(deriveWorkItemStatus(facts), status, JSON.stringify(facts));
});
