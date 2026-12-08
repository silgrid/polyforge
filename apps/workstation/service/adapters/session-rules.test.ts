import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SESSION_RULES } from './session-rules.ts';

test('the session rules name the static page folder and its bare /files/ link beside the preview rule', { timeout: 5_000 }, () => {
  assert.match(SESSION_RULES, /\/preview\/<port>\//);
  assert.match(SESSION_RULES, /<workspace>\/www\/<folder>\//);
  assert.match(SESSION_RULES, /\/files\/<workspace folder name>\/<folder>\/ with no host name/);
});
