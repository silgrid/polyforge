import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CauseEndedWithoutResult,
  CauseHarnessSilent,
  CauseModelError,
  CauseModelHung,
  CauseStepTimeoutLongTask,
  CauseStepTimeoutSlowModel,
  CauseToolHung,
  DefaultModelErrorGrace,
  type Snapshot,
  type Thresholds,
  type Tracker,
  defaultSilence,
  judge,
  judgeTask,
} from '../../src/supervise/index.ts';
import { medianDuration, p90Duration } from '../../src/supervise/rules.ts';
import { FixClock, HOUR, MIN, SEC, feedSignals, judgeNow, newTrackerAt, unix } from './helpers.ts';

function snap(p: Partial<Snapshot> & { startedAt: Date }): Snapshot {
  return {
    spawnN: 0, step: '', model: '', harness: '', pid: 0, thresholds: {}, begun: false,
    workSignals: 0, noiseCount: 0,
    waiting: false, modelCallLatenciesMs: [], tools: [],
    turnEnded: false, turnError: false, turnErrText: '',
    lastError: '', exit: null, contextWindows: null,
    ...p,
  };
}

const at = (d: Date, ms: number): Date => new Date(d.getTime() + ms);

const X = 10 * MIN;
const Y = 30 * MIN;
const T = 90 * MIN;
const th: Thresholds = { silenceMs: X, toolMs: Y, stepTimeoutMs: T };

test('TestJudgeRuleTable/healthy streaming dispatch has no verdict', { timeout: 5_000 }, () => {
  const c = new FixClock(unix(1000));
  const tr = newTrackerAt(c, th);
  tr.waitingModel();
  for (let i = 0; i < 20; i++) {
    c.advance(5 * MIN);
    tr.modelOutput('thinking');
    const v = judgeNow(c, tr);
    assert.ok(v === null || c.now.getTime() - unix(1000).getTime() >= T, `streaming model judged dead: ${JSON.stringify(v)}`);
  }
});

test('TestJudgeRuleTable/rule 0 harness_silent: nothing within X; noise does not count', { timeout: 5_000 }, () => {
  const c = new FixClock(unix(1000));
  const tr = newTrackerAt(c, th);
  for (let i = 0; i < 5; i++) {
    c.advance(MIN);
    tr.noise();
  }
  assert.equal(judgeNow(c, tr), null);
  c.advance(6 * MIN);
  const v = judgeNow(c, tr);
  assert.equal(v?.cause, CauseHarnessSilent);
  assert.equal(v?.evidence, 'no work-class signal within 10m0s of dispatch (5 non-work records seen: UI chatter and echoes never count as work)');
});

test('TestJudgeRuleTable/rule 1 model_error: grace then verdict; cleared by a new turn', { timeout: 5_000 }, () => {
  const c = new FixClock(unix(1000));
  const tr = newTrackerAt(c, th);
  tr.waitingModel();
  tr.turnEnded(false, 'auth failed');
  c.advance(59 * SEC);
  assert.equal(judgeNow(c, tr), null);
  c.advance(2 * SEC);
  const v = judgeNow(c, tr);
  assert.equal(v?.cause, CauseModelError);
  assert.equal(v?.turnError, 'auth failed');
  assert.equal(v?.evidence, 'turn ended with an error 1m1s ago and no `pf step handoff` followed within the 1m0s grace: auth failed');
  tr.waitingModel();
  assert.notEqual(judgeNow(c, tr)?.cause, CauseModelError);
});

test('TestJudgeRuleTable/rule 1 ended_without_result: ok-ended turn, no result after the grace', { timeout: 5_000 }, () => {
  const c = new FixClock(unix(1000));
  const tr = newTrackerAt(c, th);
  tr.waitingModel();
  tr.turnEnded(true, '');
  c.advance(59 * SEC);
  assert.equal(judgeNow(c, tr), null);
  c.advance(2 * SEC);
  const v = judgeNow(c, tr);
  assert.equal(v?.cause, CauseEndedWithoutResult);
  assert.equal(v?.evidence, 'turn ended normally 1m1s ago and no `pf step handoff` followed within the 1m0s grace');
  const tr2 = newTrackerAt(c, th);
  tr2.turnEnded(true, '');
  c.advance(30 * SEC);
  tr2.waitingModel();
  c.advance(2 * MIN);
  assert.notEqual(judgeNow(c, tr2)?.cause, CauseEndedWithoutResult);
});

test('TestJudgeRuleTable/rule 2 model_hung: waiting, no output for X', { timeout: 5_000 }, () => {
  const c = new FixClock(unix(1000));
  const tr = newTrackerAt(c, th);
  tr.waitingModel();
  c.advance(9 * MIN);
  tr.modelOutput('thinking');
  c.advance(9 * MIN);
  assert.equal(judgeNow(c, tr), null, 'output restarted the window');
  c.advance(2 * MIN);
  const v = judgeNow(c, tr);
  assert.equal(v?.cause, CauseModelHung);
  assert.equal(v?.evidence, 'waiting for the model for 11m0s with no output (bound 10m0s)');
});

test('tool_hung only past Y; a long tool within Y survives', { timeout: 5_000 }, () => {
  const c = new FixClock(unix(1000));
  const tr = newTrackerAt(c, th);
  tr.waitingModel();
  tr.toolStart('c1', 'bash', '{}');
  c.advance(25 * MIN);
  assert.equal(judgeNow(c, tr), null, 'a tool within Y is live work');
  c.advance(6 * MIN);
  const v = judgeNow(c, tr);
  assert.equal(v?.cause, CauseToolHung);
  assert.equal(v?.evidence, 'tool "bash" still running after 31m0s (bound 30m0s); args: {}');
});

test('TestJudgeRuleTable/rule 4 classifies where the time went', { timeout: 5_000 }, () => {
  const c = new FixClock(unix(1000));
  const tr = newTrackerAt(c, { silenceMs: HOUR, toolMs: 10 * HOUR, stepTimeoutMs: T });
  tr.waitingModel();
  tr.toolStart('c1', 'bash', '{}');
  c.advance(91 * MIN);
  const v = judgeNow(c, tr);
  assert.equal(v?.cause, CauseStepTimeoutLongTask, 'one 0s completed call, under the 5-call minimum');
  assert.equal(
    v?.evidence,
    'step ran 1h31m0s cumulatively (0s before this dispatch + 1h31m0s now), bound 1h30m0s; this dispatch ran 101% of the bound and completed 1 model calls (median 0s, p90 0s); the slow-model cause needs at least 50% of the bound and, from at least 5 completed calls, a median over 1m0s or a p90 over 3m0s',
  );
  const tr2 = newTrackerAt(c, { silenceMs: 10 * HOUR, toolMs: HOUR, stepTimeoutMs: T });
  for (let i = 0; i < 6; i++) {
    tr2.waitingModel();
    c.advance(14 * MIN);
    const id = 'c' + i;
    tr2.toolStart(id, 'bash', '');
    tr2.toolEnd(id, 'bash');
  }
  c.advance(7 * MIN);
  assert.equal(judgeNow(c, tr2)?.cause, CauseStepTimeoutSlowModel, 'six completed 14m calls');
});

test('TestJudgeRuleTable/T accumulates across dispatches of the step', { timeout: 5_000 }, () => {
  const c = new FixClock(unix(1000));
  const tr = newTrackerAt(c, { silenceMs: 10 * HOUR, toolMs: 10 * HOUR, stepTimeoutMs: T, priorRuntimeMs: 80 * MIN });
  tr.alive();
  c.advance(9 * MIN);
  assert.equal(judgeNow(c, tr), null, '89m < 90m');
  c.advance(2 * MIN);
  const v = judgeNow(c, tr);
  assert.ok(v?.cause === CauseStepTimeoutLongTask || v?.cause === CauseStepTimeoutSlowModel, JSON.stringify(v));
});

test('TestJudgeRuleTable/priority: rule 0 outranks 4, 1 outranks 2', { timeout: 5_000 }, () => {
  const c = new FixClock(unix(1000));
  const tr = newTrackerAt(c, { silenceMs: MIN, toolMs: MIN, stepTimeoutMs: MIN });
  c.advance(HOUR);
  assert.equal(judgeNow(c, tr)?.cause, CauseHarnessSilent);
  const tr2 = newTrackerAt(c, { silenceMs: MIN, stepTimeoutMs: MIN });
  tr2.waitingModel();
  tr2.turnEnded(false, 'x');
  tr2.waitingModel();
  tr2.turnEnded(false, 'x');
  c.advance(HOUR);
  assert.equal(judgeNow(c, tr2)?.cause, CauseModelError);
});

test('TestJudgeRuleTable/an exited process is the driver\'s to classify', { timeout: 5_000 }, () => {
  const c = new FixClock(unix(1000));
  const tr = newTrackerAt(c, th);
  tr.processExit({ code: 1 });
  c.advance(10 * HOUR);
  assert.equal(judgeNow(c, tr), null);
});

const repeat = (n: number, d: number, ...tail: number[]): number[] => [...Array<number>(n).fill(d), ...tail];

test('TestJudgeStepTimeoutBlamesOnlyTheDyingDispatch', { timeout: 5_000 }, () => {
  const now = unix(10_000_000);
  const cases: [string, number, number, number[], string][] = [
    ['a 12m38s tail of a step that spent 1h17m22s before it', 77 * MIN + 22 * SEC, 12 * MIN + 38 * SEC, repeat(5, 12 * MIN), CauseStepTimeoutLongTask],
    ['the whole T in one dispatch, five individually slow calls', 0, 90 * MIN, repeat(5, 70 * SEC), CauseStepTimeoutSlowModel],
    ['exactly half of T, exactly the 5-call minimum', 45 * MIN, 45 * MIN, repeat(5, 70 * SEC), CauseStepTimeoutSlowModel],
    ['one second under half of T, slow calls', 45 * MIN + SEC, 45 * MIN - SEC, repeat(5, 70 * SEC), CauseStepTimeoutLongTask],
    ['the whole T, only four completed calls', 0, 90 * MIN, repeat(4, 80 * SEC), CauseStepTimeoutLongTask],
    ['many fast calls, over half the clock waiting', 0, 90 * MIN, [...repeat(560, 6 * SEC), ...repeat(90, 15 * SEC), 120 * SEC, 90 * SEC], CauseStepTimeoutLongTask],
    ['the whole T, fifty fast calls of 40s', 0, 90 * MIN, repeat(50, 40 * SEC), CauseStepTimeoutLongTask],
    ['the whole T, the p90 tail past the bound', 0, 90 * MIN, repeat(4, 10 * SEC, 200 * SEC), CauseStepTimeoutSlowModel],
  ];
  for (const [name, prior, age, calls, want] of cases) {
    const s = snap({ step: 'code', spawnN: 4, begun: true, startedAt: at(now, -age), thresholds: { stepTimeoutMs: T, priorRuntimeMs: prior }, modelCallLatenciesMs: calls });
    const v = judge(s, now, 0);
    assert.equal(v?.cause, want, name);
    assert.ok(v.evidence.includes('of the bound') && v.evidence.includes('median'), `${name}: ${v.evidence}`);
  }
  const s = snap({ step: 'code', spawnN: 4, begun: true, startedAt: at(now, -(12 * MIN + 38 * SEC)), thresholds: { stepTimeoutMs: T, priorRuntimeMs: 77 * MIN + 22 * SEC }, modelCallLatenciesMs: repeat(5, 12 * MIN) });
  assert.equal(
    judge(s, now, 0)?.evidence,
    'step ran 1h30m0s cumulatively (1h17m22s before this dispatch + 12m38s now), bound 1h30m0s; this dispatch ran 14% of the bound and completed 5 model calls (median 12m0s, p90 12m0s); the slow-model cause needs at least 50% of the bound and, from at least 5 completed calls, a median over 1m0s or a p90 over 3m0s',
  );
});


function w72Snapshot(t: Thresholds, p: Partial<Snapshot> = {}): Snapshot {
  return snap({ begun: true, startedAt: new Date(), thresholds: t, ...p });
}

test('TestW72JudgeTaskAppliesRules023', { timeout: 5_000 }, () => {
  const t: Thresholds = { silenceMs: MIN, toolMs: MIN };
  let s = w72Snapshot(t);
  assert.equal(judgeTask(s, at(s.startedAt, 2 * MIN))?.cause, CauseHarnessSilent);
  s = w72Snapshot(t);
  s = { ...s, workSignals: 1, waiting: true, waitingSince: s.startedAt };
  assert.equal(judgeTask(s, at(s.startedAt, 2 * MIN))?.cause, CauseModelHung);
  s = w72Snapshot(t);
  s = { ...s, workSignals: 1, tools: [{ id: '', name: 'bash', args: '', summary: '', since: s.startedAt }] };
  assert.equal(judgeTask(s, at(s.startedAt, 2 * MIN))?.cause, CauseToolHung);
});

test('TestW72JudgeTaskIgnoresStepOnlyRules', { timeout: 5_000 }, () => {
  let s = w72Snapshot({ silenceMs: HOUR, toolMs: HOUR, stepTimeoutMs: MIN });
  s = { ...s, workSignals: 1, turnEnded: true, turnEndedAt: s.startedAt, turnError: true, turnErrAt: s.startedAt, turnErrText: 'boom' };
  assert.equal(judgeTask(s, at(s.startedAt, 10 * MIN)), null);
});

test('TestW72JudgeSharesTheRules023', { timeout: 5_000 }, () => {
  const s = w72Snapshot({ silenceMs: MIN, toolMs: MIN });
  const now = at(s.startedAt, 2 * MIN);
  const vj = judge(s, now, DefaultModelErrorGrace);
  const vt = judgeTask(s, now);
  assert.ok(vj !== null && vt !== null);
  assert.equal(vj.cause, vt.cause);
  assert.equal(vj.evidence, vt.evidence);
});

test('TestW72JudgeLowestRuleWins', { timeout: 5_000 }, () => {
  const t: Thresholds = { silenceMs: MIN, toolMs: MIN };
  const start = unix(10000);
  const now = at(start, HOUR);
  const tool = { id: 't1', name: 'Bash', args: '', summary: '', since: start };
  let s = snap({ begun: true, startedAt: start, thresholds: t, workSignals: 3, turnEnded: true, turnEndedAt: at(start, MIN), tools: [tool] });
  assert.equal(judge(s, now, MIN)?.cause, CauseEndedWithoutResult, 'rule 1b outranks 3');
  s = snap({ begun: true, startedAt: start, thresholds: t, workSignals: 3, turnError: true, turnErrAt: at(start, MIN), turnErrText: 'boom', waiting: true, waitingSince: start });
  assert.equal(judge(s, now, MIN)?.cause, CauseModelError, 'rule 1 outranks 2');
  s = snap({ begun: true, startedAt: start, thresholds: t, workSignals: 3, turnEnded: true, turnEndedAt: at(start, MIN), tools: [tool] });
  assert.equal(judgeTask(s, now)?.cause, CauseToolHung, 'a task keeps its subset');
});


test('TestW51TrackerRecordsCompletedCallLatencies', { timeout: 5_000 }, () => {
  const c = new FixClock(unix(1000));
  const tr = newTrackerAt(c, { silenceMs: 10 * HOUR, toolMs: HOUR, stepTimeoutMs: HOUR });
  for (let i = 0; i < 3; i++) {
    tr.waitingModel();
    c.advance(6 * SEC);
    tr.turnEnded(false, '');
  }
  assert.deepEqual(tr.snapshot().modelCallLatenciesMs, [6 * SEC, 6 * SEC, 6 * SEC]);
  tr.waitingModel();
  c.advance(2 * MIN);
  assert.equal(tr.snapshot().modelCallLatenciesMs.length, 3);
  c.advance(MIN);
  tr.turnEnded(false, '');
  tr.observeTick(c.add(-MIN), 3 * MIN);
  const l = tr.snapshot().modelCallLatenciesMs;
  assert.equal(l.length, 4);
  assert.equal(l[3], 0, 'the gap-forgiven call loses the 3m gap');
});

test('TestW51MedianAndP90', { timeout: 5_000 }, () => {
  assert.equal(medianDuration(repeat(5, 60 * SEC)), 60 * SEC);
  assert.equal(medianDuration([1 * SEC, 2 * SEC, 100 * SEC, 3 * SEC, 4 * SEC]), 3 * SEC);
  assert.equal(medianDuration([1 * SEC, 2 * SEC, 3 * SEC, 200 * SEC]), 2500);
  assert.equal(p90Duration(repeat(10, 6 * SEC)), 6 * SEC);
  assert.equal(p90Duration([...repeat(80, 6 * SEC), ...repeat(18, 15 * SEC), 120 * SEC]), 15 * SEC);
});

test('TestW51P90NearestRank', { timeout: 5_000 }, () => {
  assert.equal(p90Duration(repeat(9, 10 * SEC, 200 * SEC)), 10 * SEC);
  const twenty = Array.from({ length: 20 }, (_, i) => (20 - i) * SEC);
  assert.equal(p90Duration(twenty), 18 * SEC);
  assert.equal(p90Duration([42 * SEC]), 42 * SEC);
});


function piStreamUntilSilence(c: FixClock, tr: Tracker, streamFor: number): Date {
  feedSignals(tr, ['alive', 'alive', 'waiting', 'alive']);
  let last = c.now;
  for (let elapsed = 0; elapsed <= streamFor; elapsed += 30 * SEC) {
    feedSignals(tr, ['output:thinking']);
    last = c.now;
    c.advance(30 * SEC);
  }
  return last;
}

test('TestPiModelSilenceIsJudgedAtTheTokenBound', { timeout: 10_000 }, () => {
  const x = defaultSilence('token');
  assert.equal(x, 10 * MIN);
  const c = new FixClock(unix(1_700_000_000));
  const tr = newTrackerAt(c, { silenceMs: x, toolMs: 30 * MIN, stepTimeoutMs: 90 * MIN });
  const lastOutput = piStreamUntilSilence(c, tr, 10 * MIN);
  const poll = 500;
  for (const deadline = at(lastOutput, HOUR); c.now < deadline; c.advance(poll)) {
    const v = judgeNow(c, tr);
    if (v === null) continue;
    assert.equal(v.cause, CauseModelHung);
    const late = c.now.getTime() - lastOutput.getTime();
    assert.ok(late >= x && late <= x + poll, `judged ${late}ms after the last output`);
    assert.ok(v.evidence.includes('(bound 10m0s)'), v.evidence);
    return;
  }
  assert.fail('no verdict within an hour of the model going silent');
});

test('TestModelHungEvidenceNamesTheSpanSinceTheLastJudgeableOutput', { timeout: 5_000 }, () => {
  const c = new FixClock(unix(1_700_000_000));
  const tr = newTrackerAt(c, { silenceMs: 10 * MIN });
  const lastOutput = piStreamUntilSilence(c, tr, MIN);
  c.now = at(lastOutput, 46 * MIN + 54 * SEC);
  const v = judgeNow(c, tr);
  assert.equal(v?.cause, CauseModelHung);
  assert.equal(v?.evidence, 'waiting for the model for 46m54s with no output (bound 10m0s)');
});

test('externalActivity suppresses silence, model_hung and tool_hung while keeping model_error and step timeout', { timeout: 5_000 }, () => {
  const c = new FixClock(unix(1000));
  const silent = newTrackerAt(c, th);
  silent.externalActivity(true);
  assert.equal(silent.snapshot().externalActive, true);
  c.advance(20 * MIN);
  assert.equal(judgeNow(c, silent), null);

  const model = newTrackerAt(c, th);
  model.waitingModel();
  model.externalActivity(true);
  c.advance(20 * MIN);
  assert.equal(judgeNow(c, model), null);

  const tool = newTrackerAt(c, { silenceMs: X, toolMs: Y, stepTimeoutMs: T });
  tool.waitingModel();
  tool.toolStart('c1', 'bash', '{}');
  tool.externalActivity(true);
  c.advance(40 * MIN);
  assert.equal(judgeNow(c, tool), null);
  c.advance(55 * MIN);
  assert.equal(judgeNow(c, tool)?.cause, CauseStepTimeoutLongTask);

  const errored = newTrackerAt(c, th);
  errored.waitingModel();
  errored.externalActivity(true);
  errored.turnEnded(false, 'boom');
  c.advance(2 * MIN);
  assert.equal(judgeNow(c, errored)?.cause, CauseModelError);
});

test('repeated externalActivity keeps the initial start and shifts open tools only by overlap without shifting startedAt', { timeout: 5_000 }, () => {
  const start = unix(1000);
  const c = new FixClock(start);
  const tr = newTrackerAt(c, { silenceMs: 10 * MIN, toolMs: 30 * MIN, stepTimeoutMs: 90 * MIN });
  tr.waitingModel();
  c.advance(5 * MIN);
  tr.toolStart('a', 'bash', '{}');
  tr.toolStart('c', 'Agent', '{}');
  c.advance(5 * MIN);
  tr.externalActivity(true);
  c.advance(10 * MIN);
  tr.externalActivity(true);
  c.advance(5 * MIN);
  tr.toolStart('b', 'bash', '{}');
  tr.toolActive('c');
  c.advance(15 * MIN);
  tr.externalActivity(false);

  const s = tr.snapshot();
  assert.equal(s.externalActive, false);
  assert.equal(s.startedAt.getTime(), start.getTime());
  assert.equal(s.lastWork?.getTime(), at(start, 40 * MIN).getTime());
  const byId = new Map(s.tools.map((r) => [r.id, r]));
  assert.equal(byId.get('a')?.since.getTime(), at(start, 35 * MIN).getTime());
  assert.equal(byId.get('b')?.since.getTime(), at(start, 40 * MIN).getTime());
  assert.equal(byId.get('c')?.since.getTime(), at(start, 35 * MIN).getTime());
  assert.equal(byId.get('c')?.lastActive?.getTime(), at(start, 40 * MIN).getTime());

  c.advance(24 * MIN);
  assert.equal(judgeNow(c, tr), null);
  c.advance(1 * MIN);
  assert.equal(judgeNow(c, tr)?.cause, CauseToolHung);

  const budgetClock = new FixClock(start);
  const budget = newTrackerAt(budgetClock, { silenceMs: 10 * HOUR, toolMs: 10 * HOUR, stepTimeoutMs: 90 * MIN });
  budget.waitingModel();
  budget.externalActivity(true);
  budgetClock.advance(40 * MIN);
  budget.externalActivity(false);
  budgetClock.advance(49 * MIN);
  assert.equal(judgeNow(budgetClock, budget), null);
  budgetClock.advance(1 * MIN);
  assert.equal(judgeNow(budgetClock, budget)?.cause, CauseStepTimeoutLongTask);
});

test('externalActivity(false) clears stale model waiting while a tool is open and restarts waiting when idle', { timeout: 5_000 }, () => {
  const start = unix(1000);
  const c = new FixClock(start);
  const tr = newTrackerAt(c, th);
  tr.waitingModel();
  tr.toolStart('t1', 'bash', '{}');
  c.advance(MIN);
  tr.externalActivity(true);
  c.advance(MIN);
  tr.modelOutput('text');
  c.advance(15 * MIN);
  tr.externalActivity(false);
  assert.equal(tr.snapshot().waiting, false);
  assert.equal(judgeNow(c, tr), null);
  c.advance(MIN);
  tr.toolEnd('t1', 'bash');
  tr.waitingModel();
  c.advance(9 * MIN);
  assert.equal(judgeNow(c, tr), null);
  c.advance(MIN);
  assert.equal(judgeNow(c, tr)?.cause, CauseModelHung);

  const idleClock = new FixClock(start);
  const idle = newTrackerAt(idleClock, th);
  idle.waitingModel();
  idleClock.advance(MIN);
  idle.externalActivity(true);
  idleClock.advance(19 * MIN);
  idle.externalActivity(false);
  const snapAfter = idle.snapshot();
  assert.equal(snapAfter.waiting, true);
  assert.equal(snapAfter.waitingSince?.getTime(), at(start, 20 * MIN).getTime());
  assert.equal(snapAfter.lastOutput?.getTime(), at(start, 20 * MIN).getTime());
  idleClock.advance(9 * MIN);
  assert.equal(judgeNow(idleClock, idle), null);
  idleClock.advance(MIN);
  assert.equal(judgeNow(idleClock, idle)?.cause, CauseModelHung);
});

test('observeTick shifts externalSince so held time is not double-counted when external activity ends', { timeout: 5_000 }, () => {
  const start = unix(1000);
  const c = new FixClock(start);
  const tr = newTrackerAt(c, { silenceMs: 10 * MIN, toolMs: 30 * MIN, stepTimeoutMs: 90 * MIN });
  tr.waitingModel();
  tr.toolStart('t1', 'bash', '{}');
  c.advance(5 * MIN);
  tr.externalActivity(true);
  c.advance(10 * MIN);
  tr.observeTick(at(start, 5 * MIN), 10 * MIN);
  c.advance(5 * MIN);
  tr.externalActivity(false);
  assert.equal(tr.snapshot().tools[0]?.since.getTime(), at(start, 15 * MIN).getTime());
});
