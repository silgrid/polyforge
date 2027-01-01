import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DashboardLiveJob, DashboardMachine } from '@polyforge/contract';
import { byModel, heartbeatText, poolsSummary, slotsText } from '../src/hub/pools-model.ts';

function job(harness: string, model: string, throttled = false): DashboardLiveJob {
  return {
    wi: 'wi_1',
    slug: 'polyforge#1',
    project: 'polyforge',
    machine: 'ci-1',
    step: 'build',
    round: 1,
    harness,
    model,
    stepStartedAt: '2026-12-31T00:00:00Z',
    throttled,
    state: 'running',
  };
}

test('byModel groups live jobs by formatted model, counts throttled jobs, and sorts by count then name', () => {
  const rows = byModel([
    job('claude', 'claude-opus-5-5', true),
    job('pi', 'glm-5.3'),
    job('pi', 'glm-5.3', true),
    job('pi', 'glm-5.3'),
    job('claude', 'claude-opus-5-5'),
    job('pi', ''),
    job('', ''),
  ]);
  assert.deepEqual(rows, [
    { model: 'Pi · glm-5.3', running: 3, throttled: 1 },
    { model: 'Claude Code · claude-opus-5-5', running: 2, throttled: 1 },
    { model: 'Pi · 默认模型', running: 1, throttled: 0 },
    { model: '未上报', running: 1, throttled: 0 },
  ]);
});

test('slotsText, heartbeatText and poolsSummary format active, draining and stale machines', () => {
  const active: DashboardMachine = {
    id: 'ci-1',
    stale: false,
    items: ['web#1'],
    heartbeatAgeSeconds: 25,
    live: { slots: { busy: 28, max: 28, pending: 2, tasksBusy: 0, tasksMax: 2 }, drain: '' },
  };
  const draining: DashboardMachine = {
    id: 'gcp-a',
    stale: false,
    items: [],
    heartbeatAgeSeconds: 120,
    live: { slots: { busy: 10, max: 40, pending: 0, tasksBusy: 0, tasksMax: 2 }, drain: 'upgrade' },
  };
  const stale: DashboardMachine = {
    id: 'mac-test',
    stale: true,
    items: [],
    heartbeatAgeSeconds: 18 * 60,
  };
  assert.equal(slotsText(active), '28/28 · 等待 2');
  assert.equal(slotsText(draining), '10/40');
  assert.equal(slotsText(stale), '—');
  assert.equal(heartbeatText(active), '25 秒前');
  assert.equal(heartbeatText(stale), '离线 18 分钟');
  assert.equal(heartbeatText({ id: 'x', stale: true, items: [] }), '离线');
  assert.equal(
    poolsSummary([active, draining, stale], 300),
    '3 台机器 · 离线 1 · 心跳超过 5 分钟 算离线 · 槽位 38/68 · 已暂停接活 1',
  );
  assert.equal(poolsSummary([stale], 300), '1 台机器 · 离线 1 · 心跳超过 5 分钟 算离线');
});
