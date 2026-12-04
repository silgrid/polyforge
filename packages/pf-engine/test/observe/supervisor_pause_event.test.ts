// supervisor_pause_event.test.ts — Go: internal/polyforge/observe/supervisor_pause_event_test.go (polyforge#286
// dev.29 D3d): the two observable parts of the fix that the repro does not encode.
//
//   - acceptance 3: one durable event per observation gap naming how long the supervisor was paused;
//   - the recorded model-call latency: a model call that was open when the host froze and closed after the resume
//     must not carry the frozen span into the latency that classifies step_timeout_long_task vs _slow_model
//     (polyforge#51: rule 4 reads the completed calls' latencies).
//
// Both are driven through the monitor's tick path against the same injectable clock as the repro (FakeClock /
// newTickDrivenMonitor of fake.ts; tick/dispatch are spelled here as in supervisor_pause_repro.test.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Thresholds, Tracker } from '../../src/supervise/index.ts';
import type { Monitor } from '../../src/observe/monitor.ts';
import { FakeClock, HOUR, MIN, T, bodyOf, eventsOf, newTickDrivenMonitor, noVerdict } from './fake.ts';

/** Go: tick — one supervisor tick (what run's ticker case calls). */
function tick(m: Monitor): Promise<void> {
  return m.onTick();
}

/** Go: dispatch — starts one dispatch at the clock's current instant. */
function dispatch(m: Monitor, clk: FakeClock, th: Thresholds): Tracker {
  m.link.fact({ kind: 'step_started', step: 'fix', spawnN: 1, model: 'm', harness: 'pi', startedAt: clk.now(), thresholds: th });
  return m.link.tracker(1);
}

const start = (): FakeClock => new FakeClock(new Date(1_700_000_000_000));

// The event test uses the kind as a literal ON PURPOSE (Go: it must compile against the pre-fix tree, where
// EvSupervisorPaused does not exist, so its failure there is "no event", not a build error).
test('TestSupervisorPauseIsRecordedOncePerGap', T, async (t) => {
  const clk = start();
  const { m } = await newTickDrivenMonitor(t, clk, MIN);
  dispatch(m, clk, { silenceMs: 10 * HOUR, toolMs: 10 * HOUR, stepTimeoutMs: 10 * HOUR });
  await tick(m); // the first observation: the window opens here
  noVerdict(m, 'the opening tick');

  clk.advance(HOUR);
  await tick(m); // the first tick after the gap: one pause, one event
  noVerdict(m, 'the first tick after the gap');

  const evs = await eventsOf(m, 'supervisor_paused');
  assert.equal(evs.length, 1, `supervisor_paused events = ${evs.length}, want exactly one per gap`);
  const body = bodyOf(evs[0]!) as { paused_ms?: number; poll_interval_ms?: number };
  assert.equal(body.paused_ms, HOUR, `paused_ms = ${body.paused_ms}, want ${HOUR} (the full tick-to-tick gap)`);
  assert.equal(body.poll_interval_ms, MIN, `poll_interval_ms = ${body.poll_interval_ms}, want the declared cadence ${MIN}`);

  // A normal tick afterwards is not a new gap.
  clk.advance(MIN);
  await tick(m);
  const n = (await eventsOf(m, 'supervisor_paused')).length;
  assert.equal(n, 1, `supervisor_paused events = ${n} after a normal tick, want 1`);
});

// The between-steps clock (driver_stalled) is judged from the same wall span: a host freeze between steps must not
// look like a driver stuck for the frozen hour.
test('TestSupervisorPauseDoesNotStallTheDriver', T, async (t) => {
  const clk = start();
  const { m } = await newTickDrivenMonitor(t, clk, MIN);
  m.cfg.driverStallMs = 10 * MIN;
  await tick(m); // between steps, window opens
  clk.advance(HOUR);
  await tick(m); // the first tick after the gap
  noVerdict(m, 'the first tick after a 1h observation gap between steps');
});

// A model wait open at the freeze, closed by the first post-resume tool start before the tick: the recorded call
// latency loses the frozen hour.
test('TestFrozenModelCloseDoesNotBookTheGap', T, async (t) => {
  const clk = start();
  const { m } = await newTickDrivenMonitor(t, clk, MIN);
  const tr = dispatch(m, clk, { silenceMs: 10 * HOUR, toolMs: 10 * HOUR, stepTimeoutMs: 10 * HOUR });
  await tick(m);
  tr.waitingModel();

  clk.advance(HOUR);
  tr.toolStart('t1', 'bash', '{"command":"go test ./..."}'); // closes the model phase
  await tick(m);

  const lat = tr.snapshot(clk.now()).modelCallLatenciesMs;
  assert.ok(
    lat.length === 1 && lat[0]! <= 2 * MIN,
    `model call latencies after a 1h observation gap = ${JSON.stringify(lat)}ms, want one call of ~one poll interval (the frozen hour must not count)`,
  );
});
