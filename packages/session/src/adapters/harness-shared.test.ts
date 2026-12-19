// carries: claude.ts pi.ts acp.ts ../frame/acp.ts ../parse/acp.ts ../pi-extensions.ts
// The adapters read and frame the harness stdio through the shared package:
// no copy of the record decoding, the line splitting, Claude's usage fold or the Pi extension self-check is
// left in the workstation. What each copy did is pinned by harness-parity.test.ts.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const source = (path: string) => readFile(new URL(path, import.meta.url), 'utf8');
const opts = { timeout: 10_000 };

test('the Claude adapter decodes with decodeClaude, frames with attachClaude and folds usage with ClaudeContextUsage', opts, async () => {
  const claude = await source('./claude.ts');
  assert.match(claude, /from '\.\.\/parse\/index\.ts'/);
  assert.match(claude, /from '\.\.\/frame\/index\.ts'/);
  for (const name of ['decodeClaude', 'attachClaude', 'ClaudeContextUsage', 'claudeReportedModel']) assert.match(claude, new RegExp(`\\b${name}\\b`));
  // the copies: its own line splitter and JSON line reader, its usage fold
  assert.doesNotMatch(claude, /LineSplitter|JSON\.parse\(line\)|function reportUsage|function reportTotals|function reportContextWindow/);
  assert.doesNotMatch(claude, /child\.stdin\.write|child\.stdout\.setEncoding|child\.stdout\.on\('data'/);
});

test('the Pi adapter decodes with decodePi and frames its RPC with attachPi', opts, async () => {
  const pi = await source('./pi.ts');
  assert.match(pi, /from '\.\.\/frame\/index\.ts'/);
  assert.match(pi, /\battachPi\b/);
  assert.doesNotMatch(pi, /LineSplitter|JSON\.parse\(line\)|this\.child\.stdin\.write|this\.child\.stdout\.setEncoding|this\.child\.stdout\.on\('data'/);
  // the RPC bookkeeping: pending commands by id and their sequence are the frames'
  assert.doesNotMatch(pi, /private readonly pending\b|private sequence\b/);
});

test('the ACP adapter frames through attachAcp and decodes through parse/acp', opts, async () => {
  const acp = await source('./acp.ts');
  const frame = await source('../frame/acp.ts');
  const parse = await source('../parse/acp.ts');
  assert.match(acp, /from '\.\.\/frame\/index\.ts'/);
  assert.match(acp, /from '\.\.\/parse\/index\.ts'/);
  assert.match(acp, /\battachAcp\b/);
  assert.match(acp, /\bacpPromptResult\b|\bacpTool\b/);
  assert.doesNotMatch(acp, /JSON\.parse\(line\)|child\.stdout\.on\('data'|child\.stdin\.write|function attachAcp/);
  assert.match(frame, /\battachRecords\b/);
  assert.doesNotMatch(frame, /LineSplitter|child\.stdout\.on\('data'/);
  assert.match(parse, /\bdecodeAcp\b/);
  assert.doesNotMatch(parse, /antigravity|\bagy\b/);
});
