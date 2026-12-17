// carries: packages/host/src/hostop/wire.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isHostOpSource } from '../src/hostop/wire.ts';

test('a host operation source is a channel digest; other source shapes are refused', { timeout: 10_000 }, () => {
  const sha256 = 'a'.repeat(64);
  assert.equal(isHostOpSource({ type: 'channel', sha256 }), true);
  assert.equal(isHostOpSource({ type: 'dev', sha256 }), false);
  assert.equal(isHostOpSource({ type: 'channel', sha256: 'A'.repeat(64) }), false);
  assert.equal(isHostOpSource({ type: 'channel', sha256: 'a'.repeat(63) }), false);
  assert.equal(isHostOpSource({ type: 'channel' }), false);
  assert.equal(isHostOpSource(null), false);
});
