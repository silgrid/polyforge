// The context-usage fold on the TS port (polyforge#286 dev.29 D3a): one
// node:test case per `func Test…` of internal/polyforge/sessionjsonl's
// contextusage_test.go that survives the feed-only fold, same name, same
// assertions.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newContextReader, type Context } from '../../src/sessionjsonl/index.ts';

const T = { timeout: 60_000 };
const ZERO: Context = { tokens: 0, tokensKnown: false, model: '', at: '' };

function feedFresh(harness: string, lines: string[]): Context {
  const r = newContextReader(harness);
  let got = ZERO;
  for (const line of lines) got = r.feed(line);
  return got;
}

const ts = (sec: string) => '2026-01-02T03:04:' + sec + '.000Z';

const piLines = [
  `{"type":"session","version":3,"id":"s1","timestamp":"${ts('00')}","cwd":"/tmp/capsule"}`,
  `{"type":"model_change","id":"e1","parentId":null,"timestamp":"${ts('01')}","provider":"example-gateway","modelId":"model-a"}`,
  `{"type":"message","id":"e2","parentId":"e1","timestamp":"${ts('02')}","message":{"role":"user","content":[{"type":"text","text":"hello"}],"timestamp":1}}`,
  `{"type":"message","id":"e3","parentId":"e2","timestamp":"${ts('03')}","message":{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"read","arguments":{"path":"a"}}],"provider":"example-gateway","model":"model-a","usage":{"input":100,"output":20,"cacheRead":0,"cacheWrite":0,"totalTokens":120},"stopReason":"toolUse","timestamp":2}}`,
  `{"type":"message","id":"e4","parentId":"e3","timestamp":"${ts('04')}","message":{"role":"toolResult","toolCallId":"c1","toolName":"read","content":[{"type":"text","text":"abcd"}],"timestamp":3}}`,
  `{"type":"message","id":"e5","parentId":"e4","timestamp":"${ts('05')}","message":{"role":"assistant","content":[{"type":"toolCall","id":"c2","name":"bash","arguments":{"command":"ls"}}],"provider":"example-gateway","model":"model-a","usage":{"input":1000,"output":10,"cacheRead":500,"cacheWrite":90,"totalTokens":0},"stopReason":"toolUse","timestamp":4}}`,
  `{"type":"message","id":"e6","parentId":"e5","timestamp":"${ts('06')}","message":{"role":"toolResult","toolCallId":"c2","toolName":"bash","content":[{"type":"text","text":"${'x'.repeat(40)}"}],"timestamp":5}}`,
];
const piInvalidUsage = [
  `{"type":"message","id":"e7","parentId":"e6","timestamp":"${ts('07')}","message":{"role":"assistant","content":[],"provider":"example-gateway","model":"model-a","usage":{"input":90000,"output":9,"cacheRead":0,"cacheWrite":0,"totalTokens":90009},"stopReason":"error","timestamp":6}}`,
  `{"type":"message","id":"e8","parentId":"e7","timestamp":"${ts('08')}","message":{"role":"assistant","content":[],"provider":"example-gateway","model":"model-a","usage":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"totalTokens":0},"stopReason":"stop","timestamp":7}}`,
];
const piCompaction = [
  `{"type":"compaction","id":"e9","parentId":"e8","timestamp":"${ts('09')}","summary":"the story so far","firstKeptEntryId":"e6","tokensBefore":1610}`,
  `{"type":"message","id":"e10","parentId":"e9","timestamp":"${ts('10')}","message":{"role":"user","content":[{"type":"text","text":"go on"}],"timestamp":8}}`,
];
const piAfterCompaction = [
  `{"type":"message","id":"e11","parentId":"e10","timestamp":"${ts('11')}","message":{"role":"assistant","content":[{"type":"text","text":"done"}],"provider":"example-gateway","model":"model-a","usage":{"input":300,"output":30,"cacheRead":70,"cacheWrite":0,"totalTokens":400},"stopReason":"stop","timestamp":9}}`,
];

test('TestContextUsagePiSession', T, () => {
  assert.deepEqual(feedFresh('pi', piLines.slice(0, 3)), { tokens: 2, tokensKnown: true, model: 'example-gateway/model-a', at: ts('02') });
  const want: Context = { tokens: 1610, tokensKnown: true, model: 'example-gateway/model-a', at: ts('06') };
  assert.deepEqual(feedFresh('pi', piLines), want);
  let got = feedFresh('pi', [...piLines, ...piInvalidUsage]);
  assert.ok(got.tokensKnown && got.tokens === 1610 && got.model === want.model, JSON.stringify(got));
  got = feedFresh('pi', [...piLines, ...piInvalidUsage, ...piCompaction]);
  assert.ok(!got.tokensKnown && got.tokens === 0, JSON.stringify(got));
  assert.equal(got.model, 'example-gateway/model-a');
  assert.deepEqual(feedFresh('pi', [...piLines, ...piInvalidUsage, ...piCompaction, ...piAfterCompaction]), {
    tokens: 400, tokensKnown: true, model: 'example-gateway/model-a', at: ts('11'),
  });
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

test('TestContextUsageClaudeSession', T, () => {
  assert.deepEqual(feedFresh('claude', claudeLines), { tokens: 4170, tokensKnown: true, model: 'claude-model-x', at: ts('03') });
  assert.deepEqual(feedFresh('claude', [...claudeLines, ...claudeCompact]), { tokens: 900, tokensKnown: true, model: 'claude-model-x', at: ts('05') });
  const got = feedFresh('claude', [...claudeLines, ...claudeCompact, ...claudeCompactNoReport]);
  assert.ok(!got.tokensKnown && got.tokens === 0 && got.model === 'claude-model-x', JSON.stringify(got));
});

test('TestContextUsageUnknown', T, () => {
  const r = newContextReader('pi');
  assert.deepEqual(r.context(), ZERO);
  const noReply = [claudeLines[0]!, `{"type":"system","subtype":"init","isSidechain":false,"uuid":"y1","timestamp":"${ts('01')}","content":"started"}`];
  assert.deepEqual(feedFresh('claude', noReply), ZERO);
});

test('TestContextUsageModelIsSanitized', T, () => {
  const bad = [`{"type":"assistant","isSidechain":false,"uuid":"a1","timestamp":"${ts('01')}","message":{"role":"assistant","model":"model with spaces\\n","usage":{"input_tokens":1,"output_tokens":1}}}`];
  const got = feedFresh('claude', bad);
  assert.ok(got.model === '' && got.tokens === 2, JSON.stringify(got));
  const long = [`{"type":"assistant","isSidechain":false,"uuid":"a1","timestamp":"${ts('01')}","message":{"role":"assistant","model":"${'m'.repeat(129)}","usage":{"input_tokens":1,"output_tokens":1}}}`];
  assert.equal(feedFresh('claude', long).model, '');
});

test('TestContextUsageFeedLines', T, () => {
  const feed = (harness: string, lines: string[]): Context => {
    const r = newContextReader(harness);
    assert.deepEqual(r.context(), ZERO, `${harness}: before any line`);
    let got = ZERO;
    for (const line of lines) got = r.feed(Buffer.from(line));
    assert.deepEqual(r.context(), got, `${harness}: context() is the last feed answer`);
    return got;
  };
  const piWant: Context = { tokens: 1610, tokensKnown: true, model: 'example-gateway/model-a', at: ts('06') };
  assert.deepEqual(feed('pi', piLines), piWant);
  assert.deepEqual(feed('claude', claudeLines), { tokens: 4170, tokensKnown: true, model: 'claude-model-x', at: ts('03') });
  assert.deepEqual(feed('pi', [...piLines, '', 'Reading session...', '{"type":"message","message":']), piWant, 'junk lines changed the pi value');
  const got = feed('pi', [...piLines, ...piCompaction]);
  assert.ok(!got.tokensKnown && got.model === 'example-gateway/model-a', JSON.stringify(got));
});
