import assert from 'node:assert/strict';
import { test } from 'node:test';
import { latestRead } from '../src/renderer/latest-read.ts';

test('latestRead applies only the newest read', () => {
  const serial = { current: 0 };
  const applied: string[] = [];
  const first = latestRead(serial), second = latestRead(serial);
  first(() => applied.push('first'));
  second(() => applied.push('second'));
  first(() => applied.push('first-late'));
  assert.deepEqual(applied, ['second']);
});
