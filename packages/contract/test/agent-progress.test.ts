// carries: packages/contract/src/agent-index.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentStateWords, progressWords, type AgentProgress } from '@polyforge/contract';

const now = Date.parse('2030-01-01T12:00:00Z');
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const says = (progress: AgentProgress) => progressWords(progress, now);

test('the words for what the other side does about a letter', () => {
  assert.equal(says({ state: 'queued', since: ago(9) }), '对方在忙别的，还没轮到，已 9 分钟');
  assert.equal(says({ state: 'working', since: ago(12), said: '在看', tools: 3 }), '对方在做，已 12 分钟');
  assert.equal(says({ state: 'awaiting', since: ago(4) }), '在等对方主人确认，已 4 分钟');
  assert.equal(says({ state: 'lost', since: ago(88) }), '对方主机失联，已 1 小时 28 分');
});

test('a command is said once it ran for a minute', () => {
  const working = { state: 'working', since: ago(19) } as const;
  assert.equal(says({ ...working, command: ago(6) }), '对方在做，已 19 分钟 · 正在运行命令，已 6 分钟');
  assert.equal(says({ ...working, command: ago(0.9) }), '对方在做，已 19 分钟');
  assert.equal(progressWords({ ...working, command: ago(6) }, now, true), '对方在做，已 19 分钟');
});

test('the short words, where room is scarce', () => {
  const short = (state: AgentProgress['state'], minutes: number) => progressWords({ state, since: ago(minutes) }, now, true);
  assert.equal(short('queued', 9), '还没轮到，已 9 分钟');
  assert.equal(short('awaiting', 4), '等确认，已 4 分钟');
  assert.equal(short('lost', 18), '失联，已 18 分钟');
});

test('once it stopped, only what its session does now is said', () => {
  assert.equal(says({ state: 'busy', since: ago(5) }), '它的会话现在在忙，已 5 分钟');
  assert.equal(says({ state: 'idle', since: ago(0.5) }), '它的会话现在空闲，不到 1 分钟');
});

test('the words for a session in the directory', () => {
  assert.equal(agentStateWords('busy', ago(12), now), '在忙，已 12 分钟');
  assert.equal(agentStateWords('awaiting', ago(4), now), '在等主人确认，已 4 分钟');
  assert.equal(agentStateWords('lost', ago(18), now), '主机失联，已 18 分钟');
  assert.equal(agentStateWords(undefined, ago(120), now), '空闲，已 2 小时 0 分');
  assert.equal(agentStateWords('awaiting', undefined, now), '在等主人确认');
  assert.equal(agentStateWords('idle', ago(-2), now), '空闲，不到 1 分钟');
});
