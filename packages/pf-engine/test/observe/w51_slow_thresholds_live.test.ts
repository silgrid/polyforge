// w51_slow_thresholds_live.test.ts — Go: internal/polyforge/observe/w51_slow_thresholds_live_test.go (polyforge#286
// dev.29 D3d; polyforge#51): the slow-model latency bounds are live — a dispatch in flight is judged by the bounds
// the liveLimits closure reads at the tick, not the ones its step_started announced, so a reload of
// slow_model_median_latency reaches it without a restart. The waiting share alone decides nothing (polyforge#25): a
// dispatch that spent the whole clock waiting still expires as a long task once its completed calls were
// individually fast.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CauseStepTimeoutLongTask, type Defaults } from '../../src/supervise/index.ts';
import { FakeHandle, HOUR, T, newTestMonitor, nextVerdict, sleep, startDispatch } from './fake.ts';

test('TestW51LiveSlowThresholdsReachTheInFlightDispatch', T, async (t) => {
  const h = new FakeHandle('att_1');
  const median = HOUR;
  const { m } = await newTestMonitor(t, h, (c) => {
    c.liveLimits = (): Defaults => ({ stepTimeoutMs: 500, slowModelMedianLatencyMs: median });
  });
  // The dispatch announced slow bounds of 10ms; the operator RAISES the live median to an hour before the expiry,
  // so the tick must judge with the live bound and the expiry stays a long task.
  const tr = startDispatch(m, 1, 'fix', {
    silenceMs: HOUR,
    toolMs: HOUR,
    stepTimeoutMs: 500,
    slowModelMedianLatencyMs: 10,
    slowModelP90LatencyMs: 10,
  });
  // five completed calls of ~30ms (slow under the announced 10ms bound, fast under the raised one), closed by a
  // tool's start — never an error turn (rule 1 outranks rule 4) — and then one call in progress that carries the
  // rest of the clock.
  for (let i = 0; i < 5; i++) {
    tr.waitingModel();
    await sleep(30);
    const id = 'c' + String.fromCharCode('0'.charCodeAt(0) + i);
    tr.toolStart(id, 'bash', '');
    tr.toolEnd(id, 'bash');
  }
  tr.waitingModel();
  await sleep(400);
  const v = await nextVerdict(m, 'the live slow threshold');
  assert.ok(
    v.kind === 'step_dead' && v.cause === CauseStepTimeoutLongTask,
    `verdict ${JSON.stringify(v)}, want ${CauseStepTimeoutLongTask} — the RAISED live median bound must reach the in-flight dispatch (the waiting share alone decides nothing)`,
  );
});
