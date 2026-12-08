// carries: apps/client/src/shared/page-stream.ts apps/workstation/service/event-stream.ts apps/client/src/shared/request-links.ts apps/client/src/renderer/connection-bar-state.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { heartbeatMs } from '../../workstation/service/event-stream.ts';
import { hostHeartbeatMs, idleTimeoutMs, openTimeoutMs, wakeStaleMs } from '../src/shared/page-stream.ts';
import { probeMs, probeTimeoutMs } from '../src/shared/request-links.ts';
import { requestShowAfterMs, restoredMs, showAfterMs } from '../src/renderer/connection-bar-state.ts';

test('the host beats every 2 s and the page counts a stream silent for three beats (6 s) as dropped', () => {
  assert.equal(heartbeatMs, 2_000);
  assert.equal(hostHeartbeatMs, heartbeatMs, 'the page counts the beats the host sends');
  assert.equal(idleTimeoutMs, 6_000);
  assert.equal(idleTimeoutMs, 3 * heartbeatMs);
});

test('coming back, a stream quiet for 3 s (one beat and a round trip) is replaced; a stream gets 10 s to open', () => {
  assert.equal(wakeStaleMs, 3_000);
  assert.ok(wakeStaleMs > heartbeatMs && wakeStaleMs < idleTimeoutMs);
  assert.equal(openTimeoutMs, 10_000);
});

test('while short requests are down the host is probed after 1, 2, then every 2 s, each probe given 2 s', () => {
  assert.deepEqual(probeMs, [1_000, 2_000, 2_000]);
  assert.equal(probeTimeoutMs, 2_000);
});

test('the bar shows after 2 s (5 s while only short requests are down) and 「已重新连接」 stays 2 s', () => {
  assert.equal(showAfterMs, 2_000);
  assert.equal(requestShowAfterMs, 5_000);
  assert.equal(restoredMs, 2_000);
});
