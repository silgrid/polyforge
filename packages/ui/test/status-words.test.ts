// carries: packages/ui/src/workitem/dashboard/board.ts, packages/ui/src/workitem/dashboard/pages/tickets-model.ts, packages/ui/src/session/session-activity.ts, packages/contract/src/wi-status.ts, packages/contract/src/card-status.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { workItemDisplayStatuses, workItemStatuses } from '@polyforge/contract';
import { activityText, workText } from '../src/session/session-activity.ts';
import { runStateLabels } from '../src/workitem/dashboard/board.ts';
import { stateLabels } from '../src/workitem/dashboard/pages/tickets-model.ts';

test('dashboard, session and work item status tables use unified labels for shared states', () => {
  assert.deepEqual(runStateLabels, {
    running: '运行中',
    awaiting: '待答复',
    background: '后台运行',
    done: '已完成',
    failed: '失败',
    stopped: '已停止',
    broken: '已中断',
  });
  assert.deepEqual(stateLabels, {
    done: '已完成',
    doing: '进行中',
    waiting: '待答复',
    queued: '排队中',
  });
  assert.equal(activityText.running, '运行中');
  assert.equal(activityText.awaiting, '待答复');
  assert.equal(workText('running'), '运行中');
  assert.equal(workText('awaiting'), '待答复');

  const workItemLabels = new Map<string, string>(workItemStatuses.map(item => [item.value, item.label]));
  const displayLabels = new Map<string, string>(workItemDisplayStatuses.map(item => [item.value, item.label]));
  assert.equal(workItemLabels.get('running'), '运行中');
  assert.equal(workItemLabels.get('done'), '已完成');
  assert.equal(workItemLabels.get('failed'), '失败');
  assert.equal(displayLabels.get('running'), '运行中');
  assert.equal(displayLabels.get('queued'), '排队中');
  assert.equal(displayLabels.get('done'), '已完成');
  assert.equal(displayLabels.get('failed'), '失败');
});
