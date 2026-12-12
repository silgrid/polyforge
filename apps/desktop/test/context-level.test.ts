// carries: apps/desktop/src/renderer/context-level.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contextLevel } from '../src/renderer/context-level.ts';

// The context use's colour by share of the window: under 70% green, 70%–90% (both ends) yellow, over 90% red, unknown
// neutral.
test('the context use is green under 70%, yellow from 70% to 90%, red over 90%, neutral when unknown', () => {
  assert.equal(contextLevel(0), 'low');
  assert.equal(contextLevel(0.6999), 'low');
  assert.equal(contextLevel(0.7), 'mid');
  assert.equal(contextLevel(0.9), 'mid');
  assert.equal(contextLevel(0.9001), 'high');
  assert.equal(contextLevel(1.4), 'high');
  assert.equal(contextLevel(undefined), undefined);
  assert.equal(contextLevel(Number.NaN), undefined);
});
