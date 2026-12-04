// The judging rules (polyforge#286 dev.29 D3c). Ports of the Go tests TestJudgeRuleTable,
// TestJudgeStepTimeoutBlamesOnlyTheDyingDispatch (supervise_test.go), the w72 rule-subset and priority tests,
// the w51 slow-model tests and model_hung_cadence_test.go (its pi records as the signals pi.go maps them to).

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

/** A hand-built snapshot: Go's Snapshot{...} literal (every other field zero). */
function snap(p: Partial<Snapshot> & { startedAt: Date }): Snapshot {
  return {
    spawnN: 0, step: '', model: '', harness: '', pid: 0, thresholds: {}, begun: false,
    workSignals: 0, noiseCount: 0, lastWork: null, lastNoise: null,
    waiting: false, waitingSince: null, lastOutput: null, modelCallLatenciesMs: [], tools: [],
    turnEnded: false, turnEndedAt: null, turnError: false, turnErrText: '', turnErrAt: null,
    toolCalls: 0, recentFiles: [], waitCalls: 0, waitSeconds: 0, lastError: '', exit: null, contextWindows: null,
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
  tr.waitingModel(); // the harness went on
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
  tr2.waitingModel(); // a new turn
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

test('TestJudgeRuleTable/rule 3 tool_hung only past Y; a long tool within Y survives (#83)', { timeout: 5_000 }, () => {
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
  tr.toolStart('c1', 'bash', '{}'); // closes the model phase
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
  c.advance(7 * MIN); // past T, in tool/idle time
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
    ['the whole T, fifty fast calls of 40s', 0, 90 * MIN, repeat(50, 40 * SEC), CauseStepTimeoutLongTask],
    ['the whole T, the p90 tail past the bound', 0, 90 * MIN, repeat(4, 10 * SEC, 200 * SEC), CauseStepTimeoutSlowModel],
  ];
  for (const [name, prior, age, calls, want] of cases) {
    const s = snap({ step: 'code', spawnN: 4, begun: true, startedAt: at(now, -age), thresholds: { stepTimeoutMs: T, priorRuntimeMs: prior }, modelCallLatenciesMs: calls });
    const v = judge(s, now, 0);
    assert.equal(v?.cause, want, name);
    assert.ok(v.evidence.includes('of the bound') && v.evidence.includes('median'), `${name}: ${v.evidence}`);
  }
  // the code attempt 4 evidence verbatim
  const s = snap({ step: 'code', spawnN: 4, begun: true, startedAt: at(now, -(12 * MIN + 38 * SEC)), thresholds: { stepTimeoutMs: T, priorRuntimeMs: 77 * MIN + 22 * SEC }, modelCallLatenciesMs: repeat(5, 12 * MIN) });
  assert.equal(
    judge(s, now, 0)?.evidence,
    'step ran 1h30m0s cumulatively (1h17m22s before this dispatch + 12m38s now), bound 1h30m0s; this dispatch ran 14% of the bound and completed 5 model calls (median 12m0s, p90 12m0s); the slow-model cause needs at least 50% of the bound and, from at least 5 completed calls, a median over 1m0s or a p90 over 3m0s',
  );
});

// --- w72: the task lane's subset (polyforge#72) and the step lane's priority ---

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
  s = { ...s, workSignals: 1, tools: [{ id: '', name: 'bash', args: '', summary: '', since: s.startedAt, lastActive: null }] };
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
  const tool = { id: 't1', name: 'Bash', args: '', summary: '', since: start, lastActive: null };
  let s = snap({ begun: true, startedAt: start, thresholds: t, workSignals: 3, turnEnded: true, turnEndedAt: at(start, MIN), tools: [tool] });
  assert.equal(judge(s, now, MIN)?.cause, CauseEndedWithoutResult, 'rule 1b outranks 3');
  s = snap({ begun: true, startedAt: start, thresholds: t, workSignals: 3, turnError: true, turnErrAt: at(start, MIN), turnErrText: 'boom', waiting: true, waitingSince: start });
  assert.equal(judge(s, now, MIN)?.cause, CauseModelError, 'rule 1 outranks 2');
  s = snap({ begun: true, startedAt: start, thresholds: t, workSignals: 3, turnEnded: true, turnEndedAt: at(start, MIN), tools: [tool] });
  assert.equal(judgeTask(s, now)?.cause, CauseToolHung, 'a task keeps its subset');
});

// --- w51: the slow-model attribution reads single-call latency (polyforge#51) ---

/** polyforge#25's dying dispatch: 652 calls, median 6s, p90 15s, longest 120s. */
function w51P25(): number[] {
  return [...repeat(560, 6 * SEC), ...repeat(90, 15 * SEC), 120 * SEC, 90 * SEC];
}

test('TestW51SlowModelJudgesSingleCallLatency', { timeout: 5_000 }, () => {
  const now = unix(10_000_000);
  const cases: [string, number, number, number[], string][] = [
    ['polyforge#25: many fast calls, over half the clock waiting', 0, T, w51P25(), CauseStepTimeoutLongTask],
    ['five calls of 70s, waiting share 5m of 90m', 0, T, repeat(5, 70 * SEC), CauseStepTimeoutSlowModel],
    ['median 10s but the p90 tail over 180s', 0, T, repeat(4, 10 * SEC, 200 * SEC), CauseStepTimeoutSlowModel],
    ['four slow calls, mostly waiting', 0, T, repeat(4, 20 * MIN), CauseStepTimeoutLongTask],
    ['one call still in progress, four completed fast calls', 0, T, repeat(4, 30 * SEC), CauseStepTimeoutLongTask],
    ['fifty calls of 40s, waiting share 80m of 90m', 0, T, repeat(50, 40 * SEC), CauseStepTimeoutLongTask],
    ['slow calls, but the dispatch ran 12m38s of the 90m bound', 77 * MIN + 22 * SEC, 12 * MIN + 38 * SEC, repeat(5, 12 * MIN), CauseStepTimeoutLongTask],
    ['exactly half of T, six calls of 7m', 45 * MIN, 45 * MIN, repeat(6, 7 * MIN), CauseStepTimeoutSlowModel],
  ];
  for (const [name, prior, age, calls, want] of cases) {
    const s = snap({ step: 'code', spawnN: 4, begun: true, startedAt: at(now, -age), thresholds: { stepTimeoutMs: T, priorRuntimeMs: prior }, modelCallLatenciesMs: calls });
    const v = judge(s, now, 0);
    assert.equal(v?.cause, want, name);
    assert.ok(v.evidence.includes('of the bound') && v.evidence.includes('median'), name);
  }
});

test('TestW51TrackerRecordsCompletedCallLatencies', { timeout: 5_000 }, () => {
  const c = new FixClock(unix(1000));
  const tr = newTrackerAt(c, { silenceMs: 10 * HOUR, toolMs: HOUR, stepTimeoutMs: HOUR });
  for (let i = 0; i < 3; i++) {
    tr.waitingModel();
    c.advance(6 * SEC);
    tr.turnEnded(false, '');
  }
  assert.deepEqual(tr.snapshot(c.now).modelCallLatenciesMs, [6 * SEC, 6 * SEC, 6 * SEC]);
  tr.waitingModel(); // the call in progress is recorded nowhere
  c.advance(2 * MIN);
  assert.equal(tr.snapshot(c.now).modelCallLatenciesMs.length, 3);
  c.advance(MIN);
  tr.turnEnded(false, '');
  tr.observeTick(c.add(-MIN), 3 * MIN); // cutoff in the past, shift the unwatched span
  const l = tr.snapshot(c.now).modelCallLatenciesMs;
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

test('TestW51P25FixtureShape', { timeout: 5_000 }, () => {
  const l = w51P25();
  assert.equal(l.length, 652);
  assert.equal(medianDuration(l), 6 * SEC);
  assert.equal(p90Duration(l), 15 * SEC);
});

test('TestW51P90NearestRank', { timeout: 5_000 }, () => {
  assert.equal(p90Duration(repeat(9, 10 * SEC, 200 * SEC)), 10 * SEC);
  const twenty = Array.from({ length: 20 }, (_, i) => (20 - i) * SEC);
  assert.equal(p90Duration(twenty), 18 * SEC);
  assert.equal(p90Duration([42 * SEC]), 42 * SEC);
});

// --- model_hung cadence: pi's records as the signals pi.go maps them to ---

/**
 * Go: piStreamUntilSilence — agent_start (alive), turn_start (alive, waiting), message_start (alive), then a
 * thinking_delta (output:thinking) every 30s for streamFor; answers the instant of the last output.
 */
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
