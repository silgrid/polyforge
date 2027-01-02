import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveCardStatus, gatedReason } from '@polyforge/contract';
import { localRunFacts, project, type Change, type LedgerEntry, type Run } from '../../src/index.ts';
const lane = { project: 'p', slug: 'p#1', header: { lane: 'demo', max_rework: 0, steps: [{ id: 'build', run: 'session' }] } };
function history(...changes: Change[]): { run: Run; ledger: LedgerEntry[] } {
  const ledger: LedgerEntry[] = [{ seq: 1, at: '2026-01-01T00:00:00Z', change: { kind: 'run.opened', lane, settings: {} } }];
  let run = project('wi_1', undefined, ledger[0]);
  changes.forEach((change, index) => { const entry = { seq: index + 2, at: '2026-01-01T00:00:01Z', change }; run = project('wi_1', run, entry); ledger.push(entry); });
  return { run: run!, ledger };
}
function state(h: { run: Run; ledger: LedgerEntry[] }, options: { claimed?: boolean; projectMapped?: boolean; finishReason?: string } = {}, extra: Parameters<typeof deriveCardStatus>[0] = {}) {
  const facts = localRunFacts(h.run, h.ledger, { claimed: options.claimed ?? true, projectMapped: options.projectMapped ?? true, ...(options.finishReason ? { finishReason: options.finishReason } : {}) });
  return deriveCardStatus({ aiStatus: 'running', run: facts, ...extra });}
const parked = (why: string): Change => ({ kind: 'decision', action: 'park', why }), started = (session = 'sess_1'): Change => ({ kind: 'step.started', step: 'build', session }),
  ended = (session = 'sess_1', cause = 'done'): Change => ({ kind: 'step.ended', session, cause });
test('wrapping on a finished run whose claim remains, with push and close failure reasons', () => {
  const done = history(started(), ended(), { kind: 'decision', action: 'done', why: '完成' });
  assert.deepEqual([state(done, { finishReason: '推送失败：remote rejected' }), state(done, { finishReason: '关票失败：AIHub down' }),
    state(history(started(), ended(), { kind: 'decision', action: 'fail', why: '测试挂了' }))],
  [{ status: 'wrapping', group: 'running', reason: '推送失败：remote rejected' }, { status: 'wrapping', group: 'running', reason: '关票失败：AIHub down' },
    { status: 'wrapping', group: 'running', reason: '测试挂了' }]);
});
test('a question wins over leave-waiting but a finished run wins over the question', () => {
  assert.deepEqual([state(history(started()), {}, { hasQuestion: true }), state(history(started(), ended(), { kind: 'decision', action: 'done', why: '完成' }), {}, { hasQuestion: true })?.status],
    [{ status: 'awaiting_answer', group: 'waiting' }, 'wrapping']);
});
test('a step whose test command waits for an exclusive check says so on its running card', () => {
  const h = history(started());
  const reason = gatedReason({ who: 'polyforge#973 verify', wi: 'wi_973' }, 'held');
  const facts = localRunFacts(h.run, h.ledger, { claimed: true, projectMapped: true, gated: reason });
  assert.deepEqual(deriveCardStatus({ run: facts }), { status: 'running', group: 'running', reason });
});
test('gatedReason formats held and waiting exclusive reasons for tickets, ops commands and unknown holders', () => {
  assert.equal(gatedReason({ who: 'polyforge#973 verify', wi: 'wi_973' }, 'held'), '排队等机器：polyforge#973 的检查正独占');
  assert.equal(gatedReason({ who: 'polyforge#973 verify', wi: 'wi_973' }), '排队等机器：polyforge#973 的检查正独占');
  assert.equal(gatedReason({ who: 'polyforge#973 verify', wi: 'wi_973' }, 'waiting'), '排队等机器：polyforge#973 的检查也在排队等独占');
  assert.equal(gatedReason({ who: 'pf ops exclusive' }, 'held'), '排队等机器：pf ops exclusive 正独占');
  assert.equal(gatedReason({ who: 'pf ops exclusive' }, 'waiting'), '排队等机器：pf ops exclusive 也在排队等独占');
  assert.equal(gatedReason(undefined, 'held'), '排队等机器：有独占检查在跑');
  assert.equal(gatedReason({ who: '' }, 'held'), '排队等机器：有独占检查在跑');
  assert.equal(gatedReason({ who: '   ' }, 'held'), '排队等机器：有独占检查在跑');
  assert.equal(gatedReason(undefined, 'waiting'), '排队等机器：有独占检查在排队');
  assert.equal(gatedReason({ who: '' }, 'waiting'), '排队等机器：有独占检查在排队');
  assert.equal(gatedReason({ who: '   ' }, 'waiting'), '排队等机器：有独占检查在排队');
});
test('a step or butler that waits for its allowance keeps its card running, with when it goes on; the owner\'s pause drops it', () => {
  const quota = { step: 'butler', until: '2026-12-27T16:05:00.000Z' };
  const card = ({ run, ledger }: ReturnType<typeof history>) => deriveCardStatus({ run: localRunFacts(run, ledger, { claimed: true, projectMapped: true, quota }) });
  assert.deepEqual([card(history(started())), card(history(started(), ended(), parked('owner 暂停')))],
    [{ status: 'running', group: 'running', quota }, { status: 'paused', group: 'running' }]);
});
test('a manual pause, rework exhaustion, an old accept and executing runs map from the ledger', () => {
  assert.deepEqual([state(history(started(), ended(), parked('owner 暂停'))),
    state(history(started(), ended(), { kind: 'decision', action: 'rework', target: 'build', why: '测试没过' })),
    state(history(started(), ended(), { kind: 'decision', action: 'accept', why: '送验' })), state(history(started()))],
  [{ status: 'paused', group: 'running' }, { status: 'awaiting_answer', group: 'waiting', reason: '返工次数已用完：测试没过' },
    { status: 'running', group: 'running' }, { status: 'running', group: 'running' }]);
});
test('a resumed run that starts a step again is running, not still parked', () => {
  const h = history(started(), ended(), parked('engine: exit 1'), { kind: 'run.resumed' }, started('sess_2'));
  assert.deepEqual(state(h), { status: 'running', group: 'running' });
});
test('an unmapped park is 出错搁置 with its reason', () => {
  assert.deepEqual(state(history(started(), ended(), parked('step failed')), { projectMapped: false }),
    { status: 'parked', group: 'waiting', reason: '项目 p 在这台机器上没有对应的工作空间' });
});
test('a ticket an earlier host stopped without a question, its claim let go, is still 出错搁置', () => {
  const old = history(started(), ended('sess_1', 'exit_other'), Object.assign(parked('engine: exit 1'), { asked: true }));
  assert.deepEqual(state(old, { claimed: false }, { aiStatus: 'parked' }), { status: 'parked', group: 'waiting' });
});
test('the host\'s own park is 停票等你 with its question, an ordinary question stays 等你回答', () => {
  const stuck = history(started(), ended('sess_1', 'exit_other'), parked('stuck: 没有进展'));
  assert.deepEqual([state(stuck), state(stuck, {}, { hasQuestion: true })], [{ status: 'stuck', group: 'waiting' }, { status: 'stuck', group: 'waiting' }]);
  assert.deepEqual(state(history(started(), ended(), parked('question: 选哪个')), {}, { hasQuestion: true }), { status: 'awaiting_answer', group: 'waiting' });
  assert.equal(state(history(started(), ended(), parked('stuck: 没有进展'), { kind: 'run.resumed' }))?.status, 'running');
  assert.equal(state(history(started(), ended(), parked('stuck: 没有进展'), { kind: 'run.resumed' }, parked('owner 暂停')))?.status, 'paused');
});
test('a ticket butler that is down shows why, whatever its run waits for', () => {
  const h = history(started());
  const facts = (butler: { state: string; reason?: string; sessionId?: string }) => localRunFacts(h.run, h.ledger, { claimed: true, projectMapped: true, butler });
  assert.deepEqual(facts({ state: 'no-model', reason: '没有模型' }).butler, { state: 'no-model', reason: '没有模型' });
  assert.deepEqual(facts({ state: 'running', sessionId: 's1' }).butler, { state: 'running', sessionId: 's1' });
  assert.deepEqual(deriveCardStatus({ run: facts({ state: 'stopped', reason: '拉不起来' }) }),
    { status: 'butler_down', group: 'waiting', reason: '拉不起来', retry: 'butler' });
  assert.deepEqual(['starting', 'restarting', 'running'].map(state => deriveCardStatus({ run: facts({ state }) })?.status),
    ['butler_starting', 'butler_starting', 'running']);
});
test('a run returned to its draft is a draft, a finished old run makes no card, and the last rows fill from host facts', () => {
  assert.equal(state(history(started(), ended(), parked('replan')), { claimed: false }, { aiStatus: 'draft' })?.status, 'draft');
  assert.equal(state(history(started(), ended(), { kind: 'decision', action: 'done', why: '完成' }), { claimed: false }), undefined);
  assert.deepEqual([deriveCardStatus({ manualState: 'paused' }), deriveCardStatus({ submitted: { waiting: false } }),
    deriveCardStatus({ aiStatus: 'ready', ready: { workflow: false, waitsOnOwner: true, read: true, blockers: [] } }),
    deriveCardStatus({ aiStatus: 'needs_owner' }), deriveCardStatus({ aiStatus: 'parked' })],
  [undefined, { status: 'queued', group: 'queue' },
    { status: 'awaiting_check', group: 'queue', reason: '已经做完，等你核对；核对通过后关工单' },
    { status: 'awaiting_analysis', group: 'queue' }, { status: 'parked', group: 'waiting' }]);
});

test('localRunFacts reports frozen workflow name, version, step rank, total steps, rework rewind and preparing state', () => {
  const multiLane = {
    project: 'p', slug: 'p#9',
    lane_version: '20270101.2',
    lane_pin: { source: 'workspace', name: 'custom-dev', version: 0, hash: `sha256:${'a'.repeat(64)}` },
    header: { lane: 'custom-dev', max_rework: 2, steps: [{ id: 'build', run: 'session' }, { id: 'review', run: 'session' }, { id: 'verify', run: 'session' }] },
  };
  const opened: LedgerEntry = { seq: 1, at: '2026-01-01T00:00:00Z', change: { kind: 'run.opened', lane: multiLane, settings: {} } };
  const play = (...changes: Change[]) => {
    const ledger: LedgerEntry[] = [opened];
    let run = project('wi_9', undefined, opened);
    changes.forEach((change, index) => {
      const entry = { seq: index + 2, at: '2026-01-01T00:00:01Z', change };
      run = project('wi_9', run, entry);
      ledger.push(entry);
    });
    return localRunFacts(run!, ledger, { claimed: true, projectMapped: true, openerName: '定时巡检' });
  };
  const preparing = play();
  assert.deepEqual([preparing.workflow, preparing.workflowVersion, preparing.step, preparing.stepIndex, preparing.stepCount, preparing.openerName],
    ['custom-dev', '20270101.2', undefined, undefined, 3, '定时巡检']);
  const skippedToThird = play(
    { kind: 'step.started', step: 'build', session: 's1' },
    { kind: 'step.handed_off', session: 's1' },
    { kind: 'decision', action: 'next', target: 'verify', why: 'skip review' },
    { kind: 'step.started', step: 'verify', session: 's2' },
  );
  assert.deepEqual([skippedToThird.step, skippedToThird.stepIndex, skippedToThird.stepCount], ['verify', 3, 3]);
  const rewound = play(
    { kind: 'step.started', step: 'build', session: 's1' },
    { kind: 'step.handed_off', session: 's1' },
    { kind: 'decision', action: 'next', target: 'verify', why: 'skip review' },
    { kind: 'step.started', step: 'verify', session: 's2' },
    { kind: 'step.handed_off', session: 's2' },
    { kind: 'decision', action: 'rework', target: 'build', why: 'fix' },
  );
  assert.deepEqual([rewound.step, rewound.stepIndex, rewound.stepCount], ['build', 1, 3]);
});

test('localRunFacts excludes conditional branch steps from main-path stepCount and omits stepIndex on them', () => {
  const developShaped = {
    project: 'p', slug: 'p#10',
    header: {
      lane: 'develop',
      max_rework: 2,
      steps: [
        { id: 'build', run: 'session' },
        { id: 'review', run: 'session', next: [{ to: 'sync', when: '全部审过' }] },
        { id: 'sync', run: 'tool:sync' },
        { id: 'verify', run: 'scripts/verify.ts', next: [{ to: 'publish', when: '全部通过' }, { to: 'diagnose', when: '没过' }] },
        { id: 'diagnose', run: 'session', next: [{ to: 'publish', when: '补跑通过' }] },
        { id: 'publish', run: 'tool:publish' },
        { id: 'merge', run: 'tool:merge' },
      ],
    },
  };
  const opened: LedgerEntry = { seq: 1, at: '2026-01-01T00:00:00Z', change: { kind: 'run.opened', lane: developShaped, settings: {} } };
  const play = (...changes: Change[]) => {
    const ledger: LedgerEntry[] = [opened];
    let run = project('wi_10', undefined, opened);
    changes.forEach((change, index) => {
      const entry = { seq: index + 2, at: '2026-01-01T00:00:01Z', change };
      run = project('wi_10', run, entry);
      ledger.push(entry);
    });
    return localRunFacts(run!, ledger, { claimed: true, projectMapped: true });
  };
  const atPublish = play({ kind: 'tool.started', tool: 'publish', step: 'publish' });
  assert.deepEqual([atPublish.step, atPublish.stepIndex, atPublish.stepCount], ['publish', 5, 6]);
  const atDiagnose = play({ kind: 'step.started', step: 'diagnose', session: 's_diag' });
  assert.deepEqual([atDiagnose.step, atDiagnose.stepIndex, atDiagnose.stepCount], ['diagnose', undefined, 6]);
  const atMerge = play({ kind: 'tool.started', tool: 'merge', step: 'merge' });
  assert.deepEqual([atMerge.step, atMerge.stepIndex, atMerge.stepCount], ['merge', 6, 6]);
});
