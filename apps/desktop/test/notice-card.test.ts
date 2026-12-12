// carries: apps/desktop/src/renderer/notice-card.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseNotice } from '../src/renderer/notice-card.ts';

// The notice rows' words (the Claude adapter's wakeNotice, the Pi extensions' bgTaskNotificationText and
// notificationText): what a card shows of each.

test('a Claude background command that completed: its id, command, state and time', () => {
  assert.deepEqual(parseNotice('Background task `bq4wuq12r` completed\ncommand: cd /work; npm test · duration 516.9s'),
    { kind: 'task', id: 'bq4wuq12r', status: 'completed', command: 'cd /work; npm test', durationMs: 516_900 });
  assert.deepEqual(parseNotice('Background task `m1` failed\nmonitor: 看构建日志 · duration 3.0s'),
    { kind: 'task', id: 'm1', status: 'failed', label: '看构建日志', durationMs: 3_000 });
});

test('a Pi background command: succeeded, failed with its exit code, stopped, a command with · in it', () => {
  assert.deepEqual(parseNotice('Background task `c8ac0b73` succeeded\ncommand: sleep 30 && echo done · exit code 0 · duration 30.0s · log: /tmp/c8ac0b73.log'),
    { kind: 'task', id: 'c8ac0b73', status: 'completed', command: 'sleep 30 && echo done', exitCode: 0, durationMs: 30_000, output: '/tmp/c8ac0b73.log' });
  assert.deepEqual(parseNotice('Background task `x1` failed\ncommand: npm run build · exit code 2 · duration 8.2s · log: /tmp/x1.log'),
    { kind: 'task', id: 'x1', status: 'failed', command: 'npm run build', exitCode: 2, durationMs: 8_200, output: '/tmp/x1.log' });
  assert.deepEqual(parseNotice('Background task `x2` was stopped\ncommand: sleep 600 · signal SIGTERM · duration 4.0s · log: /tmp/x2.log'),
    { kind: 'task', id: 'x2', status: 'stopped', command: 'sleep 600', signal: 'SIGTERM', durationMs: 4_000, output: '/tmp/x2.log' });
  assert.deepEqual(parseNotice('Background task `x3` failed: its log reached the 64 MiB cap and the task was stopped\ncommand: yes · duration 9.0s · log: /tmp/x3.log'),
    { kind: 'task', id: 'x3', status: 'failed', reason: 'its log reached the 64 MiB cap and the task was stopped', command: 'yes', durationMs: 9_000,
      output: '/tmp/x3.log' });
  const dotted = parseNotice('Background task `x4` succeeded\ncommand: echo a · b · duration 1.0s');
  assert.equal(dotted && 'command' in dotted ? dotted.command : undefined, 'echo a · b');
});

test('a background sub-agent, Claude\'s and Pi\'s with its result', () => {
  assert.deepEqual(parseNotice('Background agent `a0f1e2d3` completed: 夜间复核'),
    { kind: 'agent', id: 'a0f1e2d3', status: 'completed', label: '夜间复核' });
  assert.deepEqual(parseNotice('Background agent `6f1d2c3b` (explore) failed: 核对文档\nduration 12.5s · transcript: /tmp/t.jsonl\n\nError: model refused\n\nResult:\n半截'),
    { kind: 'agent', id: '6f1d2c3b', status: 'failed', profile: 'explore', label: '核对文档', durationMs: 12_500, output: '/tmp/t.jsonl',
      more: 'Error: model refused\n\nResult:\n半截' });
});

test('a compaction reads as itself; words no rule knows are none', () => {
  assert.deepEqual(parseNotice('上下文已压缩'), { kind: 'compaction' });
  assert.equal(parseNotice('后台任务 build 已结束（退出码 0），输出见 bg_output。'), undefined);
  assert.equal(parseNotice('Background task `x` exploded\ncommand: a'), undefined);
});
