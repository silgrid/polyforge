import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { RunsScope, type Harness } from '@polyforge/contract';
import { createMailbox, type Message } from '@polyforge/messaging';
import type { StoredLetter } from '@polyforge/messaging/host';
import type { LiveRunState, Session } from '@polyforge/session/host';
import { project, type LaneSnapshot, type LedgerEntry, type Run, type WorkflowLedgerSource } from '@polyforge/workflow/host';
import {
  dashboardTicketTrail,
  dashboardWork,
  recordTicketSession,
  runPlaceOf,
  waitingTickets,
  type DashboardWorkSource,
  type TicketHubSource,
} from '../src/index.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const BASE = Date.UTC(2026, 11, 31, 8, 0, 0);

const noopLog = () => {};
const iso = (ms: number) => new Date(ms).toISOString();

function tempState(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'pf-dashboard-work-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeTurns(state: string, rows: readonly Record<string, unknown>[]): void {
  const dir = join(state, 'turns');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '2026-12.jsonl'), `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);
}

function makeSession(id: string, extra: Partial<Session> = {}): Session {
  return {
    id,
    harness: 'claude',
    cwd: '/tmp/ws',
    createdAt: BASE,
    inFlight: false,
    ...extra,
  };
}

function makeLane(
  lane: string,
  steps: { id: string; run: string }[],
  extra: Record<string, unknown> = {},
): LaneSnapshot {
  return {
    project: 'shop',
    header: { lane, max_rework: 3, steps },
    ...extra,
  };
}

function replayLedger(wi: string, changes: readonly { at: number; change: LedgerEntry['change'] }[]): { run: Run; ledger: LedgerEntry[] } {
  const ledger: LedgerEntry[] = [];
  let run: Run | undefined;
  for (const item of changes) {
    const entry: LedgerEntry = { seq: ledger.length + 1, at: iso(item.at), change: item.change };
    run = project(wi, run, entry);
    ledger.push(entry);
  }
  return { run: run!, ledger };
}

function makeGuard(records: readonly { run: Run; ledger: LedgerEntry[] }[]): WorkflowLedgerSource {
  const byId = new Map(records.map(r => [r.run.wi, r.ledger]));
  return {
    list: () => records.map(r => r.run),
    ledger: wi => byId.get(wi) ?? [],
  };
}

function makeSource(opts: {
  state: string;
  sessions?: readonly Session[];
  hubs?: ReadonlyMap<string, TicketHubSource>;
  letters?: readonly StoredLetter[];
  live?: Readonly<Record<string, LiveRunState>>;
  agentNames?: Readonly<Record<string, string>>;
  now?: number;
}): DashboardWorkSource {
  const map = new Map((opts.sessions ?? []).map(session => [session.id, session]));
  return {
    state: opts.state,
    store: { sessions: map },
    hubs: opts.hubs ?? new Map(),
    letters: () => opts.letters ?? [],
    liveState: id => opts.live?.[id],
    agentName: id => opts.agentNames?.[id],
    now: () => opts.now ?? BASE + 6 * HOUR,
  };
}

function letterOf(overrides: Partial<Message> & Pick<Message, 'id' | 'from' | 'to' | 'at' | 'text'>): StoredLetter {
  const message: Message = { read: true, status: 'delivered', ...overrides };
  return { address: message.to, message };
}

test('dispatches to the same child session across a handover count as 4 rounds and list every dispatch in order without leaking letter bodies', async t => {
  const state = tempState(t);
  const mailState = tempState(t);
  const secretBodies = ['SECRET_ROUND_1', 'SECRET_ROUND_2', 'SECRET_ROUND_3', 'SECRET_ROUND_4', 'SECRET_REPLY_1'];

  recordTicketSession(state, { at: BASE + 1 * MIN, hub: 'team', wi: 'wi_1', session: 'm_main', how: 'claim' }, noopLog);
  recordTicketSession(state, { at: BASE + 2 * MIN, hub: 'team', wi: 'wi_1', session: 'c_old', how: 'start', by: 'm_main' }, noopLog);

  let handed = false;
  const mailbox = createMailbox({
    state: mailState,
    bus: { publish() {}, snapshotOf() {} },
    projectOf: () => undefined,
    agent: id => ({
      m_main: { name: '商城改版' },
      c_old: { name: '写代码', startedBy: 'm_main' },
      c_new: { name: '写代码', startedBy: 'm_main' },
    }[id]),
    heir: id => (handed && id === 'c_old' ? 'c_new' : id),
    admitMail: async () => ({ outcome: 'accepted' }),
  });

  const mainBox = mailbox.local({ kind: 'agent', address: 'session:m_main' });
  const oldBox = mailbox.local({ kind: 'agent', address: 'session:c_old' });
  const newBox = mailbox.local({ kind: 'agent', address: 'session:c_new' });

  const d1 = await mainBox.send({ to: 'session:c_old', text: secretBodies[0]!, at: iso(BASE + 2 * MIN) });
  const r1 = await oldBox.reply(d1.id, { text: secretBodies[4]!, at: iso(BASE + 8 * MIN) });
  const d2 = await mainBox.reply(r1.id, { text: secretBodies[1]!, at: iso(BASE + 10 * MIN) });
  handed = true;
  const d3 = await mainBox.send({ to: 'session:c_new', text: secretBodies[2]!, at: iso(BASE + 20 * MIN) });
  const d4 = await mainBox.send({ to: 'session:c_new', text: secretBodies[3]!, at: iso(BASE + 30 * MIN) });
  await newBox.send({ to: 'session:m_main', text: 'SECRET_BACK', at: iso(BASE + 31 * MIN) });

  const allLetters = mailbox.all();
  assert.equal(allLetters.some(row => row.message.to === 'session:c_old'), true);
  const extraLetters: StoredLetter[] = [
    ...allLetters,
    letterOf({ id: 'failed_task', from: 'session:m_main', to: 'session:c_new', at: iso(BASE + 25 * MIN), text: 'SECRET_FAIL', task: 'own', status: 'failed' }),
    letterOf({ id: 'notice_task', from: 'session:m_main', to: 'session:c_new', at: iso(BASE + 26 * MIN), text: 'SECRET_NOTICE', task: 'own', notice: true }),
    { address: 'session:c_new', message: { ...allLetters.find(row => row.message.id === d1.id)!.message } },
  ];

  writeTurns(state, [
    { turn: 't1', at: BASE + 2 * MIN, session: 'c_old', harness: 'claude', openedBy: 'letter', letter: d1.id, agent: 'code', startedBy: 'm_main' },
    { turn: 't1', at: BASE + 7 * MIN, how: 'done' },
    { turn: 't2', at: BASE + 10 * MIN, session: 'c_old', harness: 'claude', openedBy: 'letter', letter: d2.id, agent: 'code', startedBy: 'm_main' },
    { turn: 't2', at: BASE + 14 * MIN, how: 'done' },
    { at: BASE + 15 * MIN, from: 'c_old', to: 'c_new' },
    { turn: 't2b', at: BASE + 15 * MIN, session: 'c_new', harness: 'codex', openedBy: 'own', agent: 'code', startedBy: 'm_main' },
    { turn: 't2b', at: BASE + 18 * MIN, how: 'done' },
    { turn: 't3', at: BASE + 20 * MIN, session: 'c_new', harness: 'codex', openedBy: 'letter', letter: d3.id, agent: 'code', startedBy: 'm_main' },
    { turn: 't3', at: BASE + 24 * MIN, how: 'failed', reason: 'rate' },
    { turn: 't4', at: BASE + 30 * MIN, session: 'c_new', harness: 'codex', openedBy: 'letter', letter: d4.id, agent: 'code', startedBy: 'm_main' },
  ]);

  const source = makeSource({
    state,
    sessions: [
      makeSession('m_main', { title: '商城改版', harness: 'claude' }),
      makeSession('c_new', { title: '写优惠券', harness: 'codex', agent: { id: 'code', name: '写代码', prompt: '' }, startedBy: 'm_main' }),
    ],
    letters: extraLetters,
    live: { c_new: 'running' },
    now: BASE + 40 * MIN,
  });

  const workReply = dashboardWork(source, { from: BASE, to: BASE + HOUR });
  assert.equal(workReply.since, BASE + 1 * MIN);
  assert.equal(workReply.work.length, 1);

  const item = workReply.work[0]!;
  assert.equal(item.hub, 'team');
  assert.equal(item.wi, 'wi_1');
  assert.deepEqual(item.main, { session: 'm_main', title: '商城改版' });
  assert.equal(item.steps, undefined);
  assert.equal(item.wait, undefined);
  assert.equal(item.rounds, 4);
  assert.equal(item.returned, 0);
  assert.equal(item.moved, BASE + 40 * MIN);
  assert.deepEqual(item.sessions, [
    { session: 'c_new', name: '写代码', harness: 'codex', at: BASE + 2 * MIN, live: true },
  ]);

  const trailReply = dashboardTicketTrail(source, { hub: 'team', wi: 'wi_1' });
  assert.equal(trailReply.pruned, undefined);
  assert.deepEqual(trailReply.rows, [
    { at: BASE + 1 * MIN, kind: 'claimed', from: '商城改版', session: 'm_main', harness: 'claude' },
    { at: BASE + 2 * MIN, end: BASE + 7 * MIN, kind: 'start', from: '商城改版', to: '写代码', session: 'c_new', harness: 'codex', round: 1, state: 'done' },
    { at: BASE + 10 * MIN, end: BASE + 18 * MIN, kind: 'start', from: '商城改版', to: '写代码', session: 'c_new', harness: 'codex', round: 2, state: 'done' },
    { at: BASE + 20 * MIN, end: BASE + 24 * MIN, kind: 'start', from: '商城改版', to: '写代码', session: 'c_new', harness: 'codex', round: 3, state: 'failed', why: 'rate' },
    { at: BASE + 30 * MIN, kind: 'start', from: '商城改版', to: '写代码', session: 'c_new', harness: 'codex', round: 4, state: 'running' },
  ]);

  const serialized = JSON.stringify({ workReply, trailReply });
  for (const secret of [...secretBodies, 'SECRET_BACK', 'SECRET_FAIL', 'SECRET_NOTICE']) {
    assert.equal(serialized.includes(secret), false, `leaked ${secret}`);
  }
});

test('workflow ticket merges describeRun progress, step failure reasons, wait state, rework count, and helper agents spawned by a step', t => {
  const state = tempState(t);
  const lane = makeLane('develop', [
    { id: 'code', run: 'session' },
    { id: 'review', run: 'session' },
    { id: 'merge', run: 'tool:merge' },
  ]);

  const activeWf = replayLedger('wi_wf1', [
    { at: BASE + 1 * MIN, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + 2 * MIN, change: { kind: 'step.started', step: 'code', session: 's_code' } },
    { at: BASE + 8 * MIN, change: { kind: 'step.handed_off', session: 's_code' } },
    { at: BASE + 9 * MIN, change: { kind: 'step.started', step: 'review', session: 's_rev' } },
    { at: BASE + 16 * MIN, change: { kind: 'step.handed_off', session: 's_rev' } },
    { at: BASE + 17 * MIN, change: { kind: 'decision', action: 'rework', target: 'code', why: 'missing edge tests' } },
    { at: BASE + 18 * MIN, change: { kind: 'step.started', step: 'code', session: 's_code' } },
    { at: BASE + 24 * MIN, change: { kind: 'step.handed_off', session: 's_code' } },
    { at: BASE + 25 * MIN, change: { kind: 'decision', action: 'park', question: '先算优惠券还是满减？', why: 'need owner' } },
  ]);

  const failedWf = replayLedger('wi_wf2', [
    { at: BASE + 2 * MIN, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + 3 * MIN, change: { kind: 'step.started', step: 'code', session: 's_fail' } },
    { at: BASE + 6 * MIN, change: { kind: 'step.ended', session: 's_fail', cause: 'exit' } },
    { at: BASE + 7 * MIN, change: { kind: 'decision', action: 'fail', why: 'step crashed' } },
  ]);

  recordTicketSession(state, { at: BASE + 1 * MIN, hub: 'team', wi: 'wi_wf1', session: 'm_old', how: 'submit' }, noopLog);
  recordTicketSession(state, { at: BASE + 10 * MIN, hub: 'team', wi: 'wi_wf1', session: 's_help', how: 'start', by: 's_rev' }, noopLog);

  writeTurns(state, [
    { turn: 'tf', at: BASE + 3 * MIN, session: 's_fail', harness: 'pi', openedBy: 'workflow', step: 'team/wi_wf2/code' },
    { turn: 'tf', at: BASE + 6 * MIN, how: 'failed', reason: 'quota' },
    { turn: 'th1', at: BASE + 10 * MIN, session: 's_help', harness: 'antigravity', openedBy: 'letter', letter: 'lh1', agent: 'look', startedBy: 's_rev' },
    { turn: 'th1', at: BASE + 12 * MIN, how: 'done' },
    { turn: 'th2', at: BASE + 13 * MIN, session: 's_help', harness: 'antigravity', openedBy: 'letter', letter: 'lh2', agent: 'look', startedBy: 's_rev' },
    { turn: 'th2', at: BASE + 15 * MIN, how: 'done' },
  ]);

  const letters: StoredLetter[] = [
    letterOf({ id: 'lh1', from: 'session:s_rev', to: 'session:s_help', at: iso(BASE + 10 * MIN), text: 'check 1', task: 'own' }),
    letterOf({ id: 'lh2', from: 'session:s_rev', to: 'session:s_help', at: iso(BASE + 13 * MIN), text: 'check 2', task: 'own' }),
  ];

  const source = makeSource({
    state,
    sessions: [
      makeSession('m_old', { title: '旧主会话', harness: 'claude', handedTo: 'm_now' }),
      makeSession('m_now', { title: '商城改版', harness: 'claude' }),
      makeSession('s_code', { dispatch: 'step', harness: 'claude', agent: { id: 'coder', name: '写代码', prompt: '' } }),
      makeSession('s_rev', { dispatch: 'step', harness: 'codex' }),
      makeSession('s_fail', { dispatch: 'step', harness: 'pi' }),
      makeSession('s_help', { harness: 'antigravity', agent: { id: 'look', name: '界面走查', prompt: '' }, startedBy: 's_rev' }),
    ],
    hubs: new Map([['team', { guard: makeGuard([activeWf, failedWf]) }]]),
    letters,
    now: BASE + 30 * MIN,
  });

  const workReply = dashboardWork(source, { from: BASE, to: BASE + HOUR });
  const byWi = new Map(workReply.work.map(item => [item.wi, item]));

  const wf1 = byWi.get('wi_wf1')!;
  assert.deepEqual(wf1.main, { session: 'm_now', title: '商城改版' });
  assert.deepEqual(wf1.steps, [
    { name: 'code', state: 'wait' },
    { name: 'review', state: 'next' },
    { name: 'merge', state: 'next' },
  ]);
  assert.deepEqual(wf1.wait, { what: '先算优惠券还是满减？', at: BASE + 25 * MIN });
  assert.equal(wf1.rounds, 2);
  assert.equal(wf1.returned, 1);
  assert.equal(wf1.moved, BASE + 25 * MIN);
  assert.deepEqual(wf1.sessions, [
    { session: 's_code', name: '写代码', harness: 'claude', at: BASE + 2 * MIN, step: 'code' },
    { session: 's_rev', name: 'review', harness: 'codex', at: BASE + 9 * MIN, step: 'review' },
    { session: 's_help', name: '界面走查', harness: 'antigravity', at: BASE + 10 * MIN },
  ]);

  const trail1 = dashboardTicketTrail(source, { hub: 'team', wi: 'wi_wf1' });
  assert.equal(trail1.pruned, undefined);
  assert.deepEqual(trail1.rows.map(row => [row.kind, row.at, row.step, row.to, row.round]), [
    ['claimed', BASE + 1 * MIN, undefined, undefined, undefined],
    ['start', BASE + 2 * MIN, 'code', '写代码', 1],
    ['start', BASE + 9 * MIN, 'review', 'review', 1],
    ['start', BASE + 10 * MIN, 'review', '界面走查', 1],
    ['start', BASE + 13 * MIN, 'review', '界面走查', 2],
    ['returned', BASE + 17 * MIN, 'review', 'code', 1],
    ['start', BASE + 18 * MIN, 'code', '写代码', 2],
    ['wait', BASE + 25 * MIN, 'code', undefined, undefined],
  ]);
  assert.equal(trail1.rows[3]!.from, 'review');
  assert.equal(trail1.rows[3]!.end, BASE + 12 * MIN);
  assert.equal(trail1.rows[3]!.state, 'done');
  assert.equal(trail1.rows[5]!.from, 'review');
  assert.equal(trail1.rows[5]!.to, 'code');
  assert.equal(trail1.rows[5]!.text, 'missing edge tests');
  assert.equal(trail1.rows[7]!.text, '先算优惠券还是满减？');

  const trail2 = dashboardTicketTrail(source, { hub: 'team', wi: 'wi_wf2' });
  assert.deepEqual(trail2.rows, [
    { at: BASE + 3 * MIN, end: BASE + 6 * MIN, kind: 'start', to: 'code', session: 's_fail', harness: 'pi', step: 'code', round: 1, state: 'failed', why: 'quota' },
    { at: BASE + 7 * MIN, kind: 'closed', state: 'failed', text: 'step crashed' },
  ]);
});

test('keeps open or stuck tickets across narrow time ranges, filters old closed tickets, excludes standalone workflow runs, and sets since to now when empty', t => {
  const state = tempState(t);
  const now = BASE + 10 * DAY;
  const lane = makeLane('develop', [{ id: 'code', run: 'session' }]);

  const stuckOpen = replayLedger('wi_stuck', [
    { at: BASE, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + 1 * MIN, change: { kind: 'step.started', step: 'code', session: 's_stuck' } },
  ]);
  const oldClosed = replayLedger('wi_old', [
    { at: BASE, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + 1 * MIN, change: { kind: 'step.started', step: 'code', session: 's_old' } },
    { at: BASE + 5 * MIN, change: { kind: 'step.handed_off', session: 's_old' } },
    { at: BASE + 6 * MIN, change: { kind: 'decision', action: 'done', why: 'done' } },
  ]);
  const standaloneRun = replayLedger('run_99', [
    { at: now - HOUR, change: { kind: 'run.opened', lane, settings: {} } },
    { at: now - 30 * MIN, change: { kind: 'step.started', step: 'code', session: 's_run' } },
  ]);

  const source = makeSource({
    state,
    sessions: [
      makeSession('s_stuck', { dispatch: 'step', harness: 'claude' }),
      makeSession('s_old', { dispatch: 'step', harness: 'claude' }),
      makeSession('s_run', { dispatch: 'step', harness: 'claude' }),
    ],
    hubs: new Map<string, TicketHubSource>([
      ['team', { guard: makeGuard([stuckOpen, oldClosed, standaloneRun]) }],
      [RunsScope.hub, { guard: makeGuard([standaloneRun]) }],
    ]),
    now,
  });

  const today = dashboardWork(source, { from: now - 6 * HOUR, to: now });
  assert.equal(today.since, now);
  assert.deepEqual(today.work.map(item => item.wi), ['wi_stuck']);

  const all = dashboardWork(source);
  assert.deepEqual(all.work.map(item => item.wi).sort(), ['wi_old', 'wi_stuck']);
});

test('marks pruned only when workflow turns exist without ledger, labels ad-hoc sessions by harness, and falls back to start row without letters', t => {
  const state = tempState(t);
  recordTicketSession(state, { at: BASE + 1 * MIN, hub: 'team', wi: 'wi_queued', session: 'm_gone', how: 'submit' }, noopLog);
  recordTicketSession(state, { at: BASE + 2 * MIN, hub: 'team', wi: 'wi_manual', session: 'm_live', how: 'claim' }, noopLog);
  recordTicketSession(state, { at: BASE + 3 * MIN, hub: 'team', wi: 'wi_manual', session: 's_adhoc', how: 'start', by: 'm_live' }, noopLog);
  recordTicketSession(state, { at: BASE + 4 * MIN, hub: 'team', wi: 'wi_manual', session: 's_gone', how: 'start', by: 'm_live' }, noopLog);

  writeTurns(state, [
    { turn: 'tg', at: BASE + 4 * MIN, session: 's_gone', harness: 'codex' as Harness, openedBy: 'letter', letter: 'missing_letter', agent: 'review', startedBy: 'm_live' },
    { turn: 'tg', at: BASE + 9 * MIN, how: 'stopped' },
    { turn: 'tb', at: BASE + 5 * MIN, session: 's_butler', harness: 'claude' as Harness, openedBy: 'own', butler: 'team/wi_turns_pruned' },
  ]);

  const source = makeSource({
    state,
    sessions: [
      makeSession('m_live', { title: '日常运维', harness: 'pi' }),
      makeSession('s_adhoc', { title: '临时任务', firstMessage: '给支付补单测', harness: 'codex', startedBy: 'm_live' }),
    ],
    hubs: new Map([['team', {
      guard: makeGuard([]),
      manual: { list: () => [{ work_item_id: 'wi_manual', slug: 'shop#2', project: 'shop', session_id: 'x', state: 'held', claimed_at: iso(BASE + 2 * MIN) }] },
    }]]),
    agentNames: { review: '代码审查' },
    now: BASE + 5 * DAY,
  });

  const queued = dashboardTicketTrail(source, { hub: 'team', wi: 'wi_queued' });
  assert.equal(queued.pruned, undefined);
  assert.deepEqual(queued.rows, [
    { at: BASE + 1 * MIN, kind: 'claimed', from: '已删的会话', session: 'm_gone' },
  ]);

  const turnsPruned = dashboardTicketTrail(source, { hub: 'team', wi: 'wi_turns_pruned' });
  assert.equal(turnsPruned.pruned, true);
  assert.deepEqual(turnsPruned.rows, []);

  const manualTrail = dashboardTicketTrail(source, { hub: 'team', wi: 'wi_manual' });
  assert.equal(manualTrail.pruned, undefined);
  assert.deepEqual(manualTrail.rows, [
    { at: BASE + 2 * MIN, kind: 'claimed', from: '日常运维', session: 'm_live', harness: 'pi' },
    { at: BASE + 3 * MIN, kind: 'start', from: '日常运维', to: '临时开的 Codex', session: 's_adhoc', harness: 'codex', round: 1 },
    { at: BASE + 4 * MIN, end: BASE + 9 * MIN, kind: 'start', from: '日常运维', to: '代码审查', session: 's_gone', harness: 'codex', round: 1, state: 'stopped' },
  ]);

  const narrow = dashboardWork(source, { from: BASE + 4 * DAY, to: BASE + 5 * DAY });
  assert.deepEqual(narrow.work.map(item => item.wi), ['wi_manual']);
  assert.equal(narrow.work[0]!.rounds, 1);
  assert.deepEqual(narrow.work[0]!.sessions, [
    { session: 's_adhoc', name: '临时开的 Codex', harness: 'codex', at: BASE + 3 * MIN },
    { session: 's_gone', name: '代码审查', harness: 'codex', at: BASE + 4 * MIN },
  ]);
});

test('reflects awaiting live state on workflow steps, broken turns on child sessions, and isolates dispatches per ticket', t => {
  const state = tempState(t);
  const lane = makeLane('develop', [{ id: 'code', run: 'session' }]);
  const liveWf = replayLedger('wi_live', [
    { at: BASE, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + 1 * MIN, change: { kind: 'step.started', step: 'code', session: 's_step_await' } },
  ]);

  recordTicketSession(state, { at: BASE + 2 * MIN, hub: 'team', wi: 'wi_broken', session: 'm_a', how: 'claim' }, noopLog);
  recordTicketSession(state, { at: BASE + 3 * MIN, hub: 'team', wi: 'wi_broken', session: 'c_broken', how: 'start', by: 'm_a' }, noopLog);
  recordTicketSession(state, { at: BASE + 4 * MIN, hub: 'team', wi: 'wi_other', session: 'm_a', how: 'claim' }, noopLog);

  writeTurns(state, [
    { turn: 'tb1', at: BASE + 3 * MIN, session: 'c_broken', harness: 'claude', openedBy: 'letter', letter: 'lb1', startedBy: 'm_a' },
  ]);

  const letters: StoredLetter[] = [
    letterOf({ id: 'lb1', from: 'session:m_a', to: 'session:c_broken', at: iso(BASE + 3 * MIN), text: 'secret', task: 'own' }),
    letterOf({ id: 'lb2', from: 'session:m_a', to: 'session:c_broken', at: iso(BASE + 5 * MIN), text: 'secret2', task: 'own' }),
  ];

  const source = makeSource({
    state,
    sessions: [
      makeSession('s_step_await', { dispatch: 'step', harness: 'claude' }),
      makeSession('m_a', { firstMessage: '整理接口', harness: 'claude' }),
      makeSession('c_broken', { firstMessage: '补测试', harness: 'claude', startedBy: 'm_a' }),
    ],
    hubs: new Map([['team', { guard: makeGuard([liveWf]) }]]),
    letters,
    live: { s_step_await: 'awaiting' },
    now: BASE + 10 * MIN,
  });

  const liveTrail = dashboardTicketTrail(source, { hub: 'team', wi: 'wi_live' });
  assert.deepEqual(liveTrail.rows, [
    { at: BASE + 1 * MIN, kind: 'start', to: 'code', session: 's_step_await', harness: 'claude', step: 'code', round: 1, state: 'awaiting' },
  ]);

  const brokenTrail = dashboardTicketTrail(source, { hub: 'team', wi: 'wi_broken' });
  assert.deepEqual(brokenTrail.rows, [
    { at: BASE + 2 * MIN, kind: 'claimed', from: '整理接口', session: 'm_a', harness: 'claude' },
    { at: BASE + 3 * MIN, kind: 'start', from: '整理接口', to: '临时开的 Claude Code', session: 'c_broken', harness: 'claude', round: 1, state: 'broken' },
    { at: BASE + 5 * MIN, kind: 'start', from: '整理接口', to: '临时开的 Claude Code', session: 'c_broken', harness: 'claude', round: 2 },
  ]);

  const workReply = dashboardWork(source, { from: BASE, to: BASE + HOUR });
  const byWi = new Map(workReply.work.map(item => [item.wi, item]));
  assert.equal(byWi.get('wi_broken')!.rounds, 2);
  assert.equal(byWi.get('wi_other')!.rounds, 0);
  assert.deepEqual(byWi.get('wi_other')!.sessions, []);
});

test('counts main last turn only for solo tickets, takes idle child last turn for moved, picks latest main across claim and submit, and does not treat live child as open', t => {
  const state = tempState(t);
  const now = BASE + 5 * DAY;
  const lane = makeLane('develop', [{ id: 'code', run: 'session' }]);

  const doneWithLiveChild = replayLedger('wi_done_live', [
    { at: BASE, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + 1 * MIN, change: { kind: 'step.started', step: 'code', session: 's_done_step' } },
    { at: BASE + 5 * MIN, change: { kind: 'step.handed_off', session: 's_done_step' } },
    { at: BASE + 6 * MIN, change: { kind: 'decision', action: 'done', why: 'shipped' } },
  ]);

  recordTicketSession(state, { at: BASE + 1 * MIN, hub: 'team', wi: 'wi_done_live', session: 'c_still_live', how: 'start', by: 's_done_step' }, noopLog);
  recordTicketSession(state, { at: BASE + 2 * MIN, hub: 'team', wi: 'wi_solo', session: 'm_solo', how: 'claim' }, noopLog);
  recordTicketSession(state, { at: BASE + 2 * MIN, hub: 'team', wi: 'wi_waiting_slot', session: 'm_solo', how: 'submit' }, noopLog);
  recordTicketSession(state, { at: BASE + 2 * MIN, hub: 'team', wi: 'wi_delegated', session: 'm_solo', how: 'claim' }, noopLog);
  recordTicketSession(state, { at: BASE + 3 * MIN, hub: 'team', wi: 'wi_delegated', session: 'c_idle', how: 'start', by: 'm_solo' }, noopLog);
  recordTicketSession(state, { at: BASE + 1 * MIN, hub: 'team', wi: 'wi_handoff', session: 'm_first', how: 'claim' }, noopLog);
  recordTicketSession(state, { at: BASE + 4 * MIN, hub: 'team', wi: 'wi_handoff', session: 'm_second', how: 'submit' }, noopLog);

  writeTurns(state, [
    { turn: 'tm', at: BASE + 9 * HOUR, session: 'm_solo', harness: 'claude', openedBy: 'user' },
    { turn: 'tm', at: BASE + 10 * HOUR, how: 'done' },
    { turn: 'tc', at: BASE + 3 * MIN, session: 'c_idle', harness: 'codex', openedBy: 'letter', letter: 'l_idle', agent: 'code', startedBy: 'm_solo' },
    { turn: 'tc', at: BASE + 25 * MIN, how: 'done' },
  ]);

  const source = makeSource({
    state,
    sessions: [
      makeSession('s_done_step', { dispatch: 'step', harness: 'claude' }),
      makeSession('c_still_live', { harness: 'codex', agent: { id: 'code', name: '写代码', prompt: '' }, startedBy: 's_done_step' }),
      makeSession('m_solo', { title: '主会话自做', harness: 'claude' }),
      makeSession('c_idle', { harness: 'codex', agent: { id: 'code', name: '写代码', prompt: '' }, startedBy: 'm_solo' }),
      makeSession('m_first', { title: '先领的会话', harness: 'claude' }),
      makeSession('m_second', { title: '后提交的会话', harness: 'pi' }),
    ],
    hubs: new Map([['team', { guard: makeGuard([doneWithLiveChild]) }]]),
    letters: [
      letterOf({ id: 'l_idle', from: 'session:m_solo', to: 'session:c_idle', at: iso(BASE + 3 * MIN), text: 'do it', task: 'own' }),
    ],
    live: { c_still_live: 'running' },
    now,
  });

  const all = dashboardWork(source);
  const byWi = new Map(all.work.map(item => [item.wi, item]));
  assert.equal(byWi.get('wi_solo')!.moved, BASE + 10 * HOUR);
  assert.equal(byWi.get('wi_waiting_slot')!.moved, BASE + 2 * MIN);
  assert.equal(byWi.get('wi_delegated')!.moved, BASE + 25 * MIN);
  assert.deepEqual(byWi.get('wi_handoff')!.main, { session: 'm_second', title: '后提交的会话' });

  const whileMainRuns = dashboardWork({ ...source, liveState: id => (id === 'm_solo' ? 'running' : undefined) });
  assert.equal(whileMainRuns.work.find(item => item.wi === 'wi_solo')!.moved, now);

  const midWindow = dashboardWork(source, { from: BASE + 1 * DAY, to: BASE + 2 * DAY });
  assert.equal(midWindow.work.some(item => item.wi === 'wi_done_live'), false);
});

test('runPlaceOf resolves standalone runs and tickets via guard.placeOf and waitingTickets collects questions and owner waits', () => {
  const cells = new Map([
    [RunsScope.hub, {
      guard: {
        placeOf: (wi: string) => (wi === 'run_1' ? { project: RunsScope.project, boundTo: 'team/ops' } : wi === 'run_2' ? { project: RunsScope.project } : undefined),
      },
    }],
    ['team', {
      guard: {
        placeOf: (wi: string) => (wi === 'wi_101' ? { project: 'shop' } : undefined),
      },
    }],
  ]);

  assert.equal(runPlaceOf(cells, RunsScope.hub, 'run_1'), 'team/ops');
  assert.equal(runPlaceOf(cells, RunsScope.hub, 'run_2'), undefined);
  assert.equal(runPlaceOf(cells, 'team', 'wi_101'), 'team/shop');
  assert.equal(runPlaceOf(cells, 'team', 'wi_missing'), undefined);
  assert.equal(runPlaceOf(cells, 'unknown', 'wi_101'), undefined);

  assert.deepEqual(
    waitingTickets({
      questions: ['wi_q'],
      runs: [
        { wi: 'wi_need', status: 'needs_owner' },
        { wi: 'wi_await', status: 'active', awaiting: 'owner' },
        { wi: 'wi_busy', status: 'active', awaiting: 'session' },
      ],
      manual: [],
      submitted: [],
      queues: [],
    } as never),
    new Set(['wi_q', 'wi_need', 'wi_await']),
  );
  assert.deepEqual(waitingTickets(undefined), new Set());
});
