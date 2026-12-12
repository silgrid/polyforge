// backpressure.test.ts — Go: internal/polyforge/observe/backpressure_test.go (polyforge#286 dev.29 D3d): §九 — a
// failed push is retried with an exponential delay (bounded by pushBackoffMax); reaching the bound writes ONE
// push_backpressure event and NEVER kills the agent; a newer Version is pushed at once without resetting the delay,
// and only a success ends the episode.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CommitPushResult } from '../../../pf-engine/src/gitops/index.ts';
import { EvPublished, EvPushBackpressure, EvPushFailed } from '../../src/observe/events.ts';
import type { PushFunc } from '../../src/observe/monitor.ts';
import { FakeHandle, HOUR, SEC, T, eventsOf, newTestMonitor, pushed, sleep, soon, writeExec } from './fake.ts';

/** Go: pushRecorder — a scripted PushFunc that records each attempt's moment (epoch ms). */
class PushRecorder {
  #at: number[] = [];
  #fail: boolean;
  constructor(fail: boolean) {
    this.#fail = fail;
  }
  push = (async (): Promise<CommitPushResult> => {
    this.#at.push(Date.now());
    if (this.#fail) return pushed('sha_local', false, new Error('GIT-500: upstream refused'));
    return pushed('sha_ok');
  }) as PushFunc;
  attempts(): number[] {
    return [...this.#at];
  }
  setFail(v: boolean): void {
    this.#fail = v;
  }
}

test('TestPushRetryBacksOffExponentiallyAndBackpressuresOnce', T, async (t) => {
  const rec = new PushRecorder(true);
  const { m } = await newTestMonitor(t, new FakeHandle('att_1'), (c) => {
    c.pushRetryBackoffMs = 20;
    c.pushBackoffMaxMs = 160;
    c.push = rec.push;
  });
  writeExec(m, 1, 'code');
  // delays 20, 40, 80, 160, 160 ms: six attempts take >= 460ms
  await soon(5 * SEC, 'six failed pushes', () => rec.attempts().length >= 6);
  const at = rec.attempts();
  [20, 40, 80, 160, 160].forEach((want, i) => {
    const gap = at[i + 1]! - at[i]!;
    assert.ok(gap >= want, `retry ${i + 1} came after ${gap}ms, want >= ${want}ms (exponential backoff)`);
  });
  await soon(SEC, 'one push_failed per failed attempt', async () => (await eventsOf(m, EvPushFailed)).length >= 6);
  await soon(SEC, 'the degradation event', async () => (await eventsOf(m, EvPushBackpressure)).length === 1);
  // The agent is NOT killed and the monitor still consumes facts.
  m.link.fact({ kind: 'step_started', step: 'code', spawnN: 1, harness: '', startedAt: new Date(), thresholds: {} });
  await soon(300, 'monitor alive during degradation', async () => (await m.activity()).inDispatch);

  // A success ends the episode: published, and no further degradation event.
  rec.setFail(false);
  await soon(SEC, 'successful push after degradation', async () => (await eventsOf(m, EvPublished)).length >= 1);
  await sleep(100);
  const n = (await eventsOf(m, EvPushBackpressure)).length;
  assert.equal(n, 1, 'push_backpressure events: want exactly 1 per episode');
});

test('TestNewerVersionPushesAtOnceDespiteBackoff', T, async (t) => {
  const rec = new PushRecorder(true);
  const { m } = await newTestMonitor(t, new FakeHandle('att_1'), (c) => {
    c.pushRetryBackoffMs = HOUR;
    c.pushBackoffMaxMs = HOUR;
    c.push = rec.push;
  });
  writeExec(m, 1, 'code');
  await soon(SEC, 'the first failed push', () => rec.attempts().length === 1);
  await sleep(50);
  assert.equal(rec.attempts().length, 1, 'the failed Version must wait out its delay');
  rec.setFail(false);
  writeExec(m, 2, 'code');
  await soon(SEC, 'the newer Version published at once', async () => (await eventsOf(m, EvPublished)).length === 1);
});

// Versions that keep arriving during an outage are each pushed at once, but they do not restart the ladder: the
// failures still climb to the cap and the degradation event fires once.
test('TestBackpressureFiresWhileVersionsKeepArriving', T, async (t) => {
  const rec = new PushRecorder(true);
  const { m } = await newTestMonitor(t, new FakeHandle('att_1'), (c) => {
    c.pushRetryBackoffMs = HOUR;
    c.pushBackoffMaxMs = 4 * HOUR; // reached at the third failure
    c.push = rec.push;
  });
  for (let v = 1; v <= 5; v++) {
    writeExec(m, v, 'code');
    await soon(SEC, 'the new Version pushed at once', () => rec.attempts().length === v);
  }
  await soon(SEC, 'the degradation event', async () => (await eventsOf(m, EvPushBackpressure)).length === 1);
  await sleep(50);
  const n = (await eventsOf(m, EvPushBackpressure)).length;
  assert.equal(n, 1, 'push_backpressure events: want exactly 1');
});
