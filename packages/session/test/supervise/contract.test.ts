// The supervisor's bounds and wake-up vocabulary (polyforge#286 dev.29 D3c). Ports of the Go tests
// TestDefaultsFill (supervise_test.go), plus the WakeUp semantics that stand in for Go's
// `chan struct{}` select.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DefaultModelErrorGrace,
  DefaultSlowModelMedianLatency,
  DefaultSlowModelP90Latency,
  MinSlowModelCalls,
  fillDefaults,
  silenceFor,
} from '../../src/supervise/index.ts';
import { MIN, SEC } from './helpers.ts';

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

test('Go default constants, in milliseconds', { timeout: 5_000 }, () => {
  assert.equal(DefaultSlowModelMedianLatency, 60 * SEC);
  assert.equal(DefaultSlowModelP90Latency, 180 * SEC);
  assert.equal(MinSlowModelCalls, 5);
  assert.equal(DefaultModelErrorGrace, MIN);
});
