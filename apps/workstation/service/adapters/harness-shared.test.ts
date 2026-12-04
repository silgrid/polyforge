// carries: claude.ts pi.ts ../pi-extensions.ts
// The adapters read and frame the harness stdio through the shared package (polyforge#286 dev.29 F3, R4; cut-list
// M1–M3): no copy of the record decoding, the line splitting, Claude's usage fold or the Pi extension self-check is
// left in the workstation. What each copy did is pinned by harness-parity.test.ts (the same events as before the move).

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const source = (path: string) => readFile(new URL(path, import.meta.url), 'utf8');
const opts = { timeout: 10_000 };

test('the Claude adapter decodes with decodeClaude, frames with attachClaude and folds usage with ClaudeContextUsage', opts, async () => {
  const claude = await source('./claude.ts');
  assert.match(claude, /from '@polyforge\/harness\/parse'/);
  assert.match(claude, /from '@polyforge\/harness\/frame'/);
  for (const name of ['decodeClaude', 'attachClaude', 'ClaudeContextUsage', 'claudeReportedModel']) assert.match(claude, new RegExp(`\\b${name}\\b`));
  // the copies: its own line splitter and JSON line reader, its usage fold
  assert.doesNotMatch(claude, /LineSplitter|JSON\.parse\(line\)|function reportUsage|function reportTotals|function reportContextWindow/);
  assert.doesNotMatch(claude, /child\.stdin\.write|child\.stdout\.setEncoding|child\.stdout\.on\('data'/);
});

test('the Pi adapter decodes with decodePi and frames its RPC with attachPi', opts, async () => {
  const pi = await source('./pi.ts');
  assert.match(pi, /from '@polyforge\/harness\/frame'/);
  assert.match(pi, /\battachPi\b/);
  assert.doesNotMatch(pi, /LineSplitter|JSON\.parse\(line\)|this\.child\.stdin\.write|this\.child\.stdout\.setEncoding|this\.child\.stdout\.on\('data'/);
  // the RPC bookkeeping: pending commands by id and their sequence are the frames'
  assert.doesNotMatch(pi, /private readonly pending\b|private sequence\b/);
});

test('the Pi extension self-check is the shared createPiSelfCheck over the Bundle\'s set', opts, async () => {
  const extensions = await source('../pi-extensions.ts');
  assert.match(extensions, /from '@polyforge\/harness\/picompat'/);
  assert.match(extensions, /\bcreatePiSelfCheck\b/);
  assert.doesNotMatch(extensions, /node:child_process|function selfCheck|function installation/);
});
