// carries: packages/ui/src/workitem/dashboard/pages/tasks-model.ts, packages/ui/src/workitem/dashboard/pages/Tasks.tsx
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentsReply, AgentTimerRow, TaskRun, TasksReply } from '@polyforge/contract';
import { timeRange } from '../src/workitem/dashboard/charts/buckets.ts';
import { buildTasksModel, isSlowingDown, taskDurationMs } from '../src/workitem/dashboard/pages/tasks-model.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = new Date(2026, 11, 31, 14, 6, 0, 0).getTime();

function makeTimer(patch: Partial<AgentTimerRow> & Pick<AgentTimerRow, 'id' | 'at'>): AgentTimerRow {
  return {
    zone: 'Asia/Shanghai',
    workspace: '/ws/shop',
    text: '跑巡检',
    ...patch,
  };
}

function makeSample() {
  const since = NOW - 5 * DAY;
  const recentDuty: TaskRun[] = Array.from({ length: 14 }, (_, i) => {
    const at = NOW - (i + 1) * DAY + 30 * MIN;
    const failed = i === 1 || i === 3;
    return {
      id: `duty-${i}`,
      kind: 'timer',
      def: 'duty',
      name: '值班汇总',
      project: 'team/运维脚本',
      at,
      end: at + (failed ? 2 : i < 3 ? 30 : 8) * MIN,
      state: failed ? 'failed' : 'done',
      ...(failed ? { why: 'rate' as const } : {}),
      session: `s-duty-${i}`,
    };
  });

  const runs: TaskRun[] = [
    {
      id: 'rel-now',
      kind: 'workflow',
      def: 'release',
      name: '发版检查',
      project: 'team/运维脚本',
      at: NOW - 24 * MIN,
      state: 'running',
      steps: [
        { name: '核对清单', at: NOW - 24 * MIN, end: NOW - 16 * MIN, state: 'done' },
        { name: '审改动', at: NOW - 15 * MIN, state: 'now' },
        { name: '试装', state: 'next' },
      ],
      session: 's-rel-now',
    },
    {
      id: 'deps-wait',
      kind: 'timer',
      def: 'deps',
      name: '依赖巡检',
      project: 'team/商城前端',
      at: NOW - 3 * HOUR,
      state: 'waiting',
      session: 's-deps-wait',
    },
    {
      id: 'night-done',
      kind: 'workflow',
      def: 'night',
      name: '夜间回归',
      project: 'team/运维脚本',
      at: NOW - 10 * HOUR,
      end: NOW - 9 * HOUR,
      state: 'done',
      returned: 2,
      steps: [
        { name: '拉代码', at: NOW - 10 * HOUR, end: NOW - 590 * MIN, state: 'done' },
        { name: '跑检查', at: NOW - 590 * MIN, end: NOW - 9 * HOUR, state: 'done' },
      ],
    },
    {
      id: 'shots-stop',
      kind: 'workflow',
      def: 'shots',
      name: '多端截图比对',
      project: 'team/移动端',
      at: NOW - 1 * DAY,
      end: NOW - 1 * DAY + 15 * MIN,
      state: 'stopped',
      returned: 1,
    },
    {
      id: 'slow-broken',
      kind: 'timer',
      def: 'slow',
      name: '慢查询巡检',
      project: 'out/活动页',
      at: NOW - 2 * DAY,
      state: 'broken',
    },
    {
      id: 'deps-fail',
      kind: 'timer',
      def: 'deps',
      name: '依赖巡检',
      project: 'team/商城前端',
      at: NOW - 2 * DAY - 2 * HOUR,
      end: NOW - 2 * DAY - 2 * HOUR + 35 * MIN,
      state: 'failed',
      why: 'timeout',
    },
    {
      id: 'adhoc-fail',
      kind: 'workflow',
      def: 'cleanup',
      name: '清理缓存',
      at: NOW - 1 * DAY - 2 * HOUR,
      end: NOW - 1 * DAY - 2 * HOUR + 4 * MIN,
      state: 'failed',
    },
    ...recentDuty.slice(0, 6),
  ];

  const reply: TasksReply = {
    since,
    runs,
    recent: {
      duty: recentDuty,
      deps: runs.filter(run => run.def === 'deps'),
      release: runs.filter(run => run.def === 'release'),
      night: runs.filter(run => run.def === 'night'),
      shots: runs.filter(run => run.def === 'shots'),
      slow: runs.filter(run => run.def === 'slow'),
      cleanup: runs.filter(run => run.def === 'cleanup'),
    },
    before: {
      'team/运维脚本': { runs: 6, done: 5 },
      'team/商城前端': { runs: 3, done: 2 },
      'out/活动页': { runs: 2, done: 1 },
      '': { runs: 1, done: 0 },
    },
  };

  const agents: AgentsReply = {
    agents: [
      { id: 'duty', builtin: false, name: '值班看护', note: '', prompt: '' },
      { id: 'deps', builtin: false, name: '依赖巡检', note: '', prompt: '' },
      { id: 'weekly', builtin: false, name: '周报整理', note: '', prompt: '' },
    ],
    drafts: [],
    handover: { auto: false, messages: 200, megabytes: 10 },
    timers: {
      duty: {
        on: true,
        timers: [makeTimer({
          id: 'duty',
          at: '08:30',
          project: 'team/运维脚本',
          next: NOW + 18 * HOUR,
          last: { at: NOW - 5 * HOUR, skipped: true, text: '上次还在跑，跳过' },
        })],
      },
      deps: {
        on: true,
        timers: [makeTimer({
          id: 'deps',
          at: '09:00',
          every: 4,
          project: 'team/商城前端',
          next: NOW + 2 * HOUR,
        })],
      },
      weekly: {
        on: true,
        timers: [makeTimer({
          id: 'weekly',
          at: '17:00',
          days: [5, 1],
          project: 'out/活动页',
          next: NOW + 3 * HOUR,
        })],
      },
    },
  };

  return { reply, agents };
}

test('taskDurationMs returns undefined for broken runs or finished runs without an end timestamp', () => {
  const base: TaskRun = { id: '1', kind: 'timer', def: 'd', name: 'd', at: NOW - 10 * MIN, state: 'broken' };
  assert.equal(taskDurationMs(base, NOW), undefined);
  assert.equal(taskDurationMs({ ...base, state: 'done' }, NOW), undefined);
  assert.equal(taskDurationMs({ ...base, state: 'running' }, NOW), 10 * MIN);
  assert.equal(taskDurationMs({ ...base, state: 'done', end: NOW - 4 * MIN }, NOW), 6 * MIN);
});

test('isSlowingDown flags when the last three completed runs are over 1.5x slower than earlier ones', () => {
  const fast = Array.from({ length: 6 }, (_, i): TaskRun => ({
    id: `f-${i}`, kind: 'timer', def: 'd', name: 'd', at: NOW - (10 - i) * DAY, end: NOW - (10 - i) * DAY + 10 * MIN, state: 'done',
  }));
  const slow = Array.from({ length: 3 }, (_, i): TaskRun => ({
    id: `s-${i}`, kind: 'timer', def: 'd', name: 'd', at: NOW - (3 - i) * DAY, end: NOW - (3 - i) * DAY + 20 * MIN, state: 'done',
  }));
  assert.equal(isSlowingDown([...fast, ...slow], NOW), true);
  assert.equal(isSlowingDown(fast, NOW), false);
});

test('buildTasksModel separates failures from reworks, sorts reasons by count, marks unkept buckets null, and merges timer metadata', () => {
  const { reply, agents } = makeSample();
  const range = timeRange('7d', NOW);
  const model = buildTasksModel({
    reply,
    agents,
    now: NOW,
    filter: { range: '7d', ...range, project: '', scope: 'mine' },
  });

  assert.equal(model.inRange.length, 13);
  assert.equal(model.goodCount, 5);
  assert.equal(model.unprojectedCount, 0);

  assert.equal(model.series.length, 5);
  assert.deepEqual(model.series.map(item => item.name), ['已完成', '失败', '还没结束', '已停止', '已中断']);
  const sumOf = (name: string) => model.series.find(item => item.name === name)!.values.reduce<number>((acc, value) => acc + (value ?? 0), 0);
  assert.equal(sumOf('已停止'), 1);
  assert.equal(sumOf('已中断'), 1);
  assert.equal(model.series[0]!.values[0], null);
  assert.notEqual(model.series[0]!.values[1], null);
  assert.notEqual(model.series[0]!.values.at(-1), null);
  for (let i = 0; i < model.buckets.length; i++) {
    if (model.series[0]!.values[i] === null) continue;
    const sum = model.series.reduce((acc, one) => acc + (one.values[i] ?? 0), 0);
    assert.equal(sum, model.bucketRuns[i]!.length);
  }

  const keptAll = buildTasksModel({
    reply: { ...reply, since: range.from - DAY },
    agents,
    now: NOW,
    filter: { range: '7d', ...range, project: '', scope: 'mine' },
  });
  const totalBars = keptAll.series.reduce(
    (sum, one) => sum + one.values.reduce<number>((acc, value) => acc + (value ?? 0), 0),
    0,
  );
  assert.equal(totalBars, keptAll.inRange.length);

  assert.equal(model.failures.total, 4);
  assert.deepEqual(
    model.failures.reasons.map(item => [item.why, item.count]),
    [['rate', 2], ['timeout', 1], ['other', 1], ['quota', 0], ['signin', 0]],
  );
  assert.equal(model.failures.worst[0]!.name, '值班汇总');
  assert.equal(model.failures.worst[0]!.count, 2);

  assert.equal(model.reworks.total, 3);
  assert.equal(model.reworks.runCount, 2);
  assert.deepEqual(
    model.reworks.rows.map(item => [item.def, item.count]),
    [['night', 2], ['shots', 1]],
  );

  assert.deepEqual(model.open.map(item => item.id), ['rel-now', 'deps-wait']);
  assert.deepEqual(model.upcoming.map(item => item.def), ['deps', 'weekly', 'duty']);

  const duty = model.defs.find(item => item.def === 'duty')!;
  assert.equal(duty.recent.length, 14);
  assert.ok(duty.recent[0]!.at < duty.recent.at(-1)!.at);
  assert.equal(duty.schedule, '每天 08:30');
  assert.equal(duty.skipText, '上次还在跑，跳过');
  assert.equal(duty.next, NOW + 18 * HOUR);

  const deps = model.defs.find(item => item.def === 'deps')!;
  assert.equal(deps.schedule, '每隔 4 小时');

  const weekly = model.defs.find(item => item.def === 'weekly')!;
  assert.equal(weekly.name, '周报整理');
  assert.equal(weekly.runs, 0);
  assert.equal(weekly.schedule, '每周一、五 17:00');
});

test('buildTasksModel excludes paused or disabled timers from upcoming and omits skipText when last run was not skipped', () => {
  const { reply, agents } = makeSample();
  agents.timers!.pausedAgent = {
    on: true,
    timers: [makeTimer({
      id: 'paused-timer',
      at: '10:00',
      paused: true,
      next: NOW + HOUR,
      last: { at: NOW - HOUR, text: '正常跑完' },
    })],
  };
  agents.timers!.offAgent = {
    on: false,
    timers: [makeTimer({
      id: 'off-timer',
      at: '11:00',
      next: NOW + HOUR,
    })],
  };
  const range = timeRange('7d', NOW);
  const model = buildTasksModel({
    reply,
    agents,
    now: NOW,
    filter: { range: '7d', ...range, project: '', scope: 'mine' },
  });

  assert.equal(model.upcoming.some(item => item.def === 'paused-timer'), false);
  assert.equal(model.upcoming.some(item => item.def === 'off-timer'), false);
  const pausedRow = model.defs.find(item => item.def === 'paused-timer')!;
  assert.equal(pausedRow.skipText, undefined);
});

test('buildTasksModel filters by whole AIHub or single project and reports unprojected runs', () => {
  const { reply, agents } = makeSample();
  const range = timeRange('7d', NOW);

  const teamAll = buildTasksModel({
    reply,
    agents,
    now: NOW,
    filter: { range: '7d', ...range, project: 'hub:team', scope: 'mine' },
  });
  assert.equal(teamAll.inRange.length, 11);
  assert.equal(teamAll.unprojectedCount, 1);
  assert.equal(teamAll.defs.some(item => item.def === 'weekly'), false);

  const oneProject = buildTasksModel({
    reply,
    agents,
    now: NOW,
    filter: { range: '7d', ...range, project: 'team/运维脚本', scope: 'mine' },
  });
  assert.equal(oneProject.inRange.length, 8);
  assert.equal(oneProject.goodCount, 5);
  assert.equal(oneProject.failures.total, 2);
  assert.equal(oneProject.reworks.total, 2);
  assert.equal(oneProject.unprojectedCount, 1);
});
