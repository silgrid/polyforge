// carries: packages/ui/src/kit/browser/page-stream.ts apps/station/src/event-stream.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { heartbeatMs } from '../../station/src/event-stream.ts';
import { hostHeartbeatMs, idleTimeoutMs } from '@polyforge/ui/kit/browser';

test('the host beats every 2 s and the page counts a stream silent for three beats (6 s) as dropped', () => {
  assert.equal(heartbeatMs, 2_000);
  assert.equal(hostHeartbeatMs, heartbeatMs, 'the page counts the beats the host sends');
  assert.equal(idleTimeoutMs, 6_000);
  assert.equal(idleTimeoutMs, 3 * heartbeatMs);
});
