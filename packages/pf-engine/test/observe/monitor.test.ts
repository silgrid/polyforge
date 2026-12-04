// monitor.test.ts — Go: internal/polyforge/observe/monitor_test.go (polyforge#286 dev.29 D3d): the supervisor
// surface — driver death and the storm guard, the rules of v2-converge 2.3 applied through the driver's facts and
// the harness Tracker (each historical incident replayed), the verdict fence (one verdict per dispatch, silence
// until step_ended, state per dispatch), driver_stalled with its human-wait exemption, and the select-never-blocks
// proofs.
//
// The non-blocking test is the MUTATION-HONEST kind: the fake push blocks on a promise the TEST controls. If an
// implementation regressed to awaiting it inline in the loop, the "monitor still processes facts meanwhile"
// assertion would time out and the suite would go red.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CauseHarnessSilent,
  CauseModelError,
  CauseModelHung,
  CauseStepTimeoutLongTask,
  CauseStepTimeoutSlowModel,
  CauseToolHung,
  OutcomeExitedWithoutResult,
  OutcomeResult,
  OutputText,
  OutputThinking,
  type Defaults,
  type DriverStalled,
  type StepDead,
  type Verdict,
} from '../../src/supervise/index.ts';
import { EvJobStarted, EvJobStopped, EvNeedsRecovery, EvPublished } from '../../src/observe/events.ts';
import { OBNeedsRecovery, RecoverDeath, RecoverDriverStalled, RTRecovered, type PushFunc } from '../../src/observe/monitor.ts';
import {
  FakeHandle,
  HOUR,
  SEC,
  T,
  eventsOf,
  expectNoOB,
  expectNoVerdict,
  newTestMonitor,
  nextVerdict,
  pushed,
  rawWrite,
  sleep,
  soon,
  startDispatch,
  waitOB,
  writeExec,
} from './fake.ts';

function stepDead(v: Verdict): StepDead | undefined {
  return v.kind === 'step_dead' ? v : undefined;
}

function driverStalled(v: Verdict): DriverStalled | undefined {
  return v.kind === 'driver_stalled' ? v : undefined;
}

test('TestDeathDetectionSendsNeedsRecovery', T, async (t) => {
  const h = new FakeHandle('att_1');
  const { m, ob } = await newTestMonitor(t, h);

  h.die();

  const msg = await waitOB(ob, 'WINeedsRecovery(death)');
  assert.equal(msg.kind, OBNeedsRecovery, 'kind');
  assert.equal(msg.reason, RecoverDeath, 'reason');
  assert.equal(msg.spawn_n, 1, 'spawn fencing');
  assert.equal(msg.work_item, 'wi_test', 'work item');
  await soon(500, 'needs_recovery event written', async () => (await eventsOf(m, EvNeedsRecovery)).length === 1);
});

test('TestStormGuardSingleNeedsRecoveryPerAttempt', T, async (t) => {
  const h = new FakeHandle('att_1');
  const { m, ob } = await newTestMonitor(t, h);

  // Signal 1: the driver died.
  h.die();
  const msg = await waitOB(ob, 'first WINeedsRecovery');
  assert.equal(msg.reason, RecoverDeath, 'reason');

  // Signal 2..n: everything a dying driver can still emit — a dispatch whose harness errored. Exactly ONE
  // WINeedsRecovery may leave the monitor for this attempt ("已发后静默到恢复完成").
  const tr = startDispatch(m, 1, 'code', { silenceMs: HOUR });
  tr.waitingModel();
  tr.turnEnded(false, 'upstream API error (401)');
  await expectNoOB(ob, 250, 'storm-suppressed duplicate signals');

  // Recovery: a NEW attempt re-arms the guard. Its death is reported again — with the new derivation counter.
  const h2 = new FakeHandle('att_2');
  m.rtQ.push({ msg: { kind: RTRecovered, work_item: 'wi_test', spawn_n: 2 }, handle: h2 });
  await soon(500, 'recovery adopted', () => m.currentSpawn() === 2);
  h2.die();
  const msg2 = await waitOB(ob, 'WINeedsRecovery for the new attempt');
  assert.equal(msg2.spawn_n, 2, `new derivation must fence its own messages: ${JSON.stringify(msg2)}`);
  // Exactly two messages total for the whole scenario.
  await expectNoOB(ob, 250, 'no third message');
});

// A daemon-initiated close arms the sealing suppression (markClosing): the driver's exit that follows is EXPECTED,
// not a death.
test('TestExpectedExitAfterMarkClosingIsSilent', T, async (t) => {
  const h = new FakeHandle('att_1');
  const { m, ob } = await newTestMonitor(t, h);

  m.markClosing();
  h.die();
  await expectNoOB(ob, 250, 'post-close exit');
});

// ---------------------------------------------------------------------------
// the rules, one dispatch at a time (the pure rule table lives in package supervise; these prove the supervisor
// applies it per dispatch and speaks once).

test('TestRuleHarnessSilentZeroSignalsAfterSpawn', T, async (t) => {
  // incident class: #114 zero events — the harness is stuck at startup (or its stdout is held by a grandchild) and
  // only ever times out.
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h);
  startDispatch(m, 1, 'grill', { silenceMs: 60 });

  const v = await nextVerdict(m, 'harness_silent');
  const dead = stepDead(v);
  assert.ok(
    dead !== undefined && dead.cause === CauseHarnessSilent && dead.spawnN === 1 && dead.step === 'grill',
    `verdict = ${JSON.stringify(v)}, want step_dead harness_silent for grill@1`,
  );
  // the supervisor stays silent for that spawn until step_ended
  await expectNoVerdict(m, 150, 'after the verdict');
});

test('TestRuleHarnessSilentUINoiseDoesNotCountAsWork', T, async (t) => {
  // F15: a background extension streams UI refreshes that kept the old "any record is life" rule fresh forever.
  // Noise is not work.
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h);
  const tr = startDispatch(m, 1, 'grill', { silenceMs: 80 });
  const noise = setInterval(() => tr.noise(), 5);
  try {
    const v = await nextVerdict(m, 'harness_silent through noise');
    const dead = stepDead(v);
    assert.ok(dead !== undefined && dead.cause === CauseHarnessSilent, `verdict = ${JSON.stringify(v)}, want harness_silent (UI noise is silence)`);
    assert.ok(dead.evidence.includes('non-work records'), `evidence should say noise was seen: ${JSON.stringify(dead.evidence)}`);
  } finally {
    clearInterval(noise);
  }
});

test('TestRuleModelErrorAfterGraceNotBefore', T, async (t) => {
  // F5: the turn ENDED on a fatal provider error and the session sits idle forever. Rule 1 judges it one grace
  // after the error — not instantly, not never.
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h, (c) => {
    c.modelErrorGraceMs = 150;
  });
  const tr = startDispatch(m, 1, 'fix', { silenceMs: HOUR, toolMs: HOUR, stepTimeoutMs: HOUR });
  tr.waitingModel();
  tr.modelOutput(OutputText);
  tr.turnEnded(false, 'upstream API error 529');
  const t0 = Date.now();
  await expectNoVerdict(m, 60, 'inside the grace');
  const v = await nextVerdict(m, 'model_error');
  const dead = stepDead(v);
  assert.ok(dead !== undefined && dead.cause === CauseModelError, `verdict = ${JSON.stringify(v)}, want model_error`);
  const since = Date.now() - t0;
  assert.ok(since >= 120, `model_error came after only ${since}ms: the grace was not honoured`);
  assert.ok(dead.evidence.includes('529'), `evidence must carry the error text: ${JSON.stringify(dead.evidence)}`);
});

test('TestRuleModelErrorClearedByRecovery', T, async (t) => {
  // the harness went on (auto-retry): no verdict
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h, (c) => {
    c.modelErrorGraceMs = 100;
  });
  const tr = startDispatch(m, 1, 'fix', { silenceMs: HOUR });
  tr.turnEnded(false, '429');
  await sleep(30);
  tr.waitingModel(); // a new turn: the harness retried
  await expectNoVerdict(m, 200, 'after the harness went on');
});

test('TestRuleModelHungWaitingForModelNoOutput', T, async (t) => {
  // #114: the provider call never returns mid-step.
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h);
  const tr = startDispatch(m, 1, 'fix', { silenceMs: 90, toolMs: HOUR, stepTimeoutMs: HOUR });
  tr.waitingModel();
  const v = await nextVerdict(m, 'model_hung');
  const dead = stepDead(v);
  assert.ok(dead !== undefined && dead.cause === CauseModelHung, `verdict = ${JSON.stringify(v)}, want model_hung`);
});

test('TestRuleModelHungNotWhileTokensFlow', T, async (t) => {
  // token-level granularity: a long reply that keeps streaming is alive
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h);
  const tr = startDispatch(m, 1, 'fix', { silenceMs: 90 });
  tr.waitingModel();
  const deadline = Date.now() + 400;
  while (Date.now() < deadline) {
    tr.modelOutput(OutputThinking);
    await sleep(10);
  }
  await expectNoVerdict(m, 10, 'a streaming model is not hung');
});

test('TestRuleLongToolWithinYSurvives', T, async (t) => {
  // #83: a long build/edit is live work, not a hang — the old lane killed it deterministically; now it only
  // matters past Y.
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h);
  const tr = startDispatch(m, 1, 'fix', { silenceMs: 50, toolMs: HOUR, stepTimeoutMs: HOUR });
  tr.waitingModel();
  tr.toolStart('c1', 'bash', '{"command":"go test ./..."}');
  await expectNoVerdict(m, 300, 'a tool running within Y with the model quiet');
});

test('TestRuleToolHungBeyondY', T, async (t) => {
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h);
  const tr = startDispatch(m, 1, 'fix', { silenceMs: HOUR, toolMs: 80, stepTimeoutMs: HOUR });
  tr.toolStart('c1', 'bash', '{"command":"sleep infinity"}');
  const v = await nextVerdict(m, 'tool_hung');
  const dead = stepDead(v);
  assert.ok(dead !== undefined && dead.cause === CauseToolHung, `verdict = ${JSON.stringify(v)}, want tool_hung`);
  assert.ok(
    dead.evidence.includes('bash') && dead.evidence.includes('sleep infinity'),
    `evidence must name the tool and its args: ${JSON.stringify(dead.evidence)}`,
  );
});

test('TestRuleStepTimeoutTrickleWedgePastT', T, async (t) => {
  // #117/#124: the step trickles one progress record per window forever; no silence rule ever fires. Only the
  // CUMULATIVE bound can — and it counts the runtime earlier dispatches of the step already spent. This dispatch
  // runs only a sixth of T (the rest was spent before it), so although its own time all goes to the model the
  // expiry is the step's length, not this model (D1): long_task. Only a tick delayed past half of T (300ms) could
  // flip the attribution, and the timing check below already fails at 250ms.
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h);
  const tr = startDispatch(m, 1, 'fix', { silenceMs: HOUR, toolMs: HOUR, stepTimeoutMs: 600, priorRuntimeMs: 500 });
  tr.waitingModel();
  const trickle = setInterval(() => tr.modelOutput(OutputText), 10); // the trickle
  try {
    const t0 = Date.now();
    const v = await nextVerdict(m, 'step_timeout');
    const dead = stepDead(v);
    assert.ok(
      dead !== undefined && dead.cause === CauseStepTimeoutLongTask,
      `verdict = ${JSON.stringify(v)}, want step_timeout_long_task (this dispatch ran a sixth of T: the step's history spent the rest)`,
    );
    const since = Date.now() - t0;
    assert.ok(since <= 250, `T accumulates across dispatches: fired after ${since}ms, want ~100ms (500ms already spent)`);
  } finally {
    clearInterval(trickle);
  }
});

test('TestRuleTwoRulesAtOnceOneVerdictLowestNumberWins', T, async (t) => {
  // harness never worked (rule 0) AND the step is already over T (rule 4): exactly ONE verdict, the
  // lower-numbered rule's.
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h);
  startDispatch(m, 1, 'fix', { silenceMs: 40, stepTimeoutMs: 40 });
  const v = await nextVerdict(m, 'priority');
  const dead = stepDead(v);
  assert.ok(dead !== undefined && dead.cause === CauseHarnessSilent, `verdict = ${JSON.stringify(v)}, want harness_silent (rule 0 outranks rule 4)`);
  await expectNoVerdict(m, 150, 'no second verdict for the same dispatch');
});

test('TestStateIsPerDispatchDroppedOnStepEnded', T, async (t) => {
  // #124: turn/tool state of one step must never survive into the next.
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h);
  const th = { silenceMs: HOUR, toolMs: 100, stepTimeoutMs: HOUR };
  const tr1 = startDispatch(m, 1, 'a', th);
  tr1.toolStart('c1', 'bash', '{}');
  await soon(SEC, 'dispatch 1 adopted', async () => (await m.activity()).inDispatch);
  // the step ended before Y; the next dispatch starts clean
  m.link.fact({ kind: 'step_ended', step: 'a', spawnN: 1, outcome: OutcomeResult, exitCode: 0 });
  const tr2 = startDispatch(m, 2, 'b', th);
  tr2.alive();
  await expectNoVerdict(m, 300, 'a tool of the ended dispatch must not poison the next');
  // late records of the dead spawn are ignored, never resurrected
  assert.ok(!m.link.tracker(1).snapshot(new Date()).begun, 'a released dispatch must not come back with state');
});

test('TestVerdictForNewDispatchAfterStepEnded', T, async (t) => {
  // one verdict per DISPATCH: a new dispatch is judged afresh
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h);
  startDispatch(m, 1, 'a', { silenceMs: 40 });
  assert.ok(stepDead(await nextVerdict(m, 'first')) !== undefined, 'no first verdict');
  m.link.fact({ kind: 'step_ended', step: 'a', spawnN: 1, outcome: OutcomeExitedWithoutResult, exitCode: 0 });
  startDispatch(m, 2, 'a', { silenceMs: 40 });
  const v = await nextVerdict(m, 'second');
  const dead = stepDead(v);
  assert.ok(dead !== undefined && dead.spawnN === 2, `second dispatch verdict = ${JSON.stringify(v)}`);
});

test('TestNoVerdictsWhileRecovering', T, async (t) => {
  const h = new FakeHandle('att_1');
  const { m, ob } = await newTestMonitor(t, h);
  startDispatch(m, 1, 'a', { silenceMs: 40 });
  h.die();
  await waitOB(ob, 'death');
  await expectNoVerdict(m, 200, 'the driver is being relaunched');
});

// ---------------------------------------------------------------------------
// the driver between steps

test('TestDriverStalledBetweenStepsEscalatesToRecovery', T, async (t) => {
  // the driver is neither in a step nor waiting on a human past N (e.g. a push child stuck holding the lock)
  const h = new FakeHandle('att_1');
  const { m, ob } = await newTestMonitor(t, h, (c) => {
    c.driverStallMs = 80;
  });
  const v = await nextVerdict(m, 'driver_stalled');
  const st = driverStalled(v);
  assert.ok(st !== undefined && st.durationMs >= 80, `verdict = ${JSON.stringify(v)}, want driver_stalled`);
  const msg = await waitOB(ob, 'driver_stalled recovery');
  assert.ok(msg.reason === RecoverDriverStalled && msg.kind === OBNeedsRecovery, `OB message = ${JSON.stringify(msg)}`);
  await expectNoOB(ob, 150, 'one escalation per gap');
});

test('TestNoTimersWhileWaitingForHuman', T, async (t) => {
  // #99: a parked question has no step process — no dispatch timer and no stall clock may run, however long the
  // human takes.
  const h = new FakeHandle('att_1');
  const { m, ob } = await newTestMonitor(t, h, (c) => {
    c.driverStallMs = 60;
  });
  const tr = startDispatch(m, 1, 'grill', { silenceMs: 60, toolMs: 60, stepTimeoutMs: 60 });
  tr.alive();
  m.link.fact({ kind: 'step_ended', step: 'grill', spawnN: 1, outcome: OutcomeResult, exitCode: 0 });
  m.link.fact({ kind: 'step_waiting_human', step: 'grill', spawnN: 1, questionId: 'q1' });
  await expectNoVerdict(m, 400, 'waiting on a human');
  await expectNoOB(ob, 10, 'no stall while a human is asked');
});

// ---------------------------------------------------------------------------
// select non-blocking proofs (mutation-honest: a blocking implementation turns these red through the soon()
// timeout)

test('TestMonitorNotBlockedByPushInFlight', T, async (t) => {
  const h = new FakeHandle('att_1');
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let pushes = 0;
  const { m } = await newTestMonitor(t, h, (c) => {
    c.push = (async () => {
      pushes++;
      await released; // the "long" push
      return pushed('sha_slow');
    }) as PushFunc;
  });

  // execution.json v1 commits → an async push starts and parks.
  writeExec(m, 1, 'code');
  await soon(500, 'push started', () => pushes > 0);

  // The monitor must keep consuming facts while the push is in flight.
  m.link.fact({ kind: 'step_started', step: 'code', spawnN: 1, harness: '', startedAt: new Date(), thresholds: {} });
  await soon(300, 'fact consumed while the push is in flight', async () => (await m.activity()).inDispatch);

  // Only ONE push may be in flight per WI: the parked push holds the gate, and a v2 bump must NOT start a second
  // one yet.
  writeExec(m, 2, 'code');
  await sleep(80);
  assert.equal(pushes, 1, 'pushes started (single in-flight gate)');

  release();
  await soon(500, 'first push settles', async () => (await eventsOf(m, EvPublished)).length >= 1);
  // Now the still-dirty v2 gets its turn.
  await soon(500, 'second push after gate freed', () => pushes >= 2);
});

test('TestPushIsEventTriggeredNotPolled', T, async (t) => {
  // the supervisor no longer polls execution.json: a file rewrite with no exec_committed fact publishes nothing,
  // the fact does
  const h = new FakeHandle('att_1');
  let pushes = 0;
  const { m } = await newTestMonitor(t, h, (c) => {
    c.push = (async () => {
      pushes++;
      return pushed('sha');
    }) as PushFunc;
  });
  await soon(SEC, 'supervisor running', async () => (await eventsOf(m, EvJobStarted)).length === 1);
  await sleep(50); // past the seed read
  rawWrite(m, 5, 'code'); // file only, no fact
  await sleep(150);
  assert.equal(pushes, 0, 'a silent file rewrite must not trigger a push: the supervisor does not poll');
  m.link.fact({ kind: 'exec_committed', version: 5, step: 'code' });
  await soon(SEC, 'push on the commit-boundary fact', () => pushes === 1);
});

test('TestTranscriptSourceFollowsLatestStepStarted', T, async (t) => {
  // F3: the sync sources from the latest step_started.transcript_path
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h);
  const when = new Date();
  m.link.fact({ kind: 'step_started', step: 'a', spawnN: 1, harness: '', transcriptPath: '/cap/session/one.jsonl', startedAt: when, thresholds: {} });
  m.link.fact({
    kind: 'step_started',
    step: 'a',
    spawnN: 2,
    harness: '',
    transcriptPath: '/cap/session/two.jsonl',
    startedAt: when,
    thresholds: {},
    resumed: true,
  });
  await soon(SEC, 'both facts consumed', async () => (await m.activity()).spawnN === 2);
  const snap = m.transcriptSnapshot();
  assert.ok(
    snap.dst === '/cap/session/two.jsonl' && snap.src === '/cap/session/two.jsonl',
    `transcript snapshot = ${JSON.stringify(snap)}, want the latest dispatch's (resumed: src == dst)`,
  );
});

test('TestLiveProgressFaceReadsTheCurrentDispatch', T, async (t) => {
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h);
  const p0 = await m.liveProgress();
  assert.ok(!p0.inDispatch, `no dispatch yet: ${JSON.stringify(p0)}`);
  const tr = startDispatch(m, 1, 'fix', { silenceMs: HOUR });
  await soon(SEC, 'dispatch adopted', async () => (await m.liveProgress()).inDispatch);
  tr.toolStart('c1', 'edit', '{"path":"internal/a.go"}');
  tr.toolEnd('c1', 'edit');
  tr.toolStart('c2', 'bash', '{"command":"go test ./..."}');
  const p = await m.liveProgress();
  assert.ok(
    p.step === 'fix' && p.command === 'go test ./...' && p.toolCalls === 2 && p.recentFiles.length === 1 && p.recentFiles[0] === 'internal/a.go',
    `live progress ${JSON.stringify(p)}`,
  );
  m.link.fact({ kind: 'step_ended', step: 'fix', spawnN: 1, outcome: OutcomeResult, exitCode: 0 });
  await soon(SEC, 'dispatch dropped', async () => !(await m.liveProgress()).inDispatch);
});

// polyforge#176: the in-flight dispatch's activity names its candidate, effort included (the ops status CANDIDATE
// column).
test('TestActivityCarriesCandidateWithEffort', T, async (t) => {
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h);
  const th = { silenceMs: HOUR, stepTimeoutMs: HOUR };
  m.link.fact({
    kind: 'step_started',
    step: 'fix',
    spawnN: 1,
    model: 'claude-opus-5-5',
    effort: 'high',
    harness: 'claude',
    startedAt: m.link.clock(),
    thresholds: th,
  });
  await soon(SEC, 'dispatch 1 adopted', async () => (await m.activity()).inDispatch);
  assert.equal((await m.activity()).candidate, 'claude:claude-opus-5-5:high', 'candidate');
  m.link.fact({ kind: 'step_ended', step: 'fix', spawnN: 1, outcome: OutcomeResult, exitCode: 0 });
  startDispatch(m, 2, 'b', th); // model m on pi, no effort
  await soon(SEC, 'dispatch 2 adopted', async () => (await m.activity()).spawnN === 2);
  assert.equal((await m.activity()).candidate, 'pi:m', 'candidate');
});

// A daemon-initiated close stays quiet even when a recovery it was queued behind adopts a new derivation: that
// derivation's expected exit raises nothing either.
test('TestMarkClosingOutlivesARecovery', T, async (t) => {
  const h = new FakeHandle('att_1');
  const { m, ob } = await newTestMonitor(t, h);
  m.markClosing();
  const h2 = new FakeHandle('att_2');
  m.rtQ.push({ msg: { kind: RTRecovered, work_item: 'wi_test', spawn_n: 2 }, handle: h2 });
  await soon(SEC, 'recovery adopted', () => m.currentSpawn() === 2);
  h2.die();
  await expectNoOB(ob, 200, "the closed derivation's exit");
  const n = (await eventsOf(m, EvNeedsRecovery)).length;
  assert.equal(n, 0, 'needs_recovery events after markClosing');
});

// A monitor told to stop leaves the link's facts to its successor, even when its loop picks the facts case before
// the stop case.
test('TestStoppingMonitorLeavesFactsToItsSuccessor', T, async (t) => {
  const { m } = await newTestMonitor(t, new FakeHandle('att_1'));
  m.requestStop();
  await soon(SEC, 'the monitor stopped', async () => (await eventsOf(m, EvJobStopped)).length === 1);
  m.link.fact({ kind: 'step_started', step: 'next', spawnN: 7, harness: '', startedAt: new Date(), thresholds: {} });
  await m.drainFacts(); // the select's facts case, taken after the stop
  const facts = m.link.facts.drain();
  assert.equal(facts.length, 1, "the stopping monitor consumed the successor's facts");
});

// TestLiveStepTimeoutReachesInFlightDispatch pins s13 #1: a reloaded step_timeout is recomputed at EVERY tick as
// max(live global, the step's own floor), so the change reaches a dispatch that started under the old value. On
// the pre-fix code the snapshot T stayed an hour.
test('TestLiveStepTimeoutReachesInFlightDispatch', T, async (t) => {
  let live = HOUR;
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h, (c) => {
    c.liveLimits = (): Defaults => ({ stepTimeoutMs: live });
  });
  startDispatch(m, 1, 'fix', { silenceMs: HOUR, toolMs: HOUR, stepTimeoutMs: HOUR, stepTimeoutFloorMs: 50 });
  // The operator lowers the global while the dispatch is in flight.
  live = 80;
  const t0 = Date.now();
  const v = await nextVerdict(m, 'live step_timeout');
  const dead = stepDead(v);
  assert.ok(
    dead !== undefined && (dead.cause === CauseStepTimeoutLongTask || dead.cause === CauseStepTimeoutSlowModel),
    `verdict = ${JSON.stringify(v)}, want a step_timeout cause`,
  );
  const since = Date.now() - t0;
  assert.ok(since <= SEC, `the live global must judge the in-flight dispatch (fired after ${since}ms)`);
});

// TestLiveStepTimeoutFloorStillWins pins the other half of the recompute: T = max(live global, StepTimeoutFloor),
// so a lower global never cuts a step below its own persisted floor.
test('TestLiveStepTimeoutFloorStillWins', T, async (t) => {
  const live = 50;
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h, (c) => {
    c.liveLimits = (): Defaults => ({ stepTimeoutMs: live });
  });
  startDispatch(m, 1, 'fix', { silenceMs: HOUR, toolMs: HOUR, stepTimeoutMs: HOUR, stepTimeoutFloorMs: 400 });
  await expectNoVerdict(m, 200, 'the step\'s own floor has not elapsed');
  const v = await nextVerdict(m, 'floor-bound step_timeout');
  assert.ok(stepDead(v) !== undefined, `verdict = ${JSON.stringify(v)}, want step_dead`);
});

// TestSettledDriverExitRecordsNoDeath (D10): a driver that exits over a workflow_status it stops on by design — a
// terminal one, or blocked (the owner park; recoverCore hands the WI to its owner) — finished: the runtime's close
// door still gets the request (recoverCore translates the status into the WI's close), but no needs_recovery event
// is recorded. A mid-workflow exit still records its agent_death (TestDeathDetectionSendsNeedsRecovery), as does a
// running one here.
test('TestSettledDriverExitRecordsNoDeath', T, async (t) => {
  const want: Record<string, number> = { completed: 0, failed_gate: 0, blocked: 0, running: 1 };
  for (const status of ['completed', 'failed_gate', 'blocked', 'running']) {
    const h = new FakeHandle('att_1');
    const { m, ob } = await newTestMonitor(t, h);
    const raw = JSON.stringify({
      capsule_id: 'cap_wi_test',
      work_item_id: 'wi_test',
      current_step: 'deliver',
      workflow_status: status,
      version: 9,
      steps: {},
    });
    writeFileSync(join(m.wi.capsuleDir, 'runtime-state', 'execution.json'), raw);
    h.die();
    const msg = await waitOB(ob, `the close request for a ${status} exit`);
    assert.ok(
      msg.kind === OBNeedsRecovery && msg.spawn_n === 1,
      `${status}: the runtime's close door must still get the request: ${JSON.stringify(msg)}`,
    );
    await sleep(50);
    const n = (await eventsOf(m, EvNeedsRecovery)).length;
    assert.equal(n, want[status], `${status}: the driver exit recorded ${n} needs_recovery event(s), want ${want[status]}`);
  }
});
