import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pageCursor } from '../src/index.ts';

test('a list answer\'s cursor: absent when null or missing', () => {
  assert.equal(pageCursor(Buffer.from('{"items":[],"next_cursor":"c"}')), 'c');
  assert.equal(pageCursor(Buffer.from('{"next_cursor":null}')), undefined);
  assert.equal(pageCursor(Buffer.from('{}')), undefined);
});
