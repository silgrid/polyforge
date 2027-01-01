// carries: packages/ui/src/workitem/dashboard/pages/agents-data.ts, packages/ui/src/workitem/dashboard/pages/Agents.tsx
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentRun, TurnRow } from '@polyforge/contract';
import type { DashboardPageProps } from '../src/workitem/dashboard/board.ts';
import { runStatusText } from '../src/workitem/dashboard/board.ts';
import { starterLabel } from '../src/workitem/dashboard/words.ts';
import type * as AgentsModule from '../src/workitem/dashboard/pages/Agents.tsx';
import {
  agentKey,
  agentLabel,
  buildTimelineData,
  filterAgentRuns,
  summarizeAgents,
  summarizeFailures,
} from '../src/workitem/dashboard/pages/agents-data.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = new Date(2026, 11, 31, 14, 6, 0, 0).getTime();

function makeRun(id: string, patch: Partial<AgentRun> = {}): AgentRun {
  return {
    session: id,
    title: `会话 ${id}`,
    harness: 'claude',
    by: { kind: 'session', session: 'm-shop', title: '商城改版' },
    at: NOW - 60 * MIN,
    last: NOW - 30 * MIN,
    state: 'done',
    worked: 30 * MIN,
    project: 'team/商城前端',
    agent: { id: 'code', name: '写代码' },
    ...patch,
  };
}

test('agentKey and agentLabel distinguish named agents and ad-hoc runs', () => {
  const named = makeRun('s1', { agent: { id: 'review', name: '代码审查' } });
  const adhoc = makeRun('s2', { agent: undefined, harness: 'codex' });
  assert.equal(agentKey(named), 'review');
  assert.equal(agentLabel(named), '代码审查');
  assert.equal(agentKey(adhoc), 'adhoc:codex');
  assert.equal(agentLabel(adhoc), '临时开的 Codex');
});

test('summarizeAgents counts runs, computes median duration only from recorded ended runs, and tracks unprojected count', () => {
  const runs: AgentRun[] = [
    makeRun('r1', { worked: 10 * MIN, harness: 'claude' }),
    makeRun('r2', { worked: 30 * MIN, harness: 'codex' }),
    makeRun('r3', { state: 'running', worked: 50 * MIN, harness: 'claude' }),
    makeRun('r4', { agent: { id: 'review', name: '代码审查' }, harness: 'codex', state: undefined, worked: undefined }),
    makeRun('r5', { agent: { id: 'dig', name: '排查问题' }, harness: 'pi', state: 'running', worked: 8 * MIN, project: undefined }),
    makeRun('r6', { agent: undefined, harness: 'codex', worked: 20 * MIN, project: 'team/订单服务' }),
  ];

  const allSummary = summarizeAgents(runs, '');
  assert.equal(allSummary.runs.length, 6);
  assert.equal(allSummary.noProjectCount, 0);
  assert.equal(allSummary.groups[0]!.id, 'code');
  assert.equal(allSummary.groups[0]!.runs.length, 3);
  assert.equal(allSummary.groups[0]!.live, 1);
  assert.equal(allSummary.groups[0]!.medianWorked, 20 * MIN);
  assert.deepEqual(
    allSummary.groups[0]!.harnesses.map(item => [item.harness, item.runs.length]),
    [['claude', 2], ['codex', 1]],
  );

  const reviewGroup = allSummary.groups.find(group => group.id === 'review')!;
  assert.equal(reviewGroup.medianWorked, undefined);
  assert.equal(reviewGroup.onlyLive, false);

  const digGroup = allSummary.groups.find(group => group.id === 'dig')!;
  assert.equal(digGroup.medianWorked, undefined);
  assert.equal(digGroup.onlyLive, true);

  const shopSummary = summarizeAgents(runs, 'team/商城前端');
  assert.equal(shopSummary.runs.length, 4);
  assert.equal(shopSummary.noProjectCount, 1);
});

test('summarizeFailures counts only failed runs, ranks reasons, and ignores stopped, broken, and unkept runs', () => {
  const runs: AgentRun[] = [
    makeRun('f1', { state: 'failed', why: 'rate' }),
    makeRun('f2', { state: 'failed', why: 'rate' }),
    makeRun('f3', { state: 'failed', why: 'timeout', agent: { id: 'deps', name: '依赖巡检' } }),
    makeRun('f4', { state: 'failed', why: undefined, agent: { id: 'deps', name: '依赖巡检' } }),
    makeRun('s1', { state: 'stopped' }),
    makeRun('s2', { state: 'broken', worked: undefined }),
    makeRun('s3', { state: undefined, worked: undefined }),
    makeRun('s4', { state: 'done' }),
  ];

  const summary = summarizeFailures(runs);
  assert.equal(summary.total, 4);
  assert.equal(summary.topWhy, 'rate');
  assert.deepEqual(
    summary.reasons.map(row => [row.why, row.count]),
    [['rate', 2], ['timeout', 1], ['other', 1], ['quota', 0], ['signin', 0]],
  );
  assert.equal(summary.worst.length, 2);
  assert.equal(summary.worst[0]!.count, 2);
});

test('buildTimelineData filters by project, deduplicates session counts, reads awaiting time from waitingSessions, and handles today broken turns', () => {
  const runs: AgentRun[] = [
    makeRun('live-await', {
      at: NOW - 90 * MIN,
      last: NOW - 10 * MIN,
      state: 'awaiting',
      project: 'team/商城前端',
    }),
    makeRun('overnight', {
      at: NOW - 20 * HOUR,
      last: NOW,
      state: 'running',
      project: 'team/商城前端',
    }),
    makeRun('bg-other', {
      at: NOW - 25 * MIN,
      last: NOW - 5 * MIN,
      state: 'background',
      project: 'team/运维脚本',
      agent: { id: 'dig', name: '排查问题' },
    }),
    makeRun('today-broken', {
      at: NOW - 35 * MIN,
      last: NOW - 35 * MIN,
      state: 'broken',
      worked: undefined,
      project: 'team/商城前端',
      agent: { id: 'review', name: '代码审查' },
    }),
    makeRun('review-2', {
      at: NOW - 55 * MIN,
      last: NOW - 45 * MIN,
      state: 'done',
      project: 'team/商城前端',
      agent: { id: 'review', name: '代码审查' },
    }),
    makeRun('review-3', {
      at: NOW - 75 * MIN,
      last: NOW - 65 * MIN,
      state: 'done',
      project: 'team/商城前端',
      agent: { id: 'review', name: '代码审查' },
    }),
    makeRun('old-broken', {
      at: NOW - 2 * DAY,
      last: NOW - 2 * DAY,
      state: 'broken',
      worked: undefined,
      project: 'team/商城前端',
      agent: { id: 'plan', name: '审方案' },
    }),
  ];
  const turns: TurnRow[] = [
    { session: 'live-await', at: NOW - 90 * MIN, end: NOW - 50 * MIN, state: 'done' },
    { session: 'live-await', at: NOW - 30 * MIN, state: 'awaiting' },
    { session: 'overnight', at: NOW - 80 * MIN, end: NOW - 60 * MIN, state: 'done' },
    { session: 'overnight', at: NOW - 40 * MIN, state: 'running' },
    { session: 'bg-other', at: NOW - 25 * MIN, state: 'background' },
    { session: 'today-broken', at: NOW - 35 * MIN, state: 'broken' },
    { session: 'review-2', at: NOW - 55 * MIN, end: NOW - 45 * MIN, state: 'done' },
    { session: 'review-3', at: NOW - 75 * MIN, end: NOW - 65 * MIN, state: 'done' },
    { session: 'old-broken', at: NOW - 2 * DAY, state: 'broken' },
  ];
  const waitingSessions = [
    { id: 'live-await', title: '会话 live-await', harness: 'claude' as const, at: NOW - 10 * MIN, project: 'team/商城前端' },
  ];

  const data = buildTimelineData({ runs, turns }, runs, 'team/商城前端', NOW, waitingSessions);
  assert.equal(data.todayStarted, 4);
  assert.equal(data.hasStopped, false);
  assert.equal(data.hasBroken, true);
  assert.equal(data.groups.length, 2);
  assert.equal(data.groups.some(group => group.id === 'plan'), false);
  assert.deepEqual(data.groups.map(group => [group.id, group.count]), [['review', 3], ['code', 2]]);
  const codeGroup = data.groups.find(group => group.id === 'code')!;
  assert.equal(codeGroup.items.length, 4);
  const awaitingItem = codeGroup.items.find(item => item.state === 'awaiting')!;
  assert.equal(awaitingItem.workedEnd, NOW - 10 * MIN);
  assert.equal(awaitingItem.end, undefined);
  assert.equal(data.sessionByItemId.get(awaitingItem.id)?.session, 'live-await');

  const brokenItem = data.groups[0]!.items.find(item => item.state === 'broken')!;
  assert.equal(brokenItem.end, brokenItem.start);

  const withoutWait = buildTimelineData({ runs, turns }, runs, 'team/商城前端', NOW, []);
  const noHoldItem = withoutWait.groups.find(group => group.id === 'code')!.items.find(item => item.state === 'awaiting')!;
  assert.equal(noHoldItem.workedEnd, undefined);
  assert.equal(noHoldItem.end, undefined);

  const allData = buildTimelineData({ runs, turns }, runs, '', NOW, waitingSessions);
  const bgItem = allData.groups.find(group => group.id === 'dig')!.items[0]!;
  assert.equal(bgItem.state, 'running');

  const bothRuns: AgentRun[] = [
    ...runs,
    makeRun('today-stopped', {
      at: NOW - 20 * MIN,
      last: NOW - 15 * MIN,
      state: 'stopped',
      project: 'team/商城前端',
      agent: { id: 'review', name: '代码审查' },
    }),
  ];
  const bothTurns: TurnRow[] = [
    ...turns,
    { session: 'today-stopped', at: NOW - 20 * MIN, end: NOW - 15 * MIN, state: 'stopped' },
  ];
  const both = buildTimelineData({ runs: bothRuns, turns: bothTurns }, bothRuns, 'team/商城前端', NOW, waitingSessions);
  assert.equal(both.hasStopped, true);
  assert.equal(both.hasBroken, true);
});

test('filterAgentRuns handles normal mode merging live runs and single-agent mode ordering newest first', () => {
  const inRange = [
    makeRun('old-done', { at: NOW - 3 * HOUR, state: 'done' }),
    makeRun('timer-fail', { at: NOW - 2 * HOUR, state: 'failed', why: 'timeout', by: { kind: 'timer', timer: 'deps' } }),
  ];
  const overnightLive = makeRun('overnight', { at: NOW - 20 * HOUR, state: 'running' });

  const normal = filterAgentRuns({
    runs: inRange,
    liveTurnsRuns: [overnightLive],
    project: '',
    agentOnly: false,
    pickedAgent: '',
    runState: '',
    why: '',
  });
  assert.deepEqual(normal.shown.map(run => run.session), ['overnight', 'timer-fail', 'old-done']);
  assert.equal(normal.counts.all, 3);
  assert.equal(normal.counts.live, 1);
  assert.equal(normal.counts.timer, 1);
  assert.equal(normal.counts.bad, 1);

  const byWhy = filterAgentRuns({
    runs: inRange,
    liveTurnsRuns: [overnightLive],
    project: '',
    agentOnly: false,
    pickedAgent: '',
    runState: 'bad',
    why: 'timeout',
  });
  assert.deepEqual(byWhy.shown.map(run => run.session), ['timer-fail']);

  const allTime = [
    makeRun('ancient', { at: NOW - 36 * DAY, state: undefined, worked: undefined }),
    makeRun('recent', { at: NOW - 10 * MIN, state: 'done' }),
    overnightLive,
  ];
  const single = filterAgentRuns({
    runs: allTime,
    liveTurnsRuns: [],
    project: '',
    agentOnly: true,
    pickedAgent: '',
    runState: '',
    why: '',
  });
  assert.deepEqual(single.shown.map(run => run.session), ['recent', 'overnight', 'ancient']);

  const singleByProject = filterAgentRuns({
    runs: allTime,
    liveTurnsRuns: [],
    project: 'team/其他项目',
    agentOnly: true,
    pickedAgent: '',
    runState: '',
    why: '',
  });
  assert.deepEqual(singleByProject.shown.map(run => run.session), []);
});

test('runStatusText and starterLabel format unkept, failed, stopped, broken, and starters accurately', () => {
  assert.equal(runStatusText(makeRun('u', { state: undefined })), '无记录');
  assert.equal(runStatusText(makeRun('f', { state: 'failed', why: 'quota' })), '失败 · 额度用完');
  assert.equal(runStatusText(makeRun('s', { state: 'stopped' })), '已停止');
  assert.equal(runStatusText(makeRun('b', { state: 'broken' })), '已中断');
  assert.equal(starterLabel({ kind: 'user' }), '你');
  assert.equal(starterLabel({ kind: 'timer', timer: 'duty' }), '定时器');
  assert.equal(starterLabel({ kind: 'session', session: 'm1', title: '商城改版' }), '商城改版');
});

test('focus="live" filters the sessions card to running, awaiting, and background runs immediately', () => {
  const bundled = buildSync({
    entryPoints: [new URL('../src/workitem/dashboard/pages/Agents.tsx', import.meta.url).pathname],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['react', 'react-dom', 'react/jsx-runtime', '@polyforge/contract'],
    conditions: ['source'],
    write: false,
    loader: { '.css': 'empty' },
  }).outputFiles[0]!.text;
  const mod = { exports: {} };
  new Function('module', 'require', bundled)(mod, createRequire(import.meta.url));
  const { Agents } = mod.exports as typeof AgentsModule;

  const runs: AgentRun[] = [
    makeRun('r-run', { title: '正在跑的会话', state: 'running' }),
    makeRun('r-wait', { title: '等回答的会话', state: 'awaiting' }),
    makeRun('r-bg', { title: '后台跑的会话', state: 'background' }),
    makeRun('r-done', { title: '已做完的会话', state: 'done' }),
    makeRun('r-fail', { title: '失败的会话', state: 'failed', why: 'rate' }),
  ];
  const emptySlice = { reading: false, refresh: () => {} };
  const props: DashboardPageProps = {
    filter: { range: '7d', from: NOW - 7 * DAY, to: NOW, before: NOW - 14 * DAY, beforeTo: NOW - 7 * DAY, project: '', scope: 'mine' },
    now: NOW,
    phone: false,
    hubs: [{ profile: 'team', name: '团队', builtin: false, projects: ['商城前端'] }],
    reads: {
      runs: { value: { runs, before: {} }, reading: false, refresh: () => {} },
      agentRuns: emptySlice,
      turns: { value: { runs, turns: [] }, reading: false, refresh: () => {} },
      quota: emptySlice,
      tasks: emptySlice,
      links: emptySlice,
      work: emptySlice,
      team: emptySlice,
      usage: emptySlice,
      tickets: [],
    },
    focus: 'live',
    onClearAgent: () => {},
    onClearFocus: () => {},
    onNavigate: () => {},
    onOpenDrawer: () => {},
    onOpenSession: () => {},
    onWrite: () => {},
    openSettings: () => {},
    renderSessionMark: () => null,
    renderQuotaMeters: () => null,
    quotaAge: () => ({ text: '额度未知', stale: false }),
    waitingAsks: [],
    waitingSessions: [],
  };

  const html = renderToStaticMarkup(createElement(Agents, props));
  assert.match(html, /aria-pressed="true">进行中 3</);
  assert.match(html, /正在跑的会话/);
  assert.match(html, /等回答的会话/);
  assert.match(html, /后台跑的会话/);
  assert.doesNotMatch(html, /已做完的会话/);
  assert.doesNotMatch(html, /失败的会话/);
  assert.doesNotMatch(html, /dash-face[^>]*data-live/);

  const loadingAgentHtml = renderToStaticMarkup(createElement(Agents, {
    ...props,
    agent: 'agt_missing',
    focus: undefined,
    reads: { ...props.reads, agentRuns: { reading: true, refresh: () => {} } },
  }));
  assert.doesNotMatch(loadingAgentHtml, /只看：agt_missing/);
  assert.match(loadingAgentHtml, /aria-label="清除智能体筛选"/);

  const stoppedAndBrokenHtml = renderToStaticMarkup(createElement(Agents, {
    ...props,
    focus: undefined,
    reads: {
      ...props.reads,
      turns: {
        value: {
          runs: [
            makeRun('r-stop', { state: 'stopped' }),
            makeRun('r-break', { state: 'broken' }),
          ],
          turns: [
            { session: 'r-stop', at: NOW - 40 * MIN, end: NOW - 30 * MIN, state: 'stopped' },
            { session: 'r-break', at: NOW - 20 * MIN, end: NOW - 10 * MIN, state: 'broken' },
          ],
        },
        reading: false,
        refresh: () => {},
      },
    },
  }));
  assert.match(stoppedAndBrokenHtml, /已停止/);
  assert.match(stoppedAndBrokenHtml, /已中断/);
});
