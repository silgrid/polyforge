import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RunsScope, type FailReason } from '@polyforge/contract';
import {
  describeRun,
  project,
  workflowTasks,
  type LaneSnapshot,
  type LedgerEntry,
  type Run,
  type WorkflowLedgerSource,
} from '@polyforge/workflow/host';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const BASE = Date.UTC(2026, 11, 20, 8, 0, 0);

const iso = (ms: number) => new Date(ms).toISOString();
const same = (id: string) => id;

function makeLane(
  lane: string,
  steps: { id: string; run: string; brief?: string }[],
  extra: Record<string, unknown> = {},
): LaneSnapshot {
  return {
    project: RunsScope.project,
    header: { lane, max_rework: 2, steps },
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

function makeSource(records: readonly { run: Run; ledger: LedgerEntry[] }[]): WorkflowLedgerSource {
  const byId = new Map(records.map(r => [r.run.wi, r.ledger]));
  return {
    list: () => records.map(r => r.run),
    ledger: wi => byId.get(wi) ?? [],
  };
}

test('a run reworked twice before finishing reports returned 2, state done, last-round step times, last start session, and excludes ticket runs', () => {
  const lane = makeLane('night', [
    { id: 'write', run: 'session' },
    { id: 'check', run: 'session' },
  ], { boundTo: 'team/ops' });

  const reworked = replayLedger('run_1', [
    { at: BASE, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + 1 * MIN, change: { kind: 'step.started', step: 'write', session: 's-w1' } },
    { at: BASE + 5 * MIN, change: { kind: 'step.handed_off', session: 's-w1' } },
    { at: BASE + 6 * MIN, change: { kind: 'step.started', step: 'check', session: 's-c1' } },
    { at: BASE + 9 * MIN, change: { kind: 'step.handed_off', session: 's-c1' } },
    { at: BASE + 10 * MIN, change: { kind: 'decision', action: 'rework', target: 'write', why: 'missing edge case' } },
    { at: BASE + 11 * MIN, change: { kind: 'step.started', step: 'write', session: 's-w1' } },
    { at: BASE + 16 * MIN, change: { kind: 'step.handed_off', session: 's-w1' } },
    { at: BASE + 17 * MIN, change: { kind: 'step.started', step: 'check', session: 's-c1' } },
    { at: BASE + 20 * MIN, change: { kind: 'step.handed_off', session: 's-c1' } },
    { at: BASE + 21 * MIN, change: { kind: 'decision', action: 'rework', target: 'write', why: 'fix naming' } },
    { at: BASE + 22 * MIN, change: { kind: 'step.started', step: 'write', session: 's-w1' } },
    { at: BASE + 25 * MIN, change: { kind: 'step.handed_off', session: 's-w1' } },
    { at: BASE + 26 * MIN, change: { kind: 'step.started', step: 'check', session: 's-c1' } },
    { at: BASE + 30 * MIN, change: { kind: 'step.handed_off', session: 's-c1' } },
    { at: BASE + 31 * MIN, change: { kind: 'decision', action: 'done', why: 'all green' } },
  ]);

  const endsOnFirstSession = replayLedger('run_2', [
    { at: BASE + 2 * MIN, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + 3 * MIN, change: { kind: 'step.started', step: 'write', session: 's-w2' } },
    { at: BASE + 4 * MIN, change: { kind: 'step.handed_off', session: 's-w2' } },
    { at: BASE + 5 * MIN, change: { kind: 'step.started', step: 'check', session: 's-c2' } },
    { at: BASE + 6 * MIN, change: { kind: 'step.handed_off', session: 's-c2' } },
    { at: BASE + 7 * MIN, change: { kind: 'decision', action: 'rework', target: 'write', why: 'polish' } },
    { at: BASE + 8 * MIN, change: { kind: 'step.started', step: 'write', session: 's-w2' } },
    { at: BASE + 9 * MIN, change: { kind: 'step.handed_off', session: 's-w2' } },
    { at: BASE + 10 * MIN, change: { kind: 'decision', action: 'done', why: 'done after write' } },
  ]);

  const ticketLane = makeLane('develop', [{ id: 'build', run: 'session' }], { project: 'shop' });
  const ticketRun = replayLedger('wi_42', [
    { at: BASE + 2 * MIN, change: { kind: 'run.opened', lane: ticketLane, settings: {} } },
    { at: BASE + 3 * MIN, change: { kind: 'step.started', step: 'build', session: 's-t1' } },
    { at: BASE + 8 * MIN, change: { kind: 'step.handed_off', session: 's-t1' } },
    { at: BASE + 9 * MIN, change: { kind: 'decision', action: 'done', why: 'shipped' } },
  ]);

  const reply = workflowTasks({
    source: makeSource([reworked, endsOnFirstSession, ticketRun]),
    from: BASE - HOUR,
    to: BASE + HOUR,
    before: BASE - 3 * HOUR,
    heir: same,
  });

  assert.equal(reply.since, undefined);
  assert.equal(reply.runs.length, 2);
  const byId = new Map(reply.runs.map(r => [r.id, r]));

  const task = byId.get('run_1')!;
  assert.equal(task.kind, 'workflow');
  assert.equal(task.def, 'night');
  assert.equal(task.name, 'night');
  assert.equal(task.project, 'team/ops');
  assert.equal(task.at, BASE);
  assert.equal(task.end, BASE + 31 * MIN);
  assert.equal(task.state, 'done');
  assert.equal(task.why, undefined);
  assert.equal(task.returned, 2);
  assert.equal(task.session, 's-c1');
  assert.deepEqual(task.steps, [
    { name: 'write', at: BASE + 22 * MIN, end: BASE + 25 * MIN, state: 'done' },
    { name: 'check', at: BASE + 26 * MIN, end: BASE + 30 * MIN, state: 'done' },
  ]);

  assert.equal(byId.get('run_2')!.session, 's-w2');
  assert.deepEqual(Object.keys(reply.recent), ['night']);
  assert.equal(reply.recent['night']!.length, 2);
});

test('failed, stopped, waiting, and running workflow states resolve reasonOf, timeout, other fallback, and step progress', () => {
  const lane = makeLane('release', [
    { id: 'prep', run: 'session' },
    { id: 'check', run: 'session' },
    { id: 'ship', run: 'tool:script' },
  ], { boundTo: 'team/web' });

  const failedBySession = replayLedger('run_1', [
    { at: BASE, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + 1 * MIN, change: { kind: 'step.started', step: 'prep', session: 's-ok' } },
    { at: BASE + 3 * MIN, change: { kind: 'step.handed_off', session: 's-ok' } },
    { at: BASE + 4 * MIN, change: { kind: 'step.started', step: 'check', session: 's-rate' } },
    { at: BASE + 6 * MIN, change: { kind: 'step.ended', session: 's-rate', cause: 'rate_limited' } },
    { at: BASE + 7 * MIN, change: { kind: 'decision', action: 'fail', why: 'rate limited' } },
  ]);

  const failedByOvertime = replayLedger('run_2', [
    { at: BASE + 10 * MIN, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + 11 * MIN, change: { kind: 'step.started', step: 'prep', session: 's-slow' } },
    { at: BASE + 41 * MIN, change: { kind: 'step.overtime', session: 's-slow' } },
    { at: BASE + 42 * MIN, change: { kind: 'decision', action: 'fail', why: 'timed out' } },
  ]);

  const stopped = replayLedger('run_3', [
    { at: BASE + 50 * MIN, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + 51 * MIN, change: { kind: 'step.started', step: 'prep', session: 's-stop' } },
    { at: BASE + 55 * MIN, change: { kind: 'step.ended', session: 's-stop', cause: 'stopped' } },
    { at: BASE + 56 * MIN, change: { kind: 'decision', action: 'park', held: true, why: 'user stopped' } },
  ]);

  const waiting = replayLedger('run_4', [
    { at: BASE + 60 * MIN, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + 61 * MIN, change: { kind: 'step.started', step: 'prep', session: 's-ask' } },
    { at: BASE + 64 * MIN, change: { kind: 'step.handed_off', session: 's-ask' } },
    { at: BASE + 65 * MIN, change: { kind: 'decision', action: 'park', why: 'need choice', question: 'ship now?' } },
  ]);

  const running = replayLedger('run_5', [
    { at: BASE + 70 * MIN, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + 71 * MIN, change: { kind: 'step.started', step: 'prep', session: 's-p' } },
    { at: BASE + 74 * MIN, change: { kind: 'step.handed_off', session: 's-p' } },
    { at: BASE + 75 * MIN, change: { kind: 'step.started', step: 'check', session: 's-old' } },
  ]);

  const failedAfterStop = replayLedger('run_6', [
    { at: BASE + 80 * MIN, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + 81 * MIN, change: { kind: 'step.started', step: 'prep', session: 's-rate' } },
    { at: BASE + 82 * MIN, change: { kind: 'step.ended', session: 's-rate', cause: 'rate_limited' } },
    { at: BASE + 83 * MIN, change: { kind: 'step.started', step: 'prep', session: 's-rate' } },
    { at: BASE + 84 * MIN, change: { kind: 'step.ended', session: 's-rate', cause: 'stopped' } },
    { at: BASE + 85 * MIN, change: { kind: 'decision', action: 'fail', why: 'aborted' } },
  ]);

  const reasons: Record<string, FailReason> = { 's-rate': 'rate' };
  const reply = workflowTasks({
    source: makeSource([failedBySession, failedByOvertime, stopped, waiting, running, failedAfterStop]),
    from: BASE - HOUR,
    to: BASE + 3 * HOUR,
    before: BASE - 5 * HOUR,
    reasonOf: id => reasons[id],
    heir: id => (id === 's-old' ? 's-tail' : id),
  });

  const byId = new Map(reply.runs.map(r => [r.id, r]));

  assert.equal(byId.get('run_1')!.state, 'failed');
  assert.equal(byId.get('run_1')!.why, 'rate');
  assert.deepEqual(byId.get('run_1')!.steps, [
    { name: 'prep', at: BASE + 1 * MIN, end: BASE + 3 * MIN, state: 'done' },
    { name: 'check', at: BASE + 4 * MIN, end: BASE + 6 * MIN, state: 'failed' },
    { name: 'ship', state: 'next' },
  ]);

  assert.equal(byId.get('run_2')!.state, 'failed');
  assert.equal(byId.get('run_2')!.why, 'timeout');

  assert.equal(byId.get('run_3')!.state, 'stopped');
  assert.equal(byId.get('run_3')!.end, BASE + 56 * MIN);
  assert.equal(byId.get('run_3')!.why, undefined);
  assert.deepEqual(byId.get('run_3')!.steps, [
    { name: 'prep', at: BASE + 51 * MIN, end: BASE + 55 * MIN, state: 'now' },
    { name: 'check', state: 'next' },
    { name: 'ship', state: 'next' },
  ]);

  assert.equal(byId.get('run_4')!.state, 'waiting');
  assert.equal(byId.get('run_4')!.end, undefined);
  assert.deepEqual(byId.get('run_4')!.steps, [
    { name: 'prep', at: BASE + 61 * MIN, end: BASE + 64 * MIN, state: 'now' },
    { name: 'check', state: 'next' },
    { name: 'ship', state: 'next' },
  ]);

  assert.equal(byId.get('run_5')!.state, 'running');
  assert.equal(byId.get('run_5')!.end, undefined);
  assert.equal(byId.get('run_5')!.session, 's-tail');
  assert.deepEqual(byId.get('run_5')!.steps, [
    { name: 'prep', at: BASE + 71 * MIN, end: BASE + 74 * MIN, state: 'done' },
    { name: 'check', at: BASE + 75 * MIN, state: 'now' },
    { name: 'ship', state: 'next' },
  ]);

  assert.equal(byId.get('run_6')!.state, 'failed');
  assert.equal(byId.get('run_6')!.why, 'other');

  const stoppedProgress = describeRun(stopped.run, stopped.ledger, { heir: same })!;
  assert.equal(stoppedProgress.trail[0]!.state, 'stopped');

  const rateProgress = describeRun(failedBySession.run, failedBySession.ledger, {
    reasonOf: id => reasons[id],
    heir: same,
  })!;
  assert.equal(rateProgress.trail[1]!.state, 'failed');
  assert.equal(rateProgress.trail[1]!.why, 'rate');
});

test('workflowTasks filters runs by [from, to], keeps open runs started earlier, excludes runs after to, and caps recent at 14', () => {
  const from = BASE + 10 * DAY;
  const to = BASE + 17 * DAY;
  const before = BASE + 3 * DAY;

  const records: { run: Run; ledger: LedgerEntry[] }[] = [];
  for (let i = 1; i <= 16; i++) {
    const at = BASE + i * DAY;
    const boundTo = i % 2 === 0 ? 'team/ops' : undefined;
    const lane = makeLane('daily', [{ id: 'run', run: 'tool:script' }], boundTo ? { boundTo } : {});
    const done = i % 3 !== 0;
    records.push(replayLedger(`run_${i}`, [
      { at, change: { kind: 'run.opened', lane, settings: {} } },
      { at: at + MIN, change: { kind: 'tool.started', tool: 'script', step: 'run' } },
      { at: at + 2 * MIN, change: { kind: 'tool.done', tool: 'script' } },
      { at: at + 3 * MIN, change: { kind: 'decision', action: done ? 'done' : 'fail', why: done ? 'ok' : 'bad' } },
    ]));
  }

  const afterTo = replayLedger('run_17', [
    { at: BASE + 18 * DAY, change: { kind: 'run.opened', lane: makeLane('daily', [{ id: 'run', run: 'tool:script' }]), settings: {} } },
    { at: BASE + 18 * DAY + MIN, change: { kind: 'decision', action: 'done', why: 'later' } },
  ]);
  const oldRunning = replayLedger('run_18', [
    { at: BASE + 2 * DAY, change: { kind: 'run.opened', lane: makeLane('watch', [{ id: 'watch', run: 'session' }]), settings: {} } },
    { at: BASE + 2 * DAY + MIN, change: { kind: 'step.started', step: 'watch', session: 's-old-live' } },
  ]);
  const oldWaiting = replayLedger('run_19', [
    { at: BASE + 1 * DAY, change: { kind: 'run.opened', lane: makeLane('watch', [{ id: 'watch', run: 'session' }]), settings: {} } },
    { at: BASE + 1 * DAY + MIN, change: { kind: 'decision', action: 'park', why: 'waiting', question: 'ok?' } },
  ]);

  const reply = workflowTasks({
    source: makeSource([...records, afterTo, oldRunning, oldWaiting]),
    from,
    to,
    before,
    heir: same,
  });

  assert.deepEqual(
    reply.runs.map(r => r.id),
    ['run_16', 'run_15', 'run_14', 'run_13', 'run_12', 'run_11', 'run_10', 'run_18', 'run_19'],
  );
  assert.equal(reply.recent['daily']!.length, 14);
  assert.deepEqual(
    reply.recent['daily']!.map(r => r.id),
    ['run_17', 'run_16', 'run_15', 'run_14', 'run_13', 'run_12', 'run_11', 'run_10', 'run_9', 'run_8', 'run_7', 'run_6', 'run_5', 'run_4'],
  );
  assert.deepEqual(reply.before, {
    '': { runs: 4, done: 2 },
    'team/ops': { runs: 3, done: 2 },
  });
});

test('describeRun produces step progress, wait info, rounds, returned count, sessions, and chronological trail', () => {
  const lane = makeLane('develop', [
    { id: 'build', run: 'session' },
    { id: 'review', run: 'session' },
    { id: 'verify', run: 'tool:script' },
  ], { project: 'shop', header: { lane: 'develop', max_rework: 1, steps: [
    { id: 'build', run: 'session' },
    { id: 'review', run: 'session' },
    { id: 'verify', run: 'tool:script' },
  ] } });

  const { run, ledger } = replayLedger('wi_501', [
    { at: BASE, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + 1 * MIN, change: { kind: 'step.started', step: 'build', session: 's-b1' } },
    { at: BASE + 10 * MIN, change: { kind: 'step.handed_off', session: 's-b1' } },
    { at: BASE + 11 * MIN, change: { kind: 'step.started', step: 'review', session: 's-r1' } },
    { at: BASE + 15 * MIN, change: { kind: 'step.handed_off', session: 's-r1' } },
    { at: BASE + 16 * MIN, change: { kind: 'decision', action: 'rework', target: 'build', why: 'add tests' } },
    { at: BASE + 17 * MIN, change: { kind: 'step.started', step: 'build', session: 's-b1' } },
    { at: BASE + 25 * MIN, change: { kind: 'step.handed_off', session: 's-b1' } },
    { at: BASE + 26 * MIN, change: { kind: 'step.started', step: 'review', session: 's-r1' } },
    { at: BASE + 30 * MIN, change: { kind: 'step.handed_off', session: 's-r1' } },
    { at: BASE + 31 * MIN, change: { kind: 'decision', action: 'rework', target: 'build', why: 'still missing case' } },
    { at: BASE + 40 * MIN, change: { kind: 'run.resumed', note: 'allow one more' } },
    { at: BASE + 41 * MIN, change: { kind: 'decision', action: 'rework', target: 'build', why: 'released', released: true } },
    { at: BASE + 42 * MIN, change: { kind: 'step.started', step: 'build', session: 's-b2' } },
    { at: BASE + 45 * MIN, change: { kind: 'step.handed_off', session: 's-b2' } },
    { at: BASE + 46 * MIN, change: { kind: 'decision', action: 'park', why: 'confirm', question: 'keep old behavior?' } },
  ]);

  const progress = describeRun(run, ledger, { heir: id => (id === 's-b1' ? 's-b1-tail' : id) });
  assert.ok(progress);
  assert.equal(progress.at, BASE);
  assert.equal(progress.end, undefined);
  assert.equal(progress.moved, BASE + 46 * MIN);
  assert.equal(progress.state, 'waiting');
  assert.equal(progress.returned, 2);
  assert.equal(progress.rounds, 3);
  assert.deepEqual(progress.wait, { what: 'keep old behavior?', at: BASE + 46 * MIN });
  assert.deepEqual(progress.steps, [
    { name: 'build', at: BASE + 42 * MIN, end: BASE + 45 * MIN, state: 'wait' },
    { name: 'review', at: BASE + 26 * MIN, end: BASE + 30 * MIN, state: 'next' },
    { name: 'verify', state: 'next' },
  ]);
  assert.deepEqual(progress.sessions, [
    { session: 's-b1-tail', step: 'build', at: BASE + 1 * MIN },
    { session: 's-r1', step: 'review', at: BASE + 11 * MIN },
    { session: 's-b2', step: 'build', at: BASE + 42 * MIN },
  ]);
  assert.deepEqual(progress.trail, [
    { kind: 'start', at: BASE + 1 * MIN, end: BASE + 10 * MIN, step: 'build', round: 1, session: 's-b1-tail', state: 'done' },
    { kind: 'start', at: BASE + 11 * MIN, end: BASE + 15 * MIN, step: 'review', round: 1, session: 's-r1', state: 'done' },
    { kind: 'returned', at: BASE + 16 * MIN, from: 'review', to: 'build', step: 'review', round: 1, session: 's-r1', text: 'add tests' },
    { kind: 'start', at: BASE + 17 * MIN, end: BASE + 25 * MIN, step: 'build', round: 2, session: 's-b1-tail', state: 'done' },
    { kind: 'start', at: BASE + 26 * MIN, end: BASE + 30 * MIN, step: 'review', round: 2, session: 's-r1', state: 'done' },
    { kind: 'wait', at: BASE + 31 * MIN, end: BASE + 40 * MIN, step: 'review', session: 's-r1', text: 'still missing case' },
    { kind: 'returned', at: BASE + 41 * MIN, from: 'review', to: 'build', step: 'review', round: 2, session: 's-r1', text: 'released' },
    { kind: 'start', at: BASE + 42 * MIN, end: BASE + 45 * MIN, step: 'build', round: 3, session: 's-b2', state: 'done' },
    { kind: 'wait', at: BASE + 46 * MIN, step: 'build', session: 's-b2', text: 'keep old behavior?' },
  ]);
});

test('describeRun treats step.ended without cause as failed, handles reworked live step, restart, and resume after stop', () => {
  const lane = makeLane('check', [
    { id: 'prep', run: 'session' },
    { id: 'lint', run: 'tool:script' },
  ]);

  const endedNoCause = replayLedger('wi_nocause', [
    { at: BASE, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + MIN, change: { kind: 'step.started', step: 'prep', session: 's-1' } },
    { at: BASE + 2 * MIN, change: { kind: 'step.ended', session: 's-1' } },
    { at: BASE + 3 * MIN, change: { kind: 'decision', action: 'fail', why: 'exited' } },
  ]);
  const noCauseProgress = describeRun(endedNoCause.run, endedNoCause.ledger, { heir: same })!;
  assert.equal(noCauseProgress.trail[0]!.state, 'failed');
  assert.equal(noCauseProgress.why, 'other');

  const reworkedLive = replayLedger('wi_rework_live', [
    { at: BASE, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + 1 * MIN, change: { kind: 'step.started', step: 'prep', session: 's-1' } },
    { at: BASE + 2 * MIN, change: { kind: 'step.handed_off', session: 's-1' } },
    { at: BASE + 3 * MIN, change: { kind: 'decision', action: 'rework', target: 'prep', why: 'redo' } },
    { at: BASE + 4 * MIN, change: { kind: 'step.started', step: 'prep', session: 's-1' } },
  ]);
  const reworkedLiveProgress = describeRun(reworkedLive.run, reworkedLive.ledger, { heir: same })!;
  assert.deepEqual(reworkedLiveProgress.steps[0], { name: 'prep', at: BASE + 4 * MIN, state: 'now' });
  assert.deepEqual(reworkedLiveProgress.sessions, [{ session: 's-1', step: 'prep', at: BASE + 1 * MIN, live: true }]);
  assert.equal(reworkedLiveProgress.trail.at(-1)!.state, 'running');
  assert.equal(describeRun(reworkedLive.run, [], { heir: same }), undefined);

  const restarted = replayLedger('run_restart', [
    { at: BASE, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + 1 * MIN, change: { kind: 'step.started', step: 'prep', session: 's-1' } },
    { at: BASE + 2 * MIN, change: { kind: 'step.ended', session: 's-1', cause: 'station_restart' } },
    { at: BASE + 3 * MIN, change: { kind: 'step.started', step: 'prep', session: 's-1' } },
    { at: BASE + 5 * MIN, change: { kind: 'step.handed_off', session: 's-1' } },
    { at: BASE + 6 * MIN, change: { kind: 'decision', action: 'done', why: 'ok' } },
  ]);
  const restartProgress = describeRun(restarted.run, restarted.ledger, { heir: same })!;
  assert.equal(restartProgress.state, 'done');
  assert.equal(restartProgress.rounds, 2);
  assert.equal(restartProgress.returned, 0);
  assert.deepEqual(restartProgress.steps[0], { name: 'prep', at: BASE + 3 * MIN, end: BASE + 5 * MIN, state: 'done' });
  assert.equal(restartProgress.trail[0]!.state, 'stopped');
  assert.equal(restartProgress.trail[1]!.round, 2);
  assert.equal(restartProgress.trail[1]!.state, 'done');

  const resumedAfterStop = replayLedger('run_resumed', [
    { at: BASE, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + 1 * MIN, change: { kind: 'step.started', step: 'prep', session: 's-1' } },
    { at: BASE + 2 * MIN, change: { kind: 'step.ended', session: 's-1', cause: 'stopped' } },
    { at: BASE + 3 * MIN, change: { kind: 'decision', action: 'park', held: true, why: 'user stop' } },
    { at: BASE + 4 * MIN, change: { kind: 'run.resumed', note: 'go on' } },
    { at: BASE + 5 * MIN, change: { kind: 'step.started', step: 'prep', session: 's-1' } },
    { at: BASE + 7 * MIN, change: { kind: 'step.handed_off', session: 's-1' } },
    { at: BASE + 8 * MIN, change: { kind: 'decision', action: 'done', why: 'finished' } },
  ]);
  const resumedProgress = describeRun(resumedAfterStop.run, resumedAfterStop.ledger, { heir: same })!;
  assert.equal(resumedProgress.state, 'done');
  assert.equal(resumedProgress.end, BASE + 8 * MIN);
  assert.equal(resumedProgress.rounds, 2);
  assert.equal(resumedProgress.returned, 0);
  assert.deepEqual(resumedProgress.steps[0], { name: 'prep', at: BASE + 5 * MIN, end: BASE + 7 * MIN, state: 'done' });
  assert.equal(resumedProgress.trail[0]!.state, 'stopped');
  assert.equal(resumedProgress.trail[1]!.state, 'done');

  const scriptFail = replayLedger('run_7', [
    { at: BASE, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + MIN, change: { kind: 'tool.started', tool: 'script', step: 'lint' } },
    {
      at: BASE + 3 * MIN,
      change: {
        kind: 'tool.done',
        tool: 'script',
        result: { status: 'fail', exit: 1, text: 'lint failed', fields: {}, log: '1.log', output: '' },
      },
    },
    { at: BASE + 4 * MIN, change: { kind: 'decision', action: 'fail', why: 'lint red' } },
  ]);
  const failProgress = describeRun(scriptFail.run, scriptFail.ledger, { heir: same })!;
  assert.equal(failProgress.state, 'failed');
  assert.equal(failProgress.why, 'other');
  assert.deepEqual(failProgress.trail, [
    { kind: 'start', at: BASE + MIN, end: BASE + 3 * MIN, step: 'lint', round: 1, state: 'failed' },
    { kind: 'closed', at: BASE + 4 * MIN, state: 'failed', text: 'lint red' },
  ]);

  const scriptOvertime = replayLedger('run_8', [
    { at: BASE, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + MIN, change: { kind: 'tool.started', tool: 'script', step: 'lint' } },
    { at: BASE + 20 * MIN, change: { kind: 'tool.done', tool: 'script', cause: 'step.overtime' } },
    { at: BASE + 21 * MIN, change: { kind: 'decision', action: 'fail', why: 'script overtime' } },
  ]);
  const overtimeProgress = describeRun(scriptOvertime.run, scriptOvertime.ledger, { heir: same })!;
  assert.equal(overtimeProgress.state, 'failed');
  assert.equal(overtimeProgress.why, 'timeout');
  assert.equal(overtimeProgress.trail[0]!.why, 'timeout');
});

test('sending work back from a step that never opened still describes the run', () => {
  const unopened = replayLedger('wi_unopened', [
    { at: BASE, change: { kind: 'run.opened', lane: makeLane('develop', [{ id: 'prep', run: 'session' }, { id: 'build', run: 'session' }]), settings: {} } },
    { at: BASE + 1 * MIN, change: { kind: 'step.started', step: 'prep', session: 's-1' } },
    { at: BASE + 2 * MIN, change: { kind: 'step.handed_off', session: 's-1' } },
    { at: BASE + 3 * MIN, change: { kind: 'decision', action: 'next', target: 'build', why: 'ready' } },
    { at: BASE + 4 * MIN, change: { kind: 'decision', action: 'rework', target: 'prep', why: 'redo' } },
  ]);
  const progress = describeRun(unopened.run, unopened.ledger, { heir: same })!;
  assert.equal(progress.returned, 1);
  assert.deepEqual(progress.trail.at(-1), { kind: 'returned', at: BASE + 4 * MIN, from: 'build', to: 'prep', step: 'build', text: 'redo' });
});

test('workflowTasks keeps waiting state when stopped with pending question, skips empty ledgers, and uses sessionOf fallback', () => {
  const lane = makeLane('night', [{ id: 'write', run: 'session' }]);
  const stoppedWhileWaiting = replayLedger('run_1', [
    { at: BASE, change: { kind: 'run.opened', lane, settings: {} } },
    { at: BASE + MIN, change: { kind: 'decision', action: 'park', why: 'need input', question: 'proceed?' } },
    { at: BASE + 2 * MIN, change: { kind: 'decision', action: 'park', held: true, why: 'user stop' } },
  ]);
  const missingLedger = replayLedger('run_2', [
    { at: BASE + 3 * MIN, change: { kind: 'run.opened', lane, settings: {} } },
  ]);
  const source: WorkflowLedgerSource = {
    list: () => [stoppedWhileWaiting.run, missingLedger.run],
    ledger: wi => (wi === 'run_1' ? stoppedWhileWaiting.ledger : []),
  };

  const reply = workflowTasks({
    source,
    from: BASE - HOUR,
    to: BASE + HOUR,
    before: BASE - 3 * HOUR,
    sessionOf: wi => (wi === 'run_1' ? 'butler-1' : undefined),
    heir: id => (id === 'butler-1' ? 'butler-tail' : id),
  });
  assert.equal(reply.runs.length, 1);
  assert.equal(reply.runs[0]!.state, 'waiting');
  assert.equal(reply.runs[0]!.end, undefined);
  assert.equal(reply.runs[0]!.session, 'butler-tail');
});

test('describeRun marks failed background actions as failed and replays custom brief actions with action metadata', () => {
  const actions = {
    fetch: { label: '拉取数据', mode: 'background' as const },
    clarify: { label: '澄清', mode: 'background' as const, brief: true },
  };
  const lane = makeLane('digest', [
    { id: 'fetch', run: 'tool:fetch' },
    { id: 'clarify', run: 'tool:clarify', brief: 'steps/clarify.md' },
  ]);
  const ledger: LedgerEntry[] = [];
  let run: Run | undefined;
  const entries = [
    { at: BASE, change: { kind: 'run.opened' as const, lane, settings: {} } },
    { at: BASE + MIN, change: { kind: 'tool.started' as const, tool: 'fetch', step: 'fetch' } },
    { at: BASE + 2 * MIN, change: { kind: 'tool.done' as const, tool: 'fetch', cause: 'network down' } },
    { at: BASE + 3 * MIN, change: { kind: 'step.started' as const, step: 'clarify', session: 's-clarify' } },
    { at: BASE + 4 * MIN, change: { kind: 'step.handed_off' as const, session: 's-clarify' } },
    { at: BASE + 5 * MIN, change: { kind: 'decision' as const, action: 'done' as const, why: 'recovered' } },
  ];
  for (let i = 0; i < entries.length; i++) {
    const entry: LedgerEntry = { seq: i + 1, at: iso(entries[i]!.at), change: entries[i]!.change };
    run = project('run_9', run, entry, actions);
    ledger.push(entry);
  }
  const progress = describeRun(run!, ledger, { heir: same, actions })!;
  assert.equal(progress.state, 'done');
  assert.equal(progress.trail[0]!.state, 'failed');
  assert.equal(progress.trail[1]!.state, 'done');
  const source: WorkflowLedgerSource = {
    list: () => [run!],
    ledger: () => ledger,
    actionMeta: () => actions,
  };
  const tasks = workflowTasks({ source, from: BASE, to: BASE + 10 * MIN, before: BASE - MIN, heir: same });
  assert.equal(tasks.runs.length, 1);
  assert.equal(tasks.runs[0]!.state, 'done');
});
