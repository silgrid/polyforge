// usage.test.ts — Go: internal/polyforge/task/usage_test.go (polyforge#286 dev.29 HX1): the task budget's fresh-token
// fold and text capture, case for case.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { StreamParser, supportsUsage } from '../../src/parse/index.ts';
import { repoRoot } from './helpers.ts';

const opts = { timeout: 10_000 };

// Go fixtureLines: the non-empty lines of one task testdata stream (bytes.TrimSpace decides emptiness; the line itself
// goes in untrimmed).
function fixtureLines(name: string): string[] {
  return readFileSync(`${repoRoot}conformance/corpus/dev28/go-testdata/task/testdata/${name}`, 'utf8').split('\n').filter(line => line.trim() !== '');
}

test('TestStreamParserPiChargesFreshTokensOnly', opts, () => {
  const p = new StreamParser('pi');
  for (const line of fixtureLines('pi-usage-stream.jsonl')) p.feed(line);
  assert.equal(p.tokens(), 174422);
});

test('TestStreamParserClaudeChargesFreshTokensOnly', opts, () => {
  const p = new StreamParser('claude');
  for (const line of fixtureLines('claude-usage-records.jsonl')) p.feed(line);
  assert.equal(p.tokens(), 223 + 7334);
  assert.notEqual(p.text(), '');
});

test('TestStreamParserClaude', opts, () => {
  const p = new StreamParser('claude');
  p.feed('{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"hello"}],"usage":{"input_tokens":10,"output_tokens":5,"cache_creation_input_tokens":2,"cache_read_input_tokens":3}}}');
  p.feed('{"type":"result","result":"final","usage":{"input_tokens":999,"output_tokens":999}}');
  p.feed('not json');
  assert.equal(p.tokens(), 17);
  assert.equal(p.text(), 'final');
});

test('TestStreamParserClaudeResultOnlyUsage', opts, () => {
  const p = new StreamParser('claude');
  p.feed('{"type":"result","result":"x","usage":{"input_tokens":4,"output_tokens":1}}');
  assert.equal(p.tokens(), 5);
});

test('TestStreamParserPi', opts, () => {
  const p = new StreamParser('pi');
  p.feed('{"type":"turn_start"}');
  p.feed('{"type":"message_update","usage":{"input":40,"output":0,"cacheRead":0,"cacheWrite":0},"assistantMessageEvent":{"type":"text_delta","delta":"a"}}');
  p.feed('{"type":"message_update","usage":{"input":90,"output":10,"cacheRead":0,"cacheWrite":0},"assistantMessageEvent":{"type":"text_delta","delta":"b"}}');
  assert.equal(p.tokens(), 100);
  p.feed('{"type":"message_end","message":{"role":"user","content":"q"}}');
  p.feed('{"type":"turn_start"}');
  p.feed('{"type":"message_update","usage":{"input":30,"output":0,"cacheRead":500,"cacheWrite":0}}');
  p.feed('{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"answer"}]}}');
  assert.equal(p.tokens(), 130);
  assert.equal(p.text(), 'answer');
});

test('TestStreamParserClaudeDedupesByMessageID', opts, () => {
  const p = new StreamParser('claude');
  p.feed('{"type":"assistant","message":{"id":"msg_1","role":"assistant","content":[{"type":"text","text":"a"}],"usage":{"input_tokens":10,"output_tokens":5}}}');
  p.feed('{"type":"assistant","message":{"id":"msg_1","role":"assistant","content":[{"type":"text","text":"b"}],"usage":{"input_tokens":10,"output_tokens":5}}}');
  p.feed('{"type":"assistant","message":{"id":"msg_2","role":"assistant","content":[{"type":"text","text":"c"}],"usage":{"input_tokens":2,"output_tokens":1}}}');
  assert.equal(p.tokens(), 18);
  assert.equal(p.text(), 'a\n\nb\n\nc');
});

test('TestSupportsUsage', opts, () => {
  assert.equal(supportsUsage('pi'), true);
  assert.equal(supportsUsage('claude'), true);
  assert.equal(supportsUsage('x'), false);
});

test('TestStreamParserPiCountsMessageEndUsage', opts, () => {
  const p = new StreamParser('pi');
  for (const line of fixtureLines('pi-message-end-stream.jsonl')) p.feed(line);
  assert.equal(p.tokens(), 12770);
});

test('usage: Go-rejected records count nothing; pi deltas stand in for missing message_end text', opts, () => {
  const p = new StreamParser('pi');
  p.feed('{"type":"message_update","usage":{"input":1.5},"assistantMessageEvent":{"type":"text_delta","delta":"x"}}');
  p.feed('{"type":"message_update","usage":{"input":7},"assistantMessageEvent":{"type":"text_delta","delta":" partial "}}');
  assert.equal(p.tokens(), 7);
  assert.equal(p.text(), 'partial');
  p.feed('{"type":"message_end","message":{"role":"assistant","stopReason":"error","usage":{"input":100}}}');
  assert.equal(p.tokens(), 7);
  p.feed('{"type":"message_end","message":{"role":"assistant","content":"","usage":{"input":3,"cacheRead":50}}}');
  assert.equal(p.tokens(), 10);
  assert.equal(p.text(), '');
  const c = new StreamParser('claude');
  c.feed('{"type":"result","result":5,"usage":{"input_tokens":4}}');
  c.feed('{"type":"assistant","message":{"id":7,"usage":{"input_tokens":4}}}');
  c.feed('  ["not an object"]');
  assert.equal(c.tokens(), 0);
  c.feed('{"type":"assistant","message":{"content":[{"type":"text","text":"a"},{"type":"text","text":"b"}],"usage":null}}');
  c.feed('{"type":"assistant","message":{"content":[{"type":"text","text":"c"},5]}}');
  assert.equal(c.text(), 'a\nb');
});
