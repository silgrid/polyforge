// carries: apps/client/src/shared/page-stream.ts apps/workstation/service/event-stream.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { heartbeatMs } from '../../workstation/service/event-stream.ts';
import { idleTimeoutMs } from '../src/shared/page-stream.ts';

test('the host beats every 10 s and the page counts a stream silent for three beats (30 s) as dropped', () => {
  assert.equal(heartbeatMs, 10_000);
  assert.equal(idleTimeoutMs, 30_000);
  assert.equal(idleTimeoutMs, 3 * heartbeatMs);
});
