// carries: packages/ui/src/workitem/dashboard/pages/team.ts, packages/ui/src/workitem/dashboard/pages/Team.tsx, packages/ui/src/workitem/dashboard/pages/team.css
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DashTicket, TeamReply, TicketsReply } from '@polyforge/contract';
import type { DashboardFilter, DashboardPageProps, HubOption, HubTicketsSlice } from '../src/workitem/dashboard/board.ts';
import type * as TeamModule from '../src/workitem/dashboard/pages/Team.tsx';
import { buildTeamSummary } from '../src/workitem/dashboard/pages/team.ts';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const NOW = new Date(2026, 11, 31, 14, 0, 0, 0).getTime();

const filterOf = (patch: Partial<DashboardFilter> = {}): DashboardFilter => ({
  range: '7d',
  from: new Date(2026, 11, 25, 0, 0, 0, 0).getTime(),
  to: NOW,
  before: new Date(2026, 11, 18, 0, 0, 0, 0).getTime(),
  beforeTo: new Date(2026, 11, 24, 14, 0, 0, 0).getTime(),
  project: '',
  scope: 'team',
  hub: 'team',
  ...patch,
});

const hubs: HubOption[] = [
  { profile: 'team', name: '团队', builtin: false, projects: ['商城前端', '订单服务', '移动端'] },
  { profile: 'out', name: '外包', builtin: false, projects: ['会员小程序'] },
];

const ticketSliceOf = (
  value?: TicketsReply,
  extra: Partial<HubTicketsSlice> = {},
): HubTicketsSlice => ({
  profile: 'team',
  name: '团队',
  builtin: false,
  value,
  reading: false,
  refresh: () => {},
  ...extra,
});

const baseTeamReply = (): TeamReply => ({
  people: [
    { id: 'me', name: '你', since: NOW - 10 * DAY, busy: 2 },
    { id: 'he', name: '小禾', since: new Date(2026, 11, 28, 8, 0, 0, 0).getTime() },
    { id: 'yuan', name: '阿远' },
    { id: 'qiao', name: '南乔', since: NOW - 10 * DAY, busy: 0 },
  ],
  nodes: [
    { id: 's:priv', kind: 'session', name: '绝密未公开会话' },
  ],
  starts: [
    { at: NOW - HOUR, person: 'me', from: 's:pub', to: 'a:code', project: '商城前端', count: 3 },
    { at: NOW - HOUR, person: 'me', from: 's:pub', to: 'a:review', project: '商城前端', count: 2 },
    { at: NOW - 2 * DAY, person: 'me', from: 'p:me', to: 'a:code', count: 1 },
    { at: NOW - DAY, person: 'he', from: 's:priv', to: 'a:code', project: '移动端', count: 4 },
  ],
  letters: [
    { at: NOW - HOUR, a: 'me', b: 'qiao', count: 2 },
    { at: NOW - 2 * HOUR, a: 'qiao', b: 'me', count: 3 },
    { at: NOW - 3 * HOUR, a: 'he', b: 'yuan', count: 1 },
  ],
});

const baseTicketsReply = (): TicketsReply => ({
  profile: 'team',
  people: { me: '你', he: '小禾', yuan: '阿远', qiao: '南乔' },
  projects: ['商城前端', '订单服务', '移动端'],
  before: {},
  tickets: [
    { id: 'w1', slug: 'shop#1', title: '叠加优惠券', project: '商城前端', status: 'needs_owner', at: 'waiting', created: NOW - 3 * HOUR, started: NOW - 2 * HOUR, moved: NOW - HOUR, reporter: 'me', owner: 'me', step: '写代码' },
    { id: 'w2', slug: 'order#2', title: '导出超时', project: '订单服务', status: 'running', at: 'doing', created: NOW - 30 * HOUR, started: NOW - 28 * HOUR, moved: NOW - 26 * HOUR, reporter: 'me', owner: 'me', step: '审查' },
    { id: 'w3', slug: 'mob#3', title: '无 owner 走 reporter', project: '移动端', status: 'running', at: 'doing', created: NOW - 5 * HOUR, started: NOW - 4 * HOUR, moved: NOW - HOUR, reporter: 'he', step: '实现' },
    { id: 'w4', slug: 'shop#4', title: '范围外完成', project: '商城前端', status: 'done', at: 'done', created: NOW - 20 * DAY, closed: NOW - 15 * DAY, moved: NOW - 15 * DAY, owner: 'me' },
    { id: 'w5', slug: 'shop#5', title: '范围内完成', project: '商城前端', status: 'done', at: 'done', created: NOW - 3 * DAY, closed: NOW - DAY, moved: NOW - DAY, reporter: 'yuan', owner: 'me' },
    { id: 'w6', slug: 'shop#6', title: '草稿不计入', project: '商城前端', status: 'draft', at: 'draft', created: NOW - HOUR, moved: NOW - HOUR, reporter: 'qiao' },
    { id: 'w7', slug: 'shop#7', title: '取消不计入', project: '商城前端', status: 'canceled', at: 'canceled', created: NOW - 2 * DAY, closed: NOW - DAY, moved: NOW - DAY, owner: 'qiao' },
  ] satisfies DashTicket[],
});

test('assigns tickets by owner then reporter, classifies active and done tickets, and sums heatmap cells to dispatchCount', () => {
  const summary = buildTeamSummary({
    filter: filterOf(),
    now: NOW,
    hubs,
    reads: {
      team: { value: baseTeamReply(), reading: false, refresh: () => {} },
      tickets: [ticketSliceOf(baseTicketsReply())],
    },
  });

  assert.equal(summary.people.length, 4);
  assert.equal(summary.buckets.length, 7);

  const me = summary.people[0]!;
  assert.deepEqual(me.doing.map(row => row.ticket.id), ['w1', 'w2']);
  assert.equal(me.doing[0]!.stepTone, 'wait');
  assert.equal(me.doing[1]!.stepTone, 'idle');
  assert.match(me.doing[1]!.stepText, /1 天没动/);
  assert.deepEqual(me.done.map(row => row.ticket.id), ['w5']);
  assert.equal(me.dispatchCount, 6);
  assert.equal(me.heat.reduce<number>((sum, v) => sum + (v ?? 0), 0), me.dispatchCount);
  assert.equal(me.starts.length, 2);
  assert.equal(me.starts[0]!.count, 5);

  const he = summary.people[1]!;
  assert.deepEqual(he.doing.map(row => row.ticket.id), ['w3']);
  assert.equal(he.busy, undefined);
  assert.equal(he.dispatchCount, 4);
  assert.deepEqual(he.heat, [null, null, null, 0, 0, 4, 0]);
  assert.equal(he.heat.reduce<number>((sum, v) => sum + (v ?? 0), 0), he.dispatchCount);

  const yuan = summary.people[2]!;
  assert.equal(yuan.dispatchCount, null);
  assert.deepEqual(yuan.heat, [null, null, null, null, null, null, null]);

  const qiao = summary.people[3]!;
  assert.equal(qiao.doing.length, 0);
  assert.equal(qiao.done.length, 0);
  assert.equal(qiao.dispatchCount, 0);
  assert.deepEqual(qiao.heat, [0, 0, 0, 0, 0, 0, 0]);

  assert.deepEqual(summary.heatTable.headers, ['时间', '你', '小禾', '阿远', '南乔']);
  assert.equal(summary.heatTable.rows.length, 7);
  assert.deepEqual(summary.heatTable.rows[0]!.slice(1), ['0', '无记录', '无记录', '0']);
  assert.deepEqual(summary.heatTable.rows[5]!.slice(1), ['0', '4', '无记录', '0']);
  assert.deepEqual(summary.heatTable.rows[6]!.slice(1), ['5', '0', '无记录', '0']);
});

test('filters tickets and dispatches by project while keeping communication pairs unchanged and capped at 6', () => {
  const base = baseTeamReply();
  const people = [...base.people, { id: 'lin', name: '林川', since: NOW - 10 * DAY, busy: 1 }];
  const manyLetters = [
    ...base.letters,
    { at: NOW - HOUR, a: 'me', b: 'he', count: 4 },
    { at: NOW - HOUR, a: 'me', b: 'yuan', count: 6 },
    { at: NOW - HOUR, a: 'qiao', b: 'he', count: 7 },
    { at: NOW - HOUR, a: 'qiao', b: 'yuan', count: 8 },
    { at: NOW - HOUR, a: 'lin', b: 'me', count: 9 },
    { at: NOW - HOUR, a: 'lin', b: 'qiao', count: 10 },
  ];
  const summary = buildTeamSummary({
    filter: filterOf({ project: 'team/商城前端' }),
    now: NOW,
    hubs,
    reads: {
      team: { value: { ...base, people, letters: manyLetters }, reading: false, refresh: () => {} },
      tickets: [ticketSliceOf(baseTicketsReply())],
    },
  });

  const me = summary.people[0]!;
  assert.deepEqual(me.doing.map(row => row.ticket.id), ['w1']);
  assert.equal(me.dispatchCount, 5);
  assert.equal(summary.people[1]!.doing.length, 0);
  assert.equal(summary.people[1]!.dispatchCount, 0);
  assert.equal(summary.unscopedStarts, 1);

  assert.equal(summary.pairs.length, 6);
  assert.equal(summary.pairs[0]!.count, 10);
  assert.equal(summary.pairs[0]!.label, '南乔 ↔ 林川');
  assert.equal(summary.pairs.find(p => p.label === '你 ↔ 南乔')?.count, 5);
  assert.equal(summary.letterTotal, 50);
});

test('uses hourly buckets for today range and reports old or unreachable hub states', () => {
  const todaySummary = buildTeamSummary({
    filter: filterOf({ range: 'today', from: new Date(2026, 11, 31, 0, 0, 0, 0).getTime() }),
    now: NOW,
    hubs,
    reads: {
      team: { value: baseTeamReply(), reading: false, refresh: () => {} },
      tickets: [ticketSliceOf(baseTicketsReply())],
    },
  });
  assert.equal(todaySummary.buckets.length, 15);
  assert.equal(todaySummary.people[0]!.dispatchCount, 5);
  assert.equal(todaySummary.people[0]!.heat.reduce<number>((sum, v) => sum + (v ?? 0), 0), 5);

  const oldSummary = buildTeamSummary({
    filter: filterOf(),
    now: NOW,
    hubs,
    reads: {
      team: { value: { people: [], nodes: [], starts: [], letters: [], issue: { reason: 'old' } }, reading: false, refresh: () => {} },
      tickets: [ticketSliceOf(undefined)],
    },
  });
  assert.equal(oldSummary.pageProblem?.kind, 'old');

  const downSummary = buildTeamSummary({
    filter: filterOf(),
    now: NOW,
    hubs,
    reads: {
      team: { value: undefined, error: new Error('down') as never, reading: false, refresh: () => {} },
      tickets: [ticketSliceOf(undefined)],
    },
  });
  assert.equal(downSummary.pageProblem?.kind, 'down');

  const partialSummary = buildTeamSummary({
    filter: filterOf(),
    now: NOW,
    hubs,
    reads: {
      team: { value: baseTeamReply(), reading: false, refresh: () => {} },
      tickets: [ticketSliceOf(undefined, { error: new Error('tickets down') as never })],
    },
  });
  assert.equal(partialSummary.pageProblem, undefined);
  assert.equal(partialSummary.ticketProblem?.kind, 'down');
  assert.equal(partialSummary.loading, false);

  const waitingTickets = buildTeamSummary({
    filter: filterOf(),
    now: NOW,
    hubs,
    reads: {
      team: { value: baseTeamReply(), reading: false, refresh: () => {} },
      tickets: [ticketSliceOf(undefined, { reading: true })],
    },
  });
  assert.equal(waitingTickets.loading, true);
});

test('Team page uses large AgentFace for teammates and DeadTile with setup action when no team AIHub exists', () => {
  const bundled = buildSync({
    entryPoints: [new URL('../src/workitem/dashboard/pages/Team.tsx', import.meta.url).pathname],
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
  const { Team } = mod.exports as typeof TeamModule;

  const emptySlice = { reading: false, refresh: () => {} };
  const baseProps: DashboardPageProps = {
    filter: filterOf(),
    now: NOW,
    phone: false,
    hubs,
    reads: {
      runs: emptySlice,
      agentRuns: emptySlice,
      turns: emptySlice,
      quota: emptySlice,
      tasks: emptySlice,
      links: emptySlice,
      work: emptySlice,
      team: { value: baseTeamReply(), reading: false, refresh: () => {} },
      usage: emptySlice,
      tickets: [ticketSliceOf(baseTicketsReply())],
    },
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

  const teamHtml = renderToStaticMarkup(createElement(Team, baseProps));
  assert.match(teamHtml, /class="dash-face" data-face="你" data-size="lg"/);
  assert.doesNotMatch(teamHtml, /person-face/);

  const noHubHtml = renderToStaticMarkup(createElement(Team, {
    ...baseProps,
    filter: filterOf({ hub: undefined }),
  }));
  assert.match(noHubHtml, /连上团队的 AIHub 才有这一页/);
  assert.match(noHubHtml, />去设置<\/button>/);
});

test('marks an old hub from problemKind instead of matching problem text', () => {
  const summary = buildTeamSummary({
    filter: filterOf({ hub: 'out' }),
    now: NOW,
    hubs: [{ profile: 'out', name: '外包', builtin: false, projects: [], problem: '旧版接口', problemKind: 'old' }],
    reads: {
      team: { reading: false, refresh: () => {} },
      tickets: [],
    },
  });
  assert.equal(summary.pageProblem?.kind, 'old');
});
