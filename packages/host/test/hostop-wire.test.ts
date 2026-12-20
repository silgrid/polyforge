// carries: packages/host/src/hostop/wire.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isHostOpId, isHostOpSource, newHostOpId } from '../src/hostop/wire.ts';

test('a host operation source is a channel digest; other source shapes are refused', { timeout: 10_000 }, () => {
  const sha256 = 'a'.repeat(64);
  assert.equal(isHostOpSource({ type: 'channel', sha256 }), true);
  assert.equal(isHostOpSource({ type: 'dev', sha256 }), false);
  assert.equal(isHostOpSource({ type: 'channel', sha256: 'A'.repeat(64) }), false);
  assert.equal(isHostOpSource({ type: 'channel', sha256: 'a'.repeat(63) }), false);
  assert.equal(isHostOpSource({ type: 'channel' }), false);
  assert.equal(isHostOpSource(null), false);
});

test('a fresh host operation id is accepted by isHostOpId and follows the op timestamp and hex format', { timeout: 10_000 }, () => {
  assert.equal(isHostOpId(newHostOpId()), true);
  assert.match(newHostOpId(4), /^op_\d{8}T\d{6}Z_[0-9a-f]{8}$/);
});
