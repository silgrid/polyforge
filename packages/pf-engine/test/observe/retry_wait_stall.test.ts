// retry_wait_stall.test.ts — Go: internal/polyforge/observe/retry_wait_stall_test.go (polyforge#286 dev.29 D3d): the
// driver's declared retry backoff (step_retry_wait) is not a stalled driver. Between a failed dispatch's step_ended
// and its retry the driver may wait up to 9 minutes by decision; the supervisor's between-steps clock N starts at
// the declared end of that wait, so neither the default N (10m) nor a shorter configured one relaunches a driver
// that is merely pacing its retry.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OutcomeExitedWithoutResult, type Thresholds, type Tracker } from '../../src/supervise/index.ts';
import type { Monitor } from '../../src/observe/monitor.ts';
import { FakeClock, MIN, T, newTickDrivenMonitor } from './fake.ts';

/** Go: stalled — whether the monitor raised driver_stalled. */
function stalled(m: Monitor): boolean {
  return m.link.verdicts.drain().some((v) => v.kind === 'driver_stalled');
}

/** Go: tick — one supervisor tick (what run's ticker case calls). */
async function tick(m: Monitor): Promise<void> {
  await m.onTick();
}

/** Go: dispatch — starts one dispatch at the clock's current instant. */
function dispatch(m: Monitor, clk: FakeClock, th: Thresholds): Tracker {
  m.link.fact({ kind: 'step_started', step: 'fix', spawnN: 1, model: 'm', harness: 'pi', startedAt: clk.now(), thresholds: th });
  return m.link.tracker(1);
}

/** Go: tickFor — drives one tick per minute for d (inside the observation-gap threshold, so no tick declares a pause). */
async function tickFor(m: Monitor, clk: FakeClock, d: number): Promise<void> {
  for (const end = clk.now().getTime() + d; clk.now().getTime() < end; ) {
    clk.advance(MIN);
    await tick(m);
  }
}

/** Go: endDispatch — runs one dispatch to its step_ended at the clock's instant. */
async function endDispatch(m: Monitor, clk: FakeClock): Promise<void> {
  dispatch(m, clk, {});
  await tick(m);
  m.link.fact({ kind: 'step_ended', step: 'fix', spawnN: 1, outcome: OutcomeExitedWithoutResult, exitCode: 0 });
  await tick(m);
}

test('TestDeclaredRetryWaitDefersTheStallClock', T, async (t) => {
  for (const stall of [10 * MIN, 5 * MIN]) {
    const clk = new FakeClock(new Date(1_700_000_000_000));
    const { m } = await newTickDrivenMonitor(t, clk, MIN);
    m.cfg.driverStallMs = stall;
    await endDispatch(m, clk);
    const wait = 9 * MIN;
    m.link.fact({ kind: 'step_retry_wait', step: 'fix', cause: 'model_error', until: new Date(clk.now().getTime() + wait) });
    await tick(m);
    await tickFor(m, clk, wait + stall - MIN);
    assert.ok(!stalled(m), `stall ${stall / MIN}m: driver_stalled raised inside the declared ${wait / MIN}m wait plus N`);
    await tickFor(m, clk, 2 * MIN);
    assert.ok(stalled(m), `stall ${stall / MIN}m: a driver still between steps N after the declared wait must be judged stalled`);
  }
});

// The control: without the declaration the same gap is a stall at N.
test('TestUndeclaredGapStillStallsAtN', T, async (t) => {
  const clk = new FakeClock(new Date(1_700_000_000_000));
  const { m } = await newTickDrivenMonitor(t, clk, MIN);
  m.cfg.driverStallMs = 5 * MIN;
  await endDispatch(m, clk);
  await tickFor(m, clk, 6 * MIN);
  assert.ok(stalled(m), 'an undeclared 6m gap between steps must be judged stalled at N=5m');
});

// A declaration that ends before the clock already starts changes nothing (a stale or zero-length wait never
// rewinds N).
test('TestPastRetryWaitDoesNotRewindTheStallClock', T, async (t) => {
  const clk = new FakeClock(new Date(1_700_000_000_000));
  const { m } = await newTickDrivenMonitor(t, clk, MIN);
  m.cfg.driverStallMs = 5 * MIN;
  await endDispatch(m, clk);
  const since = m.phaseSince!; // setPhase always stamps it
  m.link.fact({ kind: 'step_retry_wait', step: 'fix', cause: 'model_error', until: new Date(since.getTime() - MIN) });
  await tick(m);
  assert.equal(
    m.phaseSince?.getTime(),
    since.getTime(),
    `a past declaration moved the stall clock from ${since.toISOString()} to ${m.phaseSince?.toISOString()}`,
  );
});

// A host freeze that spans the declared wait's end: the stall clock would start at until inside the unobserved
// span, and the first tick after the freeze would read the frozen remainder as driver time. The observation-gap
// discount starts N at the resume instead.
test('TestFreezeSpanningRetryWaitEndDoesNotStall', T, async (t) => {
  const clk = new FakeClock(new Date(1_700_000_000_000));
  const { m } = await newTickDrivenMonitor(t, clk, MIN);
  m.cfg.driverStallMs = 10 * MIN;
  await endDispatch(m, clk);
  m.link.fact({ kind: 'step_retry_wait', step: 'fix', cause: 'model_error', until: new Date(clk.now().getTime() + 9 * MIN) });
  await tick(m);
  await tickFor(m, clk, MIN); // T0+1m: observed
  clk.advance(20 * MIN); // frozen T0+1m .. T0+21m, across until (T0+9m)
  await tick(m);
  assert.ok(!stalled(m), "the first tick after a freeze spanning the wait's end raised driver_stalled");
  await tickFor(m, clk, 9 * MIN);
  assert.ok(!stalled(m), 'driver_stalled raised inside N of the resume');
  await tickFor(m, clk, 2 * MIN);
  assert.ok(stalled(m), 'a driver still between steps N after the resume must be judged stalled');
});
