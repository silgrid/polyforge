// The context fold of a one-shot task's stdout records (polyforge#286 dev.29 D3a/HX1): the Go
// contextusage_test.go cases recast onto the stream shapes the task lane reads (a pi `message_end`, a
// claude `assistant` / `system` record), with the same counts, models and stamps, plus the task's own
// cases (Go task/context_test.go) over the same fold: which lines are consumed, and the five fields
// (model/tokens/as_of/window/percent) the task card reads.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ContextReader, contextUsage, type Context } from '../../src/sessionjsonl/index.ts';

const T = { timeout: 60_000 };
const ZERO: Context = { tokens: 0, tokensKnown: false, model: '', at: '' };

/** Folds lines into a fresh reader on the fixed clock; the context after the last consumed line. */
function feedFresh(harness: string, lines: string[], now: () => Date = () => new Date(0)): Context {
  const r = new ContextReader(harness, now);
  let got = ZERO;
  for (const line of lines) {
    const fed = r.feed(line);
    if (fed !== null) got = fed;
  }
  return got;
}

const ts = (sec: string) => '2026-01-02T03:04:' + sec + '.000Z';

// ---- contextusage_test.go, on the stream shapes ---------------------------------------------

/** The pi stream's records: the messages the session fixtures carried, as message_end records (no stamp of their own). */
const messageEnd = (message: unknown) => JSON.stringify({ type: 'message_end', message });

const piUser = messageEnd({ role: 'user', content: [{ type: 'text', text: 'hello' }] });
const piReplyA = messageEnd({
  role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a' } }],
  provider: 'example-gateway', model: 'model-a',
  usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 }, stopReason: 'toolUse',
});
const piToolA = messageEnd({ role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'abcd' }] });
const piReplyB = messageEnd({
  role: 'assistant', content: [{ type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: 'ls' } }],
  provider: 'example-gateway', model: 'model-a',
  usage: { input: 1000, output: 10, cacheRead: 500, cacheWrite: 90, totalTokens: 0 }, stopReason: 'toolUse',
});
const piToolB = messageEnd({ role: 'toolResult', toolCallId: 'c2', toolName: 'bash', content: [{ type: 'text', text: 'x'.repeat(40) }] });
const piInvalidUsage = [
  messageEnd({ role: 'assistant', content: [], provider: 'example-gateway', model: 'model-a',
    usage: { input: 90000, output: 9, cacheRead: 0, cacheWrite: 0, totalTokens: 90009 }, stopReason: 'error' }),
  messageEnd({ role: 'assistant', content: [], provider: 'example-gateway', model: 'model-a',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }, stopReason: 'stop' }),
];
const piSessionRecords = [
  `{"type":"session","version":3,"id":"s1","timestamp":"${ts('00')}","cwd":"/tmp/capsule"}`,
  `{"type":"model_change","id":"e1","parentId":null,"timestamp":"${ts('01')}","provider":"example-gateway","modelId":"model-a"}`,
  `{"type":"compaction","id":"e9","timestamp":"${ts('09')}","summary":"the story so far","firstKeptEntryId":"e6","tokensBefore":1610}`,
];

test('TestContextUsagePiSession: replies lead, tool results trail at chars/4, invalid usage keeps the last reply', T, () => {
  const clock = () => new Date(Date.UTC(2026, 0, 2, 3, 4, 2));
  const at = '2026-01-02T03:04:02Z';
  assert.deepEqual(feedFresh('pi', [piUser], clock), { tokens: 2, tokensKnown: true, model: '', at });
  const lines = [piUser, piReplyA, piToolA, piReplyB, piToolB];
  assert.deepEqual(feedFresh('pi', lines, clock), { tokens: 1610, tokensKnown: true, model: 'example-gateway/model-a', at });
  // an error-ended or zero reply keeps the last valid count and adds only its estimate
  assert.deepEqual(feedFresh('pi', [...lines, ...piInvalidUsage], clock), { tokens: 1610, tokensKnown: true, model: 'example-gateway/model-a', at });
  // session metadata, model changes and compactions are not part of the stream fold
  const none = new ContextReader('pi', clock);
  for (const line of piSessionRecords) assert.equal(none.feed(line), null, line);
  assert.deepEqual(none.context(), ZERO);
  // a later reply replaces the count
  const later = messageEnd({ role: 'assistant', content: [{ type: 'text', text: 'done' }], provider: 'example-gateway',
    model: 'model-a', usage: { input: 300, output: 30, cacheRead: 70, cacheWrite: 0, totalTokens: 400 }, stopReason: 'stop' });
  assert.deepEqual(feedFresh('pi', [piUser, later], clock), { tokens: 400, tokensKnown: true, model: 'example-gateway/model-a', at });
});

const claudeLines = [
  `{"type":"user","isSidechain":false,"uuid":"u1","timestamp":"${ts('00')}","message":{"role":"user","content":"hi"}}`,
  `{"type":"assistant","isSidechain":false,"uuid":"a1","timestamp":"${ts('01')}","message":{"id":"m1","role":"assistant","model":"claude-model-x","content":[{"type":"text","text":"x"}],"usage":{"input_tokens":10,"cache_creation_input_tokens":200,"cache_read_input_tokens":3000,"output_tokens":5}}}`,
  `{"type":"assistant","isSidechain":true,"uuid":"s1","timestamp":"${ts('02')}","message":{"id":"m2","role":"assistant","model":"claude-model-side","content":[{"type":"text","text":"y"}],"usage":{"input_tokens":900000,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":1}}}`,
  `{"type":"assistant","isSidechain":false,"uuid":"a2","timestamp":"${ts('03')}","message":{"id":"m3","role":"assistant","model":"claude-model-x","content":[{"type":"text","text":"z"}],"usage":{"input_tokens":20,"cache_creation_input_tokens":100,"cache_read_input_tokens":4000,"output_tokens":50}}}`,
  `{"type":"assistant","isSidechain":false,"uuid":"a3","timestamp":"${ts('04')}","message":{"id":"m4","role":"assistant","model":"<synthetic>","content":[{"type":"text","text":"API error"}],"usage":{"input_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}}`,
];
const claudeCompact = [`{"type":"system","subtype":"compact_boundary","isSidechain":false,"uuid":"b1","timestamp":"${ts('05')}","compactMetadata":{"trigger":"auto","preTokens":4170,"postTokens":900}}`];
const claudeCompactNoReport = [`{"type":"system","subtype":"compact_boundary","isSidechain":false,"uuid":"b2","timestamp":"${ts('06')}","compactMetadata":{"trigger":"auto","preTokens":5000}}`];

test('TestContextUsageClaudeSession: the last main-chain reply, sidechains skipped, compactions replace it', T, () => {
  assert.deepEqual(feedFresh('claude', claudeLines), { tokens: 4170, tokensKnown: true, model: 'claude-model-x', at: ts('03') });
  assert.deepEqual(feedFresh('claude', [...claudeLines, ...claudeCompact]), { tokens: 900, tokensKnown: true, model: 'claude-model-x', at: ts('05') });
  const got = feedFresh('claude', [...claudeLines, ...claudeCompact, ...claudeCompactNoReport]);
  assert.ok(!got.tokensKnown && got.tokens === 0 && got.model === 'claude-model-x', JSON.stringify(got));
});

test('TestContextUsageUnknown: a stream with no reply and no compaction stays unknown', T, () => {
  const r = new ContextReader('pi');
  assert.deepEqual(r.context(), ZERO);
  const noReply = [claudeLines[0]!, `{"type":"system","subtype":"init","isSidechain":false,"uuid":"y1","timestamp":"${ts('01')}","content":"started"}`];
  assert.deepEqual(feedFresh('claude', noReply), ZERO);
});

test('TestContextUsageModelIsSanitized: only a plain model id is kept', T, () => {
  const bad = [`{"type":"assistant","isSidechain":false,"uuid":"a1","timestamp":"${ts('01')}","message":{"role":"assistant","model":"model with spaces\\n","usage":{"input_tokens":1,"output_tokens":1}}}`];
  const got = feedFresh('claude', bad);
  assert.ok(got.model === '' && got.tokens === 2, JSON.stringify(got));
  const long = [`{"type":"assistant","isSidechain":false,"uuid":"a1","timestamp":"${ts('01')}","message":{"role":"assistant","model":"${'m'.repeat(129)}","usage":{"input_tokens":1,"output_tokens":1}}}`];
  assert.equal(feedFresh('claude', long).model, '');
});

test('TestContextUsageFeedLines: junk lines are not consumed and change nothing', T, () => {
  const feed = (harness: string, lines: string[]): Context => {
    const r = new ContextReader(harness);
    assert.deepEqual(r.context(), ZERO, `${harness}: before any line`);
    let got = ZERO;
    for (const line of lines) {
      const fed = r.feed(line);
      if (fed !== null) got = fed;
    }
    assert.deepEqual(r.context(), got, `${harness}: context() is the last folded answer`);
    return got;
  };
  const piLines = [piUser, piReplyA, piToolA, piReplyB, piToolB];
  const piGot = feed('pi', piLines);
  assert.equal(piGot.tokens, 1610);
  assert.equal(piGot.model, 'example-gateway/model-a');
  const junk = ['', 'Reading session...', '{"type":"message","message":'];
  const r = new ContextReader('pi');
  for (const line of piLines) r.feed(line);
  for (const line of junk) assert.equal(r.feed(line), null, line);
  assert.equal(r.context().tokens, 1610, 'junk lines changed the pi value');
  assert.deepEqual(feed('claude', claudeLines), { tokens: 4170, tokensKnown: true, model: 'claude-model-x', at: ts('03') });
});

// ---- task/context_test.go: what the stream fold consumes, and the card's five fields -------------------------

test('the fold consumes a pi message_end with a message only; anything else on the stream is not conversation fill', T, () => {
  const now = () => new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 6));
  const r = new ContextReader('pi', now);
  const at = '2026-01-02T03:04:05.006Z';
  assert.equal(r.feed('{"type":"message_end"}'), null);
  assert.equal(r.feed('{"type":"message_end","message":null}'), null);
  assert.equal(r.feed('{"type":"turn_start"}'), null);
  assert.equal(r.feed('{"type":"message_update","usage":{"input":5,"output":5,"cacheRead":0,"cacheWrite":0},"assistantMessageEvent":{"type":"text_delta","delta":"hi"}}'), null);
  assert.equal(r.feed('not json at all'), null);
  assert.deepEqual(r.context(), ZERO);
  // a message of another type is consumed but folds nothing
  assert.deepEqual(r.feed('{"type":"message_end","message":5}'), ZERO);
  // a message is consumed with the receive time as its stamp; one without a role folds an estimate of zero
  assert.deepEqual(r.feed('{"type":"message_end","message":{"a" : 1}}'), { tokens: 0, tokensKnown: true, model: '', at });
  assert.deepEqual(r.feed('{"type":"message_end","timestamp":5,"message":{}}'), null, 'a record whose timestamp is not a string is refused');
  assert.deepEqual(r.feed('{"type":"assistant","message":{}}'), null, 'a pi assistant record is not a message_end');
  // anything but claude reads the pi fold
  assert.deepEqual(new ContextReader('task-other', now).feed('{"type":"message_end","message":{}}')?.at, at);
});

test('the fold consumes claude assistant and system records, stamped with their own time or the receive time', T, () => {
  const now = () => new Date(Date.UTC(2026, 10, 22, 11, 0, 0));
  const r = new ContextReader('claude', now);
  for (const line of ['{"type":"user","message":{}}', '{"type":"result"}', '{"type":"assistant","timestamp":5}', '[]']) {
    assert.equal(r.feed(line), null, line);
  }
  const unstamped = '{"type":"assistant","message":{"id":"m1","role":"assistant","model":"claude-model-x","content":[],"usage":{"input_tokens":10}}}';
  assert.deepEqual(r.feed(unstamped), { tokens: 10, tokensKnown: true, model: 'claude-model-x', at: '2026-11-22T11:00:00Z' });
  // a record with its own timestamp is stamped with it
  const stamped = '{"type":"system","subtype":"compact_boundary","timestamp":"2026-01-01T00:00:00Z","compactMetadata":{"postTokens":7}}';
  assert.deepEqual(r.feed(` ${stamped} `), { tokens: 7, tokensKnown: true, model: 'claude-model-x', at: '2026-01-01T00:00:00Z' });
  // an unstamped system record that is not a compaction boundary is consumed but decides nothing
  assert.deepEqual(r.feed('{"type":"system","subtype":"init"}'), { tokens: 7, tokensKnown: true, model: 'claude-model-x', at: '2026-01-01T00:00:00Z' });
});

test('TestTaskContextPiMessageEnd: 4200, then 4300, then 4310 after an errored reply', T, () => {
  const clock = () => new Date(Date.UTC(2026, 10, 22, 10, 0, 0));
  const { usageOf } = realFold('pi', clock);
  let u = usageOf('{"type":"message_end","message":{"role":"assistant","provider":"openai","model":"m1","stopReason":"toolUse","content":[],"usage":{"input":1000,"output":200,"cacheRead":3000,"cacheWrite":0}}}');
  assert.equal(u?.tokens, 4200);
  assert.equal(u?.model, 'openai/m1');
  assert.equal(u?.as_of, '2026-11-22T10:00:00Z'); // Go RFC3339Nano: no fraction when it is zero
  u = usageOf(`{"type":"message_end","message":{"role":"toolResult","toolCallId":"c1","toolName":"read","content":[{"type":"text","text":"${'a'.repeat(400)}"}]}}`);
  assert.equal(u?.tokens, 4300);
  assert.equal(u?.model, 'openai/m1');
  u = usageOf(`{"type":"message_end","message":{"role":"assistant","provider":"openai","model":"m1","stopReason":"error","content":[{"type":"text","text":"${'b'.repeat(40)}"}],"usage":{"input":9,"output":9,"cacheRead":9000,"cacheWrite":0}}}`);
  assert.equal(u?.tokens, 4310);
});

test('TestTaskContextIgnoresPartialUsage: nothing consumed, the usage stays unknown', T, () => {
  const { usageOf, context } = realFold('pi', () => new Date(Date.UTC(2026, 10, 22, 10, 0, 0)));
  for (const line of ['{"type":"turn_start"}',
    '{"type":"message_update","usage":{"input":5,"output":5,"cacheRead":0,"cacheWrite":0},"assistantMessageEvent":{"type":"text_delta","delta":"hi"}}',
    '{"type":"turn_end"}', 'not json at all']) assert.equal(usageOf(line), null, line);
  assert.equal(contextUsage(context(), null), null);
});

test('TestTaskContextClaudeRecords: 535, the repeat stays, 549; sidechain and synthetic change nothing', T, () => {
  const clock = () => new Date(Date.UTC(2026, 10, 22, 11, 0, 0));
  const { usageOf } = realFold('claude', clock);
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

/** One reader over the fixed clock: usageOf feeds one line and answers the card's five fields for the context it left. */
function realFold(harness: string, now: () => Date) {
  const r = new ContextReader(harness, now);
  const usageOf = (line: string) => {
    const fed = r.feed(line);
    return fed === null ? null : contextUsage(fed, null);
  };
  return { usageOf, context: () => r.context() };
}

test('TestTaskContextWindow: the fold maps the model window and the percent it fills', T, () => {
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
