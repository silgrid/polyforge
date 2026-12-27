// The supervisor's bounds and wake-up vocabulary, plus the WakeUp semantics that stand in for Go's
// `chan struct{}` select.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fillDefaults, silenceFor } from '../../src/supervise/index.ts';
import { MIN } from './helpers.ts';

test('TestDefaultsFill', { timeout: 5_000 }, () => {
  const d = fillDefaults({});
  assert.equal(d.toolMs, 30 * MIN);
  assert.equal(d.stepTimeoutMs, 90 * MIN);
  assert.equal(d.driverStallMs, 10 * MIN);
  assert.equal(d.modelErrorGraceMs, MIN);
  assert.equal(d.silenceMs, 0);
  assert.equal(silenceFor(d, 'token'), 10 * MIN);
  assert.equal(silenceFor(d, 'message'), 30 * MIN);
  assert.equal(silenceFor({ silenceMs: MIN }, 'message'), MIN, 'an explicit X applies to every harness');
  assert.equal(fillDefaults({ toolMs: -1 }).toolMs, 30 * MIN);
  assert.equal(fillDefaults({ toolMs: 5 * MIN }).toolMs, 5 * MIN);
});
