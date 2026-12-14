import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pageCursor } from '../src/index.ts';

test('a list answer keeps repeated cursor fields in order, a null last one absent', () => {
  assert.equal(pageCursor(Buffer.from('{"next_cursor":"c","NEXT_CURSOR":null}')), undefined);
  assert.equal(pageCursor(Buffer.from('{"NEXT_CURSOR":""}')), '');
});
