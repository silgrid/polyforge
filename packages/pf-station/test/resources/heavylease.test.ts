// The command-level heavy-run lease (`pf step heavy`): one Host queue shared with the step-level admission — the
// same slots and order —, re-entry for a dispatch that already holds a slot, a kept place for the same command, and
// every way a lease ends (release, the TTL, the dispatch's end).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HeavyLeaseGone, HeavyLeases, VerifyQueue, type HeavyDispatch } from '@polyforge/pf-station/resources';

const T = { timeout: 30_000 };
const review: HeavyDispatch = { wi: 'wi_r', step: 'review', spawn: 3 };
const other: HeavyDispatch = { wi: 'wi_o', step: 'review', spawn: 1 };

function setup(slots = 1) {
  let now = 1_000_000;
  const waits: string[] = [];
  const q = new VerifyQueue(slots, 1000, { load: () => 0 });
  const h = new HeavyLeases(q, { now: () => now, ttlMs: 90_000, onWait: (d, w) => waits.push(`${d.wi}:${w}`) });
  return { q, h, waits, advance: (ms: number) => (now += ms) };
}

test('a free slot grants at once; a full one queues behind a step-level run and is granted when it ends', T, async () => {
  const { q, h, waits } = setup(1);
  const stepRun = q.enter({ wi: 'wi_v', step: 'verification', priority: '' });
  assert.deepEqual(stepRun.state(), [0, '']);
  const a = h.enter(review, 'k1', '');
  assert.equal(a.granted, false);
  assert.equal(a.position, 1);
  assert.match(a.reason, /heavy-run slots full \(1\/1 running\)/);
  assert.deepEqual(waits, ['wi_r:true']);
  // a command-level wait keeps the agent's job slot: only a step-level wait frees it
  assert.equal(q.queuedFor('wi_r'), false);
  assert.equal(q.statusFace('wi_r')?.position, 1);
  const pending = h.wait(review, a.lease, 5_000);
  stepRun.release();
  const b = await pending;
  assert.equal(b.granted, true);
  assert.deepEqual(waits, ['wi_r:true', 'wi_r:false']);
  assert.equal(q.admittedFor('wi_r'), true);
  h.release(review, a.lease);
  assert.equal(q.admittedFor('wi_r'), false);
  assert.equal(h.size, 0);
});

test('re-entry: a dispatch whose step holds the admission, or whose outer lease is granted, runs at once', T, () => {
  const { q, h } = setup(1);
  const stepRun = q.enter({ wi: 'wi_r', step: 'review', priority: '' });
  const a = h.enter(review, 'k1', '');
  assert.deepEqual(a, { lease: '', granted: true, reentrant: true, position: 0, reason: '' });
  stepRun.release();
  const outer = h.enter(review, 'outer', '');
  assert.equal(outer.granted, true);
  const inner = h.enter(review, 'inner', '', outer.lease);
  assert.equal(inner.reentrant, true);
  assert.equal(h.size, 1);
  // the slot stays taken for another work item
  assert.equal(h.enter(other, 'k', '').granted, false);
});

test('the same command asked again keeps its place; another dispatch cannot touch the lease', T, () => {
  const { q, h } = setup(1);
  q.enter({ wi: 'wi_v', step: 'verification', priority: '' });
  const first = h.enter(other, 'k', '');
  const a = h.enter(review, 'go test ./...', '');
  const again = h.enter(review, 'go test ./...', '');
  assert.equal(again.lease, a.lease);
  assert.equal(again.position, 2);
  assert.equal(first.position, 1);
  assert.throws(() => h.renew(other, a.lease), HeavyLeaseGone);
  h.release(other, a.lease); // not its lease: nothing happens
  assert.equal(h.size, 2);
});

test('a lease nobody renews within the TTL is released; renewing keeps it', T, () => {
  const { q, h, advance } = setup(1);
  const a = h.enter(review, 'k', '');
  assert.equal(a.granted, true);
  advance(60_000);
  h.renew(review, a.lease);
  advance(60_000);
  h.sweep();
  assert.equal(q.admittedFor('wi_r'), true);
  advance(91_000);
  h.sweep();
  assert.equal(q.admittedFor('wi_r'), false);
  assert.throws(() => h.renew(review, a.lease), /expired after 90 s/);
});

test("the dispatch's end releases all its leases, queued or granted", T, () => {
  const { q, h, waits } = setup(1);
  const g = h.enter(review, 'a', '');
  const w = h.enter(other, 'b', '');
  assert.equal(g.granted, true);
  assert.equal(w.granted, false);
  h.releaseDispatch(other.wi, other.step, other.spawn);
  assert.deepEqual(waits, ['wi_o:true', 'wi_o:false']);
  h.releaseDispatch(review.wi, review.step, review.spawn);
  assert.equal(q.admittedFor('wi_r'), false);
  assert.equal(h.size, 0);
});
