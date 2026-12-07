// The package's work-item status words (polyforge#346): an export writes the current words whatever AIHub it read
// (an older one says queued, blocked, wrapped), and the manifest schema takes a capsule of either, so a package an
// older export kit wrote still imports.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { currentStatus } from '../export-v02.mjs';

test('currentStatus: the old words to the current ones, the current ones unchanged', { timeout: 10_000 }, () => {
  assert.equal(currentStatus('queued', 'develop'), 'ready');
  assert.equal(currentStatus('queued', null), 'draft');
  assert.equal(currentStatus('blocked', 'develop'), 'parked');
  assert.equal(currentStatus('wrapped', 'develop'), 'done');
  for (const s of ['draft', 'needs_owner', 'ready', 'running', 'paused', 'parked', 'wrapping', 'done', 'failed', 'canceled']) {
    assert.equal(currentStatus(s, 'develop'), s);
  }
});

test('the manifest schema takes a capsule in the old words and in the current', { timeout: 10_000 }, () => {
  const schema = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'manifest.schema.json'), 'utf8'));
  const text = JSON.stringify(schema);
  const m = /"status":\{"enum":\[([^\]]*)\]\}/.exec(text);
  assert.ok(m, 'the capsule status enum');
  const words = JSON.parse('[' + m[1] + ']');
  for (const w of ['queued', 'paused', 'blocked', 'draft', 'needs_owner', 'ready', 'parked']) assert.ok(words.includes(w), w);
});
