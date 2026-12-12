// carries: apps/desktop/src/renderer/session-running.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BackgroundTask } from '../../../packages/contract/src/index.ts';
import { elapsed, runningWork } from '../src/renderer/session-running.ts';

type Run = { key: string; name: string; args?: Record<string, unknown>; agent?: { status: string; startedAt?: number }; startedAt?: number };
const runs = (live: boolean, ...items: Run[]) => ({ live, current: new Map(items.map(item => [item.key, item])) });
const agent = (key: string, status: string, fields: Partial<Run> = {}): Run => ({ key, name: 'Agent', agent: { status }, ...fields });
const task = (taskId: string, fields: Partial<BackgroundTask> = {}): BackgroundTask =>
  ({ taskId, kind: 'bash', label: `npm run ${taskId}`, status: 'running', ...fields });

test('the running sub-agents the live turn reports on are listed, earliest start first', () => {
  const list = runningWork(runs(true,
    agent('late', 'running', { args: { description: '后台复核' }, startedAt: 2_000 }),
    agent('done', 'completed', { args: { description: '已完成' }, startedAt: 500 }),
    { key: 'read', name: 'read', startedAt: 100 },
    agent('unknown-start', 'running', { args: { subagent_type: 'general-purpose' } }),
    agent('early', 'running', { args: { description: '  文案核对 ' }, startedAt: 1_000 }),
  ));
  assert.deepEqual(list, [
    { key: 'early', kind: 'agent', name: '文案核对', startedAt: 1_000, target: 'early' },
    { key: 'late', kind: 'agent', name: '后台复核', startedAt: 2_000, target: 'late' },
    { key: 'unknown-start', kind: 'agent', name: 'general-purpose', target: 'unknown-start' },
  ]);
});

test('a sub-agent\'s reported start wins over the time the page saw its call', () => {
  const [item] = runningWork(runs(true, { ...agent('a', 'running', { startedAt: 9_000 }), agent: { status: 'running', startedAt: 1_000 } }));
  assert.equal(item.startedAt, 1_000);
});

test('nothing is listed for sub-agents once the turn is no longer live, but background work stays', () => {
  assert.deepEqual(runningWork(runs(false, agent('a', 'running', { startedAt: 1 }))), []);
  assert.deepEqual(runningWork(runs(false), [], [task('build', { startedAt: 5, toolKey: 'k' })]),
    [{ key: 'task:build', kind: 'bash', name: 'npm run build', startedAt: 5, target: 'k' }]);
});

test('tasks follow the sub-agents, earliest first; ended ones and a sub-agent reported twice are left out', () => {
  const list = runningWork(runs(true, agent('agent-key', 'running', { startedAt: 3_000 })), [], [
    task('watch', { kind: 'monitor', label: '盯日志', startedAt: 2_000 }),
    task('build', { startedAt: 1_000 }),
    task('old', { status: 'completed', startedAt: 10 }),
    task('pi-agent', { kind: 'agent', label: '后台子代理', toolKey: 'agent-key', startedAt: 3_000 }),
  ]);
  assert.deepEqual(list.map(item => [item.key, item.kind]), [['agent-key', 'agent'], ['task:build', 'bash'], ['task:watch', 'monitor']]);
});

test('a sub-agent picked up after a reconnect takes its name from the saved call', () => {
  assert.deepEqual(runningWork(runs(true, agent('a', 'running')), [{ key: 'a', args: { description: '窄屏复核' } }]),
    [{ key: 'a', kind: 'agent', name: '窄屏复核', target: 'a' }]);
  assert.deepEqual(runningWork(runs(true, agent('b', 'running'))), [{ key: 'b', kind: 'agent', name: 'Agent', target: 'b' }]);
});

test('the elapsed time counts whole seconds, and reads — without a start', () => {
  assert.equal(elapsed(undefined, 5_000), '—');
  assert.equal(elapsed(1_000, 4_999), '3 秒');
  assert.equal(elapsed(0, 185_000), '3 分 5 秒');
});
