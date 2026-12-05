// The driver <-> supervisor contract (polyforge#286 dev.29 D3c). Ports of the Go tests
// TestQueueNeverBlocksNeverDrops, TestLinkTrackerFenceAndRelease, TestDefaultsFill and
// TestLinkResetStartsANewDriverEpoch (supervise_test.go), plus the WakeUp semantics that stand in for Go's
// `chan struct{}` select.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DefaultAskAutoReplyTimeout,
  DefaultAskWarmWindow,
  DefaultModelErrorGrace,
  DefaultSlowModelMedianLatency,
  DefaultSlowModelP90Latency,
  Link,
  MinSlowModelCalls,
  Queue,
  Registry,
  WaitCallFloor,
  WakeUp,
  fillDefaults,
  silenceFor,
} from '../../src/supervise/index.ts';
import { MIN, SEC } from './helpers.ts';

test('TestQueueNeverBlocksNeverDrops', { timeout: 5_000 }, async () => {
  const q = new Queue<number>();
  for (let i = 0; i < 100000; i++) q.push(i); // nobody drains: the sender must not block
  const got = q.drain();
  assert.equal(got.length, 100000);
  got.forEach((v, i) => assert.equal(v, i));
  assert.equal(q.tryNotified(), true, 'a pending wake-up must be signalled');
  assert.equal(q.tryNotified(), false, 'one wake-up, consumed once');
  q.push(7);
  assert.equal(await q.notified(), true);
  assert.equal(q.pop(), 7);
  assert.equal(q.pop(), undefined);
});

test('Queue.pop keeps FIFO order across pushes and drains', { timeout: 5_000 }, () => {
  const q = new Queue<string>();
  q.push('a');
  q.push('b');
  assert.equal(q.pop(), 'a');
  q.push('c');
  assert.deepEqual(q.drain(), ['b', 'c']);
  assert.deepEqual(q.drain(), []);
});

test('WakeUp: a notify wakes every waiter; an aborted waiter withdraws and consumes nothing', { timeout: 5_000 }, async () => {
  const w = new WakeUp();
  const ac = new AbortController();
  const aborted = w.wait(ac.signal);
  ac.abort();
  assert.equal(await aborted, false);
  // a Promise.race loser left behind never swallows the next wake-up
  const loser = w.wait();
  const winner = w.wait();
  w.notify();
  assert.deepEqual(await Promise.all([loser, winner]), [true, true]);
  assert.equal(w.tryWait(), false, 'waking waiters leaves nothing pending');
  w.notify();
  w.notify(); // at most one pending
  assert.equal(await w.wait(), true);
  assert.equal(w.tryWait(), false);
  assert.equal(await w.wait(AbortSignal.abort()), false);
});

test('TestLinkTrackerFenceAndRelease', { timeout: 5_000 }, () => {
  const l = new Link('wi');
  const t1 = l.tracker(5);
  assert.equal(l.tracker(5), t1, 'one tracker per dispatch');
  t1.alive();
  l.release(5);
  const late = l.tracker(5);
  assert.notEqual(late, t1, 'a released dispatch must not hand its old tracker back');
  late.alive();
  assert.notEqual(l.tracker(5), late, 'late records must never resurrect a released dispatch');
  assert.notEqual(l.tracker(4), l.tracker(4), 'older ordinals are fenced off too');
  assert.equal(l.tracker(6), l.tracker(6), 'a newer dispatch gets its own live tracker');
});

test('TestDefaultsFill', { timeout: 5_000 }, () => {
  const d = fillDefaults({});
  assert.equal(d.toolMs, 30 * MIN);
  assert.equal(d.stepTimeoutMs, 90 * MIN);
  assert.equal(d.driverStallMs, 10 * MIN);
  assert.equal(d.modelErrorGraceMs, MIN);
  assert.equal(d.askWarmWindowMs, 15 * MIN);
  assert.equal(d.askAutoReplyTimeoutMs, 30 * MIN);
  assert.equal(d.askAutoReplyEnabled, null);
  assert.equal(d.silenceMs, 0);
  assert.equal(silenceFor(d, 'token'), 10 * MIN);
  assert.equal(silenceFor(d, 'message'), 30 * MIN);
  assert.equal(silenceFor({ silenceMs: MIN }, 'message'), MIN, 'an explicit X applies to every harness');
  assert.equal(fillDefaults({ toolMs: -1, askAutoReplyEnabled: false }).toolMs, 30 * MIN);
  assert.equal(fillDefaults({ askAutoReplyEnabled: false }).askAutoReplyEnabled, false);
  assert.equal(fillDefaults({ toolMs: 5 * MIN }).toolMs, 5 * MIN);
});

test('Go default constants, in milliseconds', { timeout: 5_000 }, () => {
  assert.equal(DefaultAskWarmWindow, 15 * MIN);
  assert.equal(DefaultAskAutoReplyTimeout, 30 * MIN);
  assert.equal(DefaultSlowModelMedianLatency, 60 * SEC);
  assert.equal(DefaultSlowModelP90Latency, 180 * SEC);
  assert.equal(MinSlowModelCalls, 5);
  assert.equal(DefaultModelErrorGrace, MIN);
  assert.equal(WaitCallFloor, 3 * SEC);
});

test('TestLinkResetStartsANewDriverEpoch', { timeout: 5_000 }, () => {
  const l = new Link('wi');
  l.release(9);
  l.verdict({ kind: 'step_dead', step: 's', spawnN: 9, cause: 'model_hung', evidence: '' });
  l.fact({ kind: 'exec_committed', version: 3 });
  l.reset();
  const t1 = l.tracker(1);
  t1.alive();
  assert.equal(l.tracker(1), t1, 'after a reset ordinal 1 gets a live, shared tracker again');
  assert.deepEqual(l.verdicts.drain(), [], 'stale verdicts must not leak into the new driver');
  assert.equal(l.facts.drain().length, 1, 'facts are kept for the supervisor to consume in order');
});

test('Registry: one link per work item, seeded with the registry clock', { timeout: 5_000 }, () => {
  const r = new Registry();
  const fixed = new Date(1_000_000);
  r.now = () => fixed;
  const l = r.link('wi');
  assert.equal(r.link('wi'), l);
  assert.notEqual(r.link('other'), l);
  assert.equal(l.clock(), fixed);
  assert.equal(l.tracker(1).snapshot(fixed).startedAt.getTime(), fixed.getTime(), 'the tracker reads the link clock');
});
