// claudecontext.test.ts — the workstation's Claude context_usage fold, moved into the shared parse (polyforge#286
// dev.29 HX1; V adapters/claude.ts reportModel/reportUsage/reportContextWindow/reportTotals/receiveContextUsage). The
// cases state V's rules; vparity.test.ts checks the fold against V's adapter on its fixture CLI.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClaudeContextUsage, claudeReportedModel } from '@polyforge/harness/parse';

const opts = { timeout: 10_000 };

test('reportUsage: one request\'s parts by message id; the output count only grows; a new id starts over', opts, () => {
  const u = new ClaudeContextUsage();
  assert.equal(u.usedTokens, undefined);
  const message = { id: 'm1' };
  u.reportUsage({ input_tokens: 100, cache_creation_input_tokens: 2000, cache_read_input_tokens: 3000, output_tokens: 1 }, message);
  assert.equal(u.usedTokens, 5101);
  u.reportUsage({ output_tokens: 50 });
  assert.equal(u.usedTokens, 5150);
  u.reportUsage({ output_tokens: 10 }); // a later placeholder never shrinks the reply
  assert.equal(u.usedTokens, 5150);
  u.reportUsage({ input_tokens: 100, cache_creation_input_tokens: 2000, cache_read_input_tokens: 3000, output_tokens: 1 }, { id: 'm1' });
  assert.equal(u.usedTokens, 5150); // the same request's assistant frame: its placeholder output stays below
  u.reportUsage({ input_tokens: 7, output_tokens: 3 }, { id: 'm2' });
  assert.equal(u.usedTokens, 10);
  u.reportUsage({ input_tokens: 0, output_tokens: 0 }, { id: 'm3' }); // counts nothing: the context stays
  assert.equal(u.usedTokens, 10);
  u.reportUsage({ input_tokens: 4 }, {}); // no id: a request of its own
  u.reportUsage({ input_tokens: 6 }, { id: '' });
  assert.equal(u.usedTokens, 6);
  u.reportUsage({ input_tokens: -1, output_tokens: 1.5, cache_read_input_tokens: 2 }, { id: 'm4' });
  assert.equal(u.usedTokens, 2);
});

test('reportContextWindow: the model in use, else the only model listed; non-positive windows ignored', opts, () => {
  const u = new ClaudeContextUsage();
  u.reportContextWindow({ a: { contextWindow: 1000 }, b: { contextWindow: 2000 } }, undefined);
  assert.equal(u.contextWindow, undefined);
  u.reportContextWindow({ a: { contextWindow: 1000 }, b: { contextWindow: 2000 } }, 'b');
  assert.equal(u.contextWindow, 2000);
  u.reportContextWindow({ only: { contextWindow: 3000 } }, 'other');
  assert.equal(u.contextWindow, 3000);
  u.reportContextWindow({ only: { contextWindow: 0 } }, undefined);
  u.reportContextWindow({ only: { contextWindow: 1.5 } }, undefined);
  u.reportContextWindow([], undefined);
  assert.equal(u.contextWindow, 3000);
});

test('reportTotals: the session totals over every model; an all-zero result keeps the last; the cost when positive', opts, () => {
  const u = new ClaudeContextUsage();
  u.reportTotals({ modelUsage: { a: { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 3000, cacheCreationInputTokens: 2000 },
    b: { inputTokens: 1, outputTokens: 'x' } }, total_cost_usd: 0.5 });
  assert.deepEqual(u.totals, { input: 101, output: 50, cacheRead: 3000, cacheWrite: 2000, cost: 0.5 });
  u.reportTotals({ modelUsage: { a: { inputTokens: 0 } }, total_cost_usd: 0 });
  assert.deepEqual(u.totals, { input: 101, output: 50, cacheRead: 3000, cacheWrite: 2000, cost: 0.5 });
  u.reportTotals({ total_cost_usd: 0.25 });
  assert.deepEqual(u.totals, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.25 });
  u.reportTotals({ modelUsage: { a: { outputTokens: 9 } }, total_cost_usd: Number.NaN });
  assert.deepEqual(u.totals, { input: 0, output: 9, cacheRead: 0, cacheWrite: 0 });
});

test('reportApiUsage: the latest request\'s final usage replaces the running count', opts, () => {
  const u = new ClaudeContextUsage();
  u.reportApiUsage({});
  assert.equal(u.usedTokens, undefined);
  u.reportApiUsage({ input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 2000, cache_read_input_tokens: 3000 });
  assert.equal(u.usedTokens, 5150);
});

test('claudeReportedModel: a printable label up to 256 characters, never <synthetic>', opts, () => {
  assert.equal(claudeReportedModel('fixture-model'), 'fixture-model');
  assert.equal(claudeReportedModel('<synthetic>'), undefined);
  assert.equal(claudeReportedModel(''), undefined);
  assert.equal(claudeReportedModel('   '), undefined);
  assert.equal(claudeReportedModel('a\nb'), undefined);
  assert.equal(claudeReportedModel('x'.repeat(256)), 'x'.repeat(256));
  assert.equal(claudeReportedModel('x'.repeat(257)), undefined);
  assert.equal(claudeReportedModel(5), undefined);
});
