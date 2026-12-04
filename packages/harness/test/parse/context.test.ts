// context.test.ts — Go: internal/polyforge/task/context_test.go, the record half (polyforge#286 dev.29 HX1).
//
// The fold (Go sessionjsonl.ContextReader) is D3a's port and not on this branch: a recording fold stands in for it, and
// these cases pin what the tracker hands the fold — which stdout lines become which transcript entries, stamped with
// the receive time. The token counts of the Go cases are the fold's and are checked where E8 joins the two.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contextEntry, contextFoldHarness, newContextTracker, type ContextFold } from '@polyforge/harness/parse';

const opts = { timeout: 10_000 };

class RecordingFold implements ContextFold<number> {
  lines: string[] = [];
  feed(line: string): number { this.lines.push(line); return this.lines.length; }
  context(): number { return this.lines.length; }
}

test('TestTaskContextPiMessageEnd (record half: message_end is wrapped into a transcript message entry)', opts, () => {
  const clock = new Date(Date.UTC(2026, 10, 22, 10, 0, 0));
  const fold = new RecordingFold();
  const c = newContextTracker('pi', fold, () => clock);
  const first = '{"type":"message_end","message":{"role":"assistant","provider":"openai","model":"m1","stopReason":"toolUse","content":[],"usage":{"input":1000,"output":200,"cacheRead":3000,"cacheWrite":0}}}';
  assert.deepEqual(c.feed(first), { context: 1 });
  const tool = `{"type":"message_end","message":{"role":"toolResult","toolCallId":"c1","toolName":"read","content":[{"type":"text","text":"${'a'.repeat(400)}"}]}}`;
  assert.deepEqual(c.feed(tool), { context: 2 });
  const entry = JSON.parse(fold.lines[0]!) as Record<string, unknown>;
  assert.deepEqual(Object.keys(entry), ['type', 'timestamp', 'message']);
  assert.equal(entry.type, 'message');
  assert.equal(entry.timestamp, '2026-11-22T10:00:00Z'); // Go RFC3339Nano: no fraction when it is zero
  assert.deepEqual(entry.message, JSON.parse(first).message);
  assert.equal(c.context(), 2);
});

test('TestTaskContextIgnoresPartialUsage', opts, () => {
  const fold = new RecordingFold();
  const c = newContextTracker('pi', fold, () => new Date(0));
  for (const line of [
    '{"type":"turn_start"}',
    '{"type":"message_update","usage":{"input":5,"output":5,"cacheRead":0,"cacheWrite":0},"assistantMessageEvent":{"type":"text_delta","delta":"hi"}}',
    '{"type":"turn_end"}',
    'not json at all',
  ]) assert.equal(c.feed(line), null, line);
  assert.deepEqual(fold.lines, []);
});

test('TestTaskContextClaudeRecords (record half: assistant/system records get the receive time)', opts, () => {
  const clock = new Date(Date.UTC(2026, 10, 22, 11, 0, 0, 120));
  const fold = new RecordingFold();
  const c = newContextTracker('claude', fold, () => clock);
  const msg = '{"type":"assistant","message":{"id":"m1","role":"assistant","model":"claude-model-x","content":[],"usage":{"input_tokens":10}}}';
  assert.deepEqual(c.feed(msg), { context: 1 });
  const entry = JSON.parse(fold.lines[0]!) as Record<string, unknown>;
  assert.deepEqual(Object.keys(entry), ['message', 'timestamp', 'type']); // Go marshals the record as a map: keys sorted
  assert.equal(entry.timestamp, '2026-11-22T11:00:00.12Z');
  assert.deepEqual(entry.message, JSON.parse(msg).message);
  const stamped = '{"type":"system","subtype":"init","timestamp":"2026-01-01T00:00:00Z"}';
  assert.deepEqual(c.feed(` ${stamped} `), { context: 2 });
  assert.equal(fold.lines[1], stamped); // a record with its own timestamp goes in as it is
  for (const line of ['{"type":"user","message":{}}', '{"type":"result"}', '{"type":"assistant","timestamp":5}', '[]']) {
    assert.equal(c.feed(line), null, line);
  }
});

test('contextEntry: pi consumes message_end with a message only; the fold harness mapping', opts, () => {
  const now = () => new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 6));
  assert.equal(contextEntry('pi', '{"type":"message_end"}', now), null);
  assert.equal(contextEntry('pi', '{"type":"message_end","message":null}', now), null);
  assert.equal(contextEntry('pi', '{"type":"message_end","message":{"a" : 1}}', now),
    '{"type":"message","timestamp":"2026-01-02T03:04:05.006Z","message":{"a" : 1}}');
  assert.equal(contextEntry('pi', '{"type":"assistant","message":{}}', now), null);
  assert.equal(contextEntry('task-other', '{"type":"message_end","message":{}}', now),
    '{"type":"message","timestamp":"2026-01-02T03:04:05.006Z","message":{}}');
  assert.equal(contextFoldHarness('claude'), 'claude');
  assert.equal(contextFoldHarness('pi'), 'pi');
  assert.equal(contextFoldHarness('other'), 'pi');
});
