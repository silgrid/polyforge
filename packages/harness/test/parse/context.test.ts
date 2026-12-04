// context.test.ts — Go: internal/polyforge/task/context_test.go (polyforge#286 dev.29 HX1).
//
// The first cases pin what the tracker hands its fold with a recording fold: which stdout lines become which transcript
// entries, stamped with the receive time. The last ones run the Go cases whole with the real fold, D3a's
// sessionjsonl.ContextReader (merged): token counts, models and receive times.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contextEntry, contextFoldHarness, newContextTracker, type ContextFold } from '@polyforge/harness/parse';
import { contextUsage, newContextReader } from '@polyforge/pf-engine/sessionjsonl';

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

// ---- with the real fold (D3a's sessionjsonl.ContextReader, merged): the Go cases' token counts, models and times ----

function realTracker(harness: string, now: () => Date) {
  const tracker = newContextTracker(harness, newContextReader(contextFoldHarness(harness)), now);
  const usageOf = (line: string) => {
    const fed = tracker.feed(line);
    return fed === null ? null : contextUsage(fed.context, null);
  };
  return { tracker, usageOf };
}

test('TestTaskContextPiMessageEnd (with the fold): 4200, then 4300, then 4310 after an errored reply', opts, () => {
  const clock = new Date(Date.UTC(2026, 10, 22, 10, 0, 0));
  const { usageOf } = realTracker('pi', () => clock);
  let u = usageOf('{"type":"message_end","message":{"role":"assistant","provider":"openai","model":"m1","stopReason":"toolUse","content":[],"usage":{"input":1000,"output":200,"cacheRead":3000,"cacheWrite":0}}}');
  assert.equal(u?.tokens, 4200);
  assert.equal(u?.model, 'openai/m1');
  assert.equal(u?.as_of, '2026-11-22T10:00:00Z');
  u = usageOf(`{"type":"message_end","message":{"role":"toolResult","toolCallId":"c1","toolName":"read","content":[{"type":"text","text":"${'a'.repeat(400)}"}]}}`);
  assert.equal(u?.tokens, 4300);
  assert.equal(u?.model, 'openai/m1');
  u = usageOf(`{"type":"message_end","message":{"role":"assistant","provider":"openai","model":"m1","stopReason":"error","content":[{"type":"text","text":"${'b'.repeat(40)}"}],"usage":{"input":9,"output":9,"cacheRead":9000,"cacheWrite":0}}}`);
  assert.equal(u?.tokens, 4310);
});

test('TestTaskContextIgnoresPartialUsage (with the fold): nothing consumed, the usage stays unknown', opts, () => {
  const { tracker, usageOf } = realTracker('pi', () => new Date(Date.UTC(2026, 10, 22, 10, 0, 0)));
  for (const line of ['{"type":"turn_start"}',
    '{"type":"message_update","usage":{"input":5,"output":5,"cacheRead":0,"cacheWrite":0},"assistantMessageEvent":{"type":"text_delta","delta":"hi"}}',
    '{"type":"turn_end"}', 'not json at all']) assert.equal(usageOf(line), null, line);
  assert.equal(contextUsage(tracker.context(), null), null);
});

test('TestTaskContextClaudeRecords (with the fold): 535, the repeat stays, 549; sidechain and synthetic change nothing', opts, () => {
  const clock = new Date(Date.UTC(2026, 10, 22, 11, 0, 0));
  const { usageOf } = realTracker('claude', () => clock);
  const msg = (id: string, model: string, input: number, cacheCreate: number, cacheRead: number, output: number) => JSON.stringify({
    type: 'assistant', message: { content: [], id, model, role: 'assistant',
      usage: { cache_creation_input_tokens: cacheCreate, cache_read_input_tokens: cacheRead, input_tokens: input, output_tokens: output } } });
  let u = usageOf(msg('m1', 'claude-model-x', 10, 20, 500, 5));
  assert.equal(u?.tokens, 535);
  assert.equal(u?.model, 'claude-model-x');
  assert.equal(u?.as_of, '2026-11-22T11:00:00Z');
  assert.equal(usageOf(msg('m1', 'claude-model-x', 10, 20, 500, 5))?.tokens, 535);
  assert.equal(usageOf(msg('m2', 'claude-model-x', 12, 0, 530, 7))?.tokens, 549);
  u = usageOf(JSON.stringify({ type: 'assistant', isSidechain: true, message: { id: 's1', role: 'assistant', model: 'claude-model-side', content: [],
    usage: { input_tokens: 900000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 } } }));
  assert.equal(u?.tokens, 549);
  assert.equal(u?.model, 'claude-model-x');
  u = usageOf(JSON.stringify({ type: 'assistant', message: { id: 'm3', role: 'assistant', model: '<synthetic>', content: [],
    usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } } }));
  assert.equal(u?.tokens, 549);
  assert.equal(u?.model, 'claude-model-x');
});

test('TestTaskContextWindow (Go context.go contextUsage = the fold\'s Usage; TS callers use sessionjsonl.contextUsage)', opts, () => {
  const folded = { tokens: 4300, tokensKnown: true, model: 'openai/m1', at: '2026-11-22T10:00:00Z' } as Parameters<typeof contextUsage>[0];
  const u = contextUsage(folded, new Map([['openai/m1', 200000]]) as Parameters<typeof contextUsage>[1]);
  assert.equal(u?.tokens, 4300);
  assert.equal(u?.window, 200000);
  assert.ok(u?.percent !== undefined && u.percent !== null && u.percent > 2.149 && u.percent < 2.151);
  assert.deepEqual(Object.keys(u!).sort(), ['as_of', 'model', 'percent', 'tokens', 'window']);
  const none = contextUsage(folded, null);
  assert.equal(none?.window, undefined);
  assert.equal(none?.percent, undefined);
  assert.equal(none?.tokens, 4300);
  assert.equal(contextUsage(folded, new Map([['other/model', 100000]]) as Parameters<typeof contextUsage>[1])?.window, undefined);
  const unknown = contextUsage({ tokens: 0, tokensKnown: false, model: 'openai/m1', at: '' } as Parameters<typeof contextUsage>[0], null);
  assert.deepEqual(unknown, { model: 'openai/m1' });
});
