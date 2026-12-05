// failover.ts (polyforge#286 dev.30 G9FIX, owner ruling 2026-12-05): the one candidate-walk rule a step and a task
// share — a model-class death moves on at once, a transient one after the third in a row on the same candidate,
// and the last candidate keeps backing off on a transient death instead of spending the list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TransientBackoffMax, TransientSwitchStreak, failover, transientBackoff, transientCause } from '../../src/supervise/index.ts';

const T = { timeout: 5_000 };

test('the transient switch streak is three (a constant, no config key)', T, () => {
  assert.equal(TransientSwitchStreak, 3);
});

test('a transient death retries the same candidate twice, the third in a row moves on', T, () => {
  assert.deepEqual(failover('transient', 0, true), { kind: 'same' });
  assert.deepEqual(failover('transient', 1, true), { kind: 'same' });
  assert.deepEqual(failover('transient', 2, true), { kind: 'next' });
  assert.deepEqual(failover('transient', 7, true), { kind: 'next' });
});

test('the last candidate keeps backing off on a transient death: never spent', T, () => {
  for (const streak of [0, 2, 3, 40]) assert.deepEqual(failover('transient', streak, false), { kind: 'same' }, `streak ${streak}`);
});

test('a model-class death moves on at once, and spends the list on the last candidate', T, () => {
  assert.deepEqual(failover('model', 0, true), { kind: 'next' });
  assert.deepEqual(failover('model', 5, true), { kind: 'next' });
  assert.deepEqual(failover('model', 0, false), { kind: 'spent' });
});

test('the transient ladder doubles from 1 s and caps at 3 min; the class is a rate limit or an upstream transient', T, () => {
  assert.deepEqual([0, 1, 2, 3, 7, 8, 40].map(transientBackoff), [1_000, 2_000, 4_000, 8_000, 128_000, 180_000, 180_000]);
  assert.equal(TransientBackoffMax, 180_000);
  assert.ok(transientCause('rate_limited') && transientCause('upstream_transient'));
  assert.ok(!transientCause('exit_model_class') && !transientCause('model_hung') && !transientCause(undefined));
});
