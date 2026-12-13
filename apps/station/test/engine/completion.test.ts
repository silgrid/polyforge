import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LaneStep } from '@polyforge/contract';
import { wrapsUp } from '../../src/engine/completion.ts';

test('only a declared close-out session needs the hub before the done decision', () => {
  const review: LaneStep = { id: 'review', run: 'session', back: ['fix'] };
  const wrap: LaneStep = { id: 'wrap', run: 'session' };
  const finish: LaneStep = { id: 'finish', run: 'session' };
  assert.equal(wrapsUp('review', [review]), false);
  assert.equal(wrapsUp('finish', [finish]), false);
  assert.equal(wrapsUp('wrap', [wrap, review]), false);
  assert.equal(wrapsUp('review', [review, wrap]), false);
  assert.equal(wrapsUp('wrap', [review, wrap]), true);
  assert.equal(wrapsUp('finish', [{ ...finish, owes: ['file:artifacts/wrap.md'] }]), true);
  assert.equal(wrapsUp('finish', [{ ...finish, owes: [{ file: 'artifacts/wrap.md' }] }]), true);
  assert.equal(wrapsUp('finish', [{ ...finish, owes: [{ evidence: 'artifacts/wrap.md' }] }]), false);
});
