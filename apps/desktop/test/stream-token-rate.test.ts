// carries: apps/desktop/src/renderer/stream-token-rate.ts
// The streaming reply's estimated tokens and tokens per second, ported from pi-web (lib/stream-token-rate.test.mjs and
// the estimate in components/MessageView.tsx:47-96).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  TokenEstimate, estimateTokens, estimateUpdatedTokens, rateTier, streamRateKey, streamRateStart, streamTokensPerSecond,
} from '../src/renderer/stream-token-rate.ts';

const timeout = 10_000;
const reply = (timestamp: number, model = 'm') => ({ provider: 'p', model, timestamp });

test('a CJK character counts as one token, any other four characters as one', { timeout }, () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('你好'), 2);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('ab'), 0.5);
  assert.equal(estimateTokens('こんにちは'), 5);
  assert.equal(estimateTokens('안녕'), 2);
  // A character outside the BMP is one character, CJK (U+20000) or not (an emoji).
  assert.equal(estimateTokens('\u{20000}'), 1);
  assert.equal(estimateTokens('🙂'), 0.25);
  assert.equal(estimateTokens('写 code'), 1 + 5 / 4);
});

test('a text that only grew is counted from its last count', { timeout }, () => {
  const first = { text: '你好 wor', tokens: estimateTokens('你好 wor') };
  assert.equal(estimateUpdatedTokens(first, '你好 world，再见'), estimateTokens('你好 world，再见'));
  // Not a continuation (a block's final text replaced what streamed): counted whole.
  assert.equal(estimateUpdatedTokens(first, '另一段'), 3);
  assert.equal(estimateUpdatedTokens(undefined, 'abcdabcd'), 2);
});

test('a delta that completes a surrogate pair counts the pair once', { timeout }, () => {
  // U+20000 is 𠀀: the first delta ends with its high half, counted then as one non-CJK character.
  const before = { text: 'a\ud840', tokens: estimateTokens('a\ud840') };
  assert.equal(before.tokens, 0.5);
  assert.equal(estimateUpdatedTokens(before, 'a\u{20000}'), estimateTokens('a\u{20000}'));
  assert.equal(estimateUpdatedTokens(before, 'a\u{20000}'), 1.25);
});

test('a reply\'s blocks are counted together, each from its own last count', { timeout }, () => {
  const estimate = new TokenEstimate();
  assert.equal(estimate.count({}), 0);
  assert.equal(estimate.count({ 0: '你好' }), 2);
  assert.equal(estimate.count({ 0: '你好。世界', 2: 'abcd' }), 5 + 1);
  // 。 (U+3002) is CJK; a full-width ， (U+FF0C) is not. The same text again adds nothing; a block the reply no longer
  // holds counts no more.
  assert.equal(estimate.count({ 0: '你好。世界', 2: 'abcd' }), 6);
  assert.equal(estimate.count({ 2: 'abcdabcd' }), 2);
  // Each count equals counting the text from scratch.
  const grown = { 0: 'x'.repeat(37), 1: '流'.repeat(11) + '\ud840' };
  assert.equal(estimate.count(grown), estimateTokens(grown[0]) + estimateTokens(grown[1]));
  const completed = { 0: grown[0], 1: '流'.repeat(11) + '\u{20000}' };
  assert.equal(estimate.count(completed), estimateTokens(completed[0]) + estimateTokens(completed[1]));
});

test('a reply\'s rate keeps its first-token start when the chat remounts', { timeout }, () => {
  const key = streamRateKey(reply(1_000));
  const start = streamRateStart(key, 20, 10_000);
  assert.equal(streamTokensPerSecond(start, 520, 20_000), 50);
  // Back from another session 20 s later: the view is new, the reply is not.
  const remounted = streamRateStart(key, 1_520, 30_000);
  assert.deepEqual(remounted, { at: 10_000, tokens: 20 });
  assert.equal(streamTokensPerSecond(remounted, 1_520, 30_000), 75);
});

test('joining a reply with no record times only the tokens that follow', { timeout }, () => {
  const start = streamRateStart(streamRateKey(reply(2_000)), 3_000, 50_000);
  assert.equal(streamTokensPerSecond(start, 3_000, 50_400), null);
  assert.equal(streamTokensPerSecond(start, 3_100, 51_000), 100);
});

test('a rate shows only after half a second', { timeout }, () => {
  const start = streamRateStart(null, 0, 0);
  assert.equal(streamTokensPerSecond(start, 40, 500), null);
  assert.equal(streamTokensPerSecond(start, 40, 800), 50);
});

test('replies are told apart by their request time and model', { timeout }, () => {
  assert.notEqual(streamRateKey(reply(3_000)), streamRateKey(reply(3_001)));
  assert.notEqual(streamRateKey(reply(3_000, 'a')), streamRateKey(reply(3_000, 'b')));
  assert.equal(streamRateKey({ provider: 'p', model: 'm' }), null);
  assert.equal(streamRateKey(undefined), null);
  const unkeyed = streamRateStart(null, 10, 0);
  assert.notEqual(streamRateStart(null, 10, 0), unkeyed);
});

test('only the newest replies are remembered', { timeout }, () => {
  const first = streamRateKey(reply(4_000));
  streamRateStart(first, 1, 0);
  for (let i = 1; i <= 32; i++) streamRateStart(streamRateKey(reply(4_000 + i)), 1, 0);
  assert.deepEqual(streamRateStart(first, 7, 99), { at: 99, tokens: 7 });
});

test('a rate falls in one of four tiers, as pi-web colours them', { timeout }, () => {
  assert.equal(rateTier(80), 'fast');
  assert.equal(rateTier(50), 'fast');
  assert.equal(rateTier(49.9), 'good');
  assert.equal(rateTier(30), 'good');
  assert.equal(rateTier(29.9), 'fair');
  assert.equal(rateTier(15), 'fair');
  assert.equal(rateTier(14.9), 'slow');
  assert.equal(rateTier(0), 'slow');
});
