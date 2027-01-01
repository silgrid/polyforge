// carries: packages/ui/src/workflow/model.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HttpError } from '@polyforge/ui/kit/requests';
import { pendingSave, runningConflict } from '../src/workflow/model.ts';

const conflict = (error: string, code = 'lane-conflict') => new HttpError(error, 409, { error, code });

test('only a lane-conflict refusal is a pending save, and lane-running is detected by code rather than text', () => {
  const changed = conflict('lane develop changed since it was read; refresh and retry');
  const running = conflict('工作流会话正在回复，无法写入', 'lane-running');
  const textOnly = conflict('工作流会话正在回复，无法写入', 'lane-conflict');
  assert.deepEqual([pendingSave(changed), runningConflict(changed)], [true, false]);
  assert.deepEqual([pendingSave(running), runningConflict(running)], [false, true]);
  assert.deepEqual([pendingSave(textOnly), runningConflict(textOnly)], [true, false]);
  assert.equal(pendingSave(new Error('连接状态已变化，请重试')), false);
});
