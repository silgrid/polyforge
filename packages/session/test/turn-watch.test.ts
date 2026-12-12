import assert from 'node:assert/strict';
import test from 'node:test';
import { watchTurn } from '../src/service/watch.ts';

test('stall resets on work, never on chatter, and closes with the turn', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const events: string[] = [];
  const watch = watchTurn('pi', { stallWindowMs: 100 }, kind => events.push(kind));
  t.mock.timers.tick(80);
  watch.feed('{"type":"agent_start"}');
  t.mock.timers.tick(80);
  watch.feed('{"type":"response"}');
  assert.deepEqual(events, []);
  t.mock.timers.tick(21);
  assert.deepEqual(events, ['step.stalled']);
  watch.close();
  t.mock.timers.tick(10_000_000);
  assert.equal(events.length, 1);
});

test('a model waiting for quota gets one reminder after an hour', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const events: string[] = [];
  const watch = watchTurn('pi', { stallWindowMs: -1, stepTimeoutMs: 0 }, kind => events.push(kind));
  watch.feed(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'rate limit (429)' } }));
  t.mock.timers.tick(3_599_999);
  assert.deepEqual(events, []);
  t.mock.timers.tick(1);
  assert.deepEqual(events, ['step.model_wait']);
  watch.close();
});
