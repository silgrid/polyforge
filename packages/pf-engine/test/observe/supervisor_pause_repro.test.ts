// supervisor_pause_repro.test.ts — Go: internal/polyforge/observe/supervisor_pause_repro_test.go (polyforge#286
// dev.29 D3d): the supervisor's OWN observation gap (the 2026-10-26 04:37 incident). The host froze twice between
// 03:30 and 04:37; the daemon froze with it. When the daemon came back, the first tick judged every in-flight
// dispatch against wall-clock spans it had never observed — three work items were killed within 1.5s (tool_hung
// 1h8m8s / 58m53s bound 30m, model_hung 46m54s bound 10m) — although their step processes had been frozen with the
// daemon and had not hung at all.
//
// The tests drive the monitor's tick path DIRECTLY (the same onTick the run loop calls on every ticker beat) against
// an injectable clock, so a tick far apart from the previous one is expressed exactly and without timing flakiness:
// cfg.pollIntervalMs is the declared tick cadence, one tick is driven per poll interval, and "the observer stopped" is
// a tick that is simply not driven for many poll intervals while the clock advances. (pauseClock and
// newTickDrivenMonitor are the shared FakeClock / newTickDrivenMonitor of fake.ts.)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CauseToolHung, OutputText, type StepDead, type Thresholds, type Tracker } from '../../src/supervise/index.ts';
import type { Monitor } from '../../src/observe/monitor.ts';
import { FakeClock, HOUR, MIN, T, newTickDrivenMonitor, noVerdict } from './fake.ts';

/** Go: tick — one supervisor tick (what run's ticker case calls). */
function tick(m: Monitor): Promise<void> {
  return m.onTick();
}

/** Go: dispatch — starts one dispatch at the clock's current instant. */
function dispatch(m: Monitor, clk: FakeClock, th: Thresholds): Tracker {
  m.link.fact({ kind: 'step_started', step: 'fix', spawnN: 1, model: 'm', harness: 'pi', startedAt: clk.now(), thresholds: th });
  return m.link.tracker(1);
}

/** The step_dead among the verdicts drained now (null when none). */
function drainDead(m: Monitor): StepDead | null {
  let dead: StepDead | null = null;
  for (const v of m.link.verdicts.drain()) {
    if (v.kind === 'step_dead') dead = v;
  }
  return dead;
}

const start = (): FakeClock => new FakeClock(new Date(1_700_000_000_000));

// The incident's first family: a tool was in flight when the host froze. Its process was frozen too (no toolEnd, no
// new signal). The first tick after the daemon came back must not charge the frozen wall time to it.
test('TestHostFreezeDoesNotJudgeInFlightToolDead', T, async (t) => {
  const clk = start();
  const { m } = await newTickDrivenMonitor(t, clk, MIN);
  const tr = dispatch(m, clk, { silenceMs: 30 * MIN, toolMs: 30 * MIN, stepTimeoutMs: 90 * MIN });
  await tick(m); // tick 1: the dispatch is adopted, nothing is stale yet
  noVerdict(m, 'tick 1 (dispatch start)');

  tr.toolStart('t1', 'bash', '{"command":"go test ./..."}');
  await tick(m); // tick 2, one tick later: the tool has just begun
  noVerdict(m, 'tick 2 (tool just started)');

  // 03:30-04:37 of the incident: the host freezes, and the daemon — supervisor and step processes alike — with it.
  // No tick runs for an hour, and no harness signal arrives either.
  clk.advance(HOUR);

  await tick(m); // the FIRST tick after the freeze
  noVerdict(m, 'the first tick after a 1h observation gap (tool still in flight)');

  clk.advance(MIN);
  await tick(m);
  noVerdict(m, 'a minute after the observation gap');
});

// The incident's second family: the dispatch was waiting for the model when the host froze. Same shape, model_hung
// instead of tool_hung.
test('TestHostFreezeDoesNotJudgeModelWaitDead', T, async (t) => {
  const clk = start();
  const { m } = await newTickDrivenMonitor(t, clk, MIN);
  const tr = dispatch(m, clk, { silenceMs: 10 * MIN, toolMs: 30 * MIN, stepTimeoutMs: 90 * MIN });
  await tick(m);
  noVerdict(m, 'tick 1 (dispatch start)');

  tr.waitingModel();
  await tick(m);
  noVerdict(m, 'tick 2 (model wait just began)');

  clk.advance(47 * MIN); // model_hung 46m54s in the incident

  await tick(m);
  noVerdict(m, 'the first tick after a 47m observation gap (waiting for the model)');

  clk.advance(MIN);
  await tick(m);
  noVerdict(m, 'a minute after the observation gap');
});

// The cumulative step bound (T) is charged the same way, and it fires even when the step DID produce fresh work
// right after the gap: the frozen hour must not count into the running time. This is the acceptance shape "normal
// work signals before AND after the gap".
test('TestHostFreezeDoesNotCountTowardStepTimeout', T, async (t) => {
  const clk = start();
  const { m } = await newTickDrivenMonitor(t, clk, MIN);
  const tr = dispatch(m, clk, { silenceMs: 10 * MIN, toolMs: 30 * MIN, stepTimeoutMs: 45 * MIN });
  await tick(m);
  noVerdict(m, 'tick 1 (dispatch start)');

  tr.modelOutput(OutputText); // work before the gap
  await tick(m);
  noVerdict(m, 'tick 2 (work before the gap)');

  // The freeze: an hour of wall clock with no observation at all.
  clk.advance(HOUR);

  // The step (frozen with the daemon) resumes: work before the supervisor's next tick sees it.
  tr.modelOutput(OutputText);

  await tick(m); // the first tick after the gap: the step is provably working
  noVerdict(m, 'the first tick after a 1h observation gap (step resumed with work)');

  clk.advance(MIN);
  tr.modelOutput(OutputText);
  await tick(m);
  noVerdict(m, 'a minute after the observation gap');
});

// CONTROL (acceptance 2): a dispatch that really stops working is still killed inside its bound while the supervisor
// ticks normally. No freeze is simulated here — every tick is one declared poll interval apart, so an implementation
// that ignores time it never observed must still judge the silence it did observe.
test('TestRealHangIsStillJudgedWithinBound', T, async (t) => {
  const clk = start();
  const { m } = await newTickDrivenMonitor(t, clk, MIN);
  const tr = dispatch(m, clk, { silenceMs: 90 * MIN, toolMs: 30 * MIN, stepTimeoutMs: 5 * HOUR });
  await tick(m);
  tr.toolStart('t1', 'bash', '{"command":"go test ./..."}');

  let dead: StepDead | null = null;
  for (let i = 0; i < 31; i++) {
    // one observed minute per tick
    clk.advance(MIN);
    await tick(m);
    dead = drainDead(m) ?? dead;
    if (dead !== null) break;
  }
  assert.ok(dead !== null && dead.cause === CauseToolHung, `a real 30m tool hang must still be judged tool_hung; got ${JSON.stringify(dead)}`);
});

// CONTROL (acceptance 2, after a freeze): the rules re-arm across an observation gap instead of staying disarmed.
// The tool that was in flight when the host froze gets judged again once the supervisor has OBSERVED a full bound of
// silence — and only then.
test('TestRealHangAfterADeclaredGapIsJudgedAgain', T, async (t) => {
  const clk = start();
  const { m } = await newTickDrivenMonitor(t, clk, MIN);
  const tr = dispatch(m, clk, { silenceMs: 90 * MIN, toolMs: 30 * MIN, stepTimeoutMs: 5 * HOUR });
  await tick(m);
  tr.toolStart('t1', 'bash', '{"command":"go test ./..."}');
  await tick(m);

  clk.advance(HOUR); // the freeze: 60 unobserved minutes
  await tick(m);
  noVerdict(m, 'the first tick after the gap');

  // From here the tool NEVER ends and the supervisor observes minute after minute: the bound must be reached again,
  // in observed time.
  let dead: StepDead | null = null;
  for (let i = 0; i < 31; i++) {
    clk.advance(MIN);
    await tick(m);
    dead = drainDead(m) ?? dead;
    if (dead !== null) break;
  }
  assert.ok(dead !== null && dead.cause === CauseToolHung, `an observed 30m tool hang after a freeze must be judged tool_hung; got ${JSON.stringify(dead)}`);
});
