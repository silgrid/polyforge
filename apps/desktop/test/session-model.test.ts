// carries: apps/desktop/src/renderer/model-label.ts, packages/contract/src/wire/client/wire.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claudeModelName, modelDisplay } from '../src/renderer/model-label.ts';
import { agentEvent, backgroundTask, historyNotice, message } from '../../../packages/contract/src/index.ts';

test('a reply keeps the model and provider that wrote it; a prompt has none, and odd values are dropped', () => {
  assert.deepEqual(message({ role: 'assistant', content: 'hi', model: 'glm-5.3', provider: 'zai', timestamp: 5 }),
    { role: 'assistant', text: 'hi', timestamp: 5, model: 'glm-5.3', provider: 'zai' });
  assert.deepEqual(message({ role: 'user', content: 'hi', model: 'glm-5.3' }), { role: 'user', text: 'hi' });
  assert.deepEqual(message({ role: 'assistant', content: 'hi', model: 'x'.repeat(129), provider: 7 }), { role: 'assistant', text: 'hi' });
  assert.deepEqual(message({ role: 'assistant', content: 'hi', model: 'bad\nname' }), { role: 'assistant', text: 'hi' });
});

test('Claude IDs read as family and version; a catalog name wins; the title names the connection', () => {
  assert.equal(claudeModelName('claude-sonnet-4-5-20250929'), 'Sonnet 4.5');
  assert.equal(claudeModelName('claude-opus-4-1'), 'Opus 4.1');
  assert.equal(claudeModelName('claude-haiku-4'), 'Haiku 4');
  assert.equal(claudeModelName('claude-3-5-haiku-20241022'), 'Haiku 3.5');
  assert.equal(claudeModelName('glm-5.3'), undefined);
  const models = [
    { id: 'glm-5.3', provider: 'polyforge-1', name: 'GLM 5.3', providerName: '智谱' },
    { id: 'sonnet', name: 'Sonnet（默认）', resolvedModel: 'claude-sonnet-4-5-20250929' },
  ];
  assert.deepEqual(modelDisplay(models, { id: 'glm-5.3', provider: 'polyforge-1' }), { name: 'GLM 5.3', title: '智谱 / glm-5.3' });
  assert.deepEqual(modelDisplay(models, { id: 'claude-sonnet-4-5-20250929', provider: 'claude' }),
    { name: 'Sonnet（默认）', title: 'claude / claude-sonnet-4-5-20250929' });
  assert.deepEqual(modelDisplay([], { id: 'claude-opus-4-1-20250805' }), { name: 'Opus 4.1', title: 'claude-opus-4-1-20250805' });
  assert.deepEqual(modelDisplay([], { id: 'glm-5.3', provider: 'zai' }), { name: 'glm-5.3', title: 'zai / glm-5.3' });
});

test('background work, a sub-agent\'s start and notice rows read as the workstation sends them', () => {
  const key = '00000000-0000-4000-8000-000000000001';
  assert.deepEqual(agentEvent({ type: 'background_task', taskId: 'shell-1', kind: 'monitor', label: '盯日志', status: 'running',
    startedAt: 1_000, toolKey: key, detail: 'output' }, 's'), { type: 'background', task: {
    taskId: 'shell-1', kind: 'monitor', label: '盯日志', status: 'running', startedAt: 1_000, toolKey: key, detail: 'output' } });
  assert.equal(backgroundTask({ taskId: 'a', kind: 'shell', label: 'x', status: 'running' }), undefined);
  assert.equal(backgroundTask({ taskId: 'a', kind: 'agent', label: 'x', status: 'paused' }), undefined);
  assert.deepEqual(backgroundTask({ taskId: 'a', kind: 'agent', label: 'x', status: 'completed', startedAt: -1, toolKey: 'nope' }),
    { taskId: 'a', kind: 'agent', label: 'x', status: 'completed' });
  assert.deepEqual(agentEvent({ type: 'tool_execution_start', toolCallId: 'c', toolName: 'Agent', toolKey: key, startedAt: 7 }, 's'),
    { type: 'tool', toolCallId: 'c', toolName: 'Agent', toolKey: key, phase: 'start', startedAt: 7 });
  assert.deepEqual(agentEvent({ type: 'subagent_update', toolCallId: 'c', toolName: 'Agent', toolKey: key,
    agent: { status: 'running', toolCount: 0, tools: [], startedAt: 7, background: true } }, 's'),
  { type: 'tool', toolCallId: 'c', toolName: 'Agent', toolKey: key, phase: 'agent', agent: { status: 'running', toolCount: 0, tools: [], startedAt: 7, background: true } });
  assert.deepEqual(historyNotice({ role: 'notice', source: 'background_task', content: [{ type: 'text', text: '后台任务 build 已结束' }], timestamp: 9 }, 'n1'),
    { entryId: 'n1', source: 'background_task', text: '后台任务 build 已结束', timestamp: 9 });
  assert.equal(historyNotice({ role: 'notice', source: 'other', content: 'x' }, 'n2'), undefined);
  assert.equal(historyNotice({ role: 'assistant', content: 'x' }, 'n3'), undefined);
});
