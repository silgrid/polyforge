// carries: packages/contract/src/task-result.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  taskArchived,
  taskDeleted,
  taskFailed,
  taskHostExited,
  taskModelNotSwitched,
  taskNoModelLeft,
  taskOpenedUndelivered,
  taskOutcome,
  taskResultItem,
  taskStopped,
  taskTruncated,
  taskUndelivered,
} from '@polyforge/contract';

test('task result builders keep the exact wording', () => {
  assert.equal(taskStopped, '被停止了，没做完。');
  assert.equal(taskArchived, '会话已归档，没做完。');
  assert.equal(taskDeleted, '会话已删除，没做完。');
  assert.equal(taskHostExited, '主机中途退出，没做完。');
  assert.equal(taskTruncated, '没做完：输出到上限被截断，可以回信让它接着做。');
  assert.equal(taskFailed('API 500'), '出错停下了：API 500');
  assert.equal(taskUndelivered('session-not-found'), '任务没送进去：session-not-found');
  assert.equal(taskOpenedUndelivered('session-not-found'), '会话开了，任务没送进去：session-not-found');
  assert.equal(taskNoModelLeft('opus：500'), '几个模型都用不了：\nopus：500');
  assert.equal(taskModelNotSwitched('opus：500', '停不下来'), 'opus：500\n没有换模型：停不下来');
  assert.equal(taskResultItem(2, '完成'), '第 2 件：完成');
});

test('taskOutcome classifies stopped, failed and completed results', () => {
  assert.equal(taskOutcome(taskStopped), 'stopped');
  assert.equal(taskOutcome(`${taskStopped}\n\n停下前写到：\n\n写到一半`), 'stopped');

  const tried = 'opus：API Error 500\n\n{"type":"overloaded"}\ngpt-6.3：额度用完了';
  const failedCases = [
    taskFailed('API Error 500'),
    taskFailed('它的进程退出了，后台任务没做完。'),
    taskHostExited,
    taskTruncated,
    `${taskTruncated}\n\n停下前写到：\n\n只写了一半`,
    taskArchived,
    taskDeleted,
    taskUndelivered('session-not-found'),
    taskNoModelLeft(tried),
    taskModelNotSwitched(tried, '停不下来'),
    `${taskModelNotSwitched(tried, '停不下来')}\n\n停下前写到：\n\n看到一半`,
  ];
  for (const words of failedCases) {
    assert.equal(taskOutcome(words), 'failed', words);
    assert.equal(taskOutcome(words.replaceAll('\n', '\r\n')), 'failed', `CRLF ${words}`);
  }
});

test('taskOutcome splits multi-item results and lets failure win over stopped', () => {
  assert.equal(taskOutcome([taskResultItem(1, '看完了'), taskResultItem(2, taskStopped)].join('\n\n')), 'stopped');
  assert.equal(taskOutcome([taskResultItem(1, taskStopped), taskResultItem(2, taskFailed('500'))].join('\n\n')), 'failed');
  assert.equal(taskOutcome([taskResultItem(1, taskFailed('500')), taskResultItem(2, taskStopped)].join('\n\n')), 'failed');
  assert.equal(taskOutcome([taskResultItem(1, '看完了'), taskResultItem(2, '没问题')].join('\n\n')), 'completed');
});

test('taskOutcome treats non-leading phrases and bare model-switch lines as completed', () => {
  assert.equal(taskOutcome('看完了，没有问题。\n\n这里提到出错停下了：和没做完。'), 'completed');
  assert.equal(taskOutcome('没有换模型：停不下来'), 'completed');
  assert.equal(taskOutcome('看完了。\n没有换模型：停不下来'), 'completed');
  assert.equal(taskOutcome('对方主机中途退出，没做完。'), 'completed');
  assert.equal(taskOutcome('停下了没做完'), 'completed');
});
