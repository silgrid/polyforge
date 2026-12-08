// resident_wait_gap.test.ts — a dispatch's resident wait (step_heavy_wait: its process waits for a heavy-run slot)
// is an observation gap of its dispatch, anchored at the wait's START: when the wait ends, every stamp from before
// the wait moves forward by the wait — the dispatch's start (T counts no waiting time; the driver's declaredPause
// reads exactly this) and the last turn's end (rule 1b's clock restarts) — while a stamp the resumed turn wrote after
// the wait began stays put: the harness may move on before the driver's fact is drained, and a cutoff of "now"
// would push that stamp into the future and blind the model-wait rule for the wait's length. Driven through the
// tick path on the injected clock (fake.ts newTickDrivenMonitor), ticking through the wait at the declared cadence
// so the supervisor declares no gap of its own.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Thresholds, Tracker } from '../../src/supervise/index.ts';
import type { Monitor } from '../../src/observe/monitor.ts';
import { FakeClock, HOUR, MIN, T, newTickDrivenMonitor, noVerdict } from './fake.ts';

/** Go: tick — one supervisor tick (what run's ticker case calls). */
async function tick(m: Monitor): Promise<void> {
  await m.onTick();
}

/** Go: dispatch — starts one dispatch at the clock's current instant. */
function dispatch(m: Monitor, clk: FakeClock, th: Thresholds): Tracker {
  m.link.fact({ kind: 'step_started', step: 'fix', spawnN: 1, model: 'm', harness: 'pi', startedAt: clk.now(), thresholds: th });
  return m.link.tracker(1);
}

const iso = (d: Date | undefined): string => (d === undefined ? '<zero>' : d.toISOString());

test('a resident wait is an observation gap anchored at its start', T, async (t) => {
  const clk = new FakeClock(new Date(1_700_000_000_000));
  const { m } = await newTickDrivenMonitor(t, clk, MIN);
  const tr = dispatch(m, clk, { silenceMs: 10 * HOUR, toolMs: 10 * HOUR, stepTimeoutMs: 10 * HOUR });
  await tick(m);
  noVerdict(m, 'the opening tick');
  const started = tr.snapshot(clk.now()).startedAt;

  // the turn ends and the dispatch starts waiting for its slot
  clk.advance(MIN);
  tr.alive();
  tr.turnEnded(true, '');
  const turnEnded = tr.snapshot(clk.now()).turnEndedAt;
  m.link.fact({ kind: 'step_heavy_wait', step: 'fix', spawnN: 1, waiting: true });
  await tick(m);
  noVerdict(m, 'the waiting dispatch');
  const waitStart = clk.now();

  // ten minutes in the queue; the supervisor ticks on its cadence (no observation gap of its own) and judges
  // nothing
  for (let i = 0; i < 10; i++) {
    clk.advance(MIN);
    await tick(m);
    noVerdict(m, 'a tick while the dispatch waits');
  }
  const wait = clk.now().getTime() - waitStart.getTime();

  // the slot: the resumed turn's model wait starts NOW, before the driver's fact is drained
  tr.waitingModel();
  const replied = clk.now();
  m.link.fact({ kind: 'step_heavy_wait', step: 'fix', spawnN: 1, waiting: false });
  await tick(m);
  noVerdict(m, 'the resumed dispatch');

  const snap = tr.snapshot(clk.now());
  assert.equal(
    snap.startedAt.getTime(),
    started.getTime() + wait,
    `the dispatch start moved by ${snap.startedAt.getTime() - started.getTime()}ms, want the whole wait ${wait}ms (T must count no waiting time)`,
  );
  assert.equal(
    snap.turnEndedAt?.getTime(),
    (turnEnded?.getTime() ?? 0) + wait,
    `the turn's end moved to ${iso(snap.turnEndedAt)} from ${iso(turnEnded)}, want +${wait}ms (rule 1b's clock restarts after the wait)`,
  );
  assert.equal(
    snap.waitingSince?.getTime(),
    replied.getTime(),
    `the resumed turn's model wait moved to ${iso(snap.waitingSince)}, want ${iso(replied)}: a stamp written after the wait began must not move`,
  );
  assert.equal(snap.waiting, true, "the resumed turn's model wait is lost");
});
