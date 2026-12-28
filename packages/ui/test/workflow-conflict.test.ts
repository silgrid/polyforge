// carries: packages/ui/src/workflow/model.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HttpError } from '@polyforge/ui/kit/requests';
import { pendingSave, runningConflict } from '../src/workflow/model.ts';

const conflict = (error: string) => new HttpError(error, 409, { error, code: 'lane-conflict' });

test('only the host\'s refusal over changed content is a pending save', () => {
  const changed = conflict('lane develop changed since it was read; refresh and retry');
  const running = conflict('lane develop has a running session; stop it before writing');
  assert.deepEqual([pendingSave(changed), runningConflict(changed)], [true, false]);
  assert.deepEqual([pendingSave(running), runningConflict(running)], [false, true]);
  // No answer of the host's, whatever its words.
  assert.equal(pendingSave(new Error('连接状态已变化，请重试')), false);
});
