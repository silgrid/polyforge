// carries: packages/ui/src/workitem/dashboard/pages/overview-data.ts, packages/ui/src/workitem/dashboard/pages/Overview.tsx
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  AgentRun,
  DashTicket,
  LinksReply,
  QuotaReply,
  RunsReply,
  TaskRun,
  TasksReply,
  TicketsReply,
  TurnsReply,
  WorkReply,
} from '@polyforge/contract';
import type {
  DashboardFilter,
  DashboardReads,
  DashboardWaitingAsk,
  DashboardWaitingSession,
  HubOption,
  HubTicketsSlice,
  ReadSlice,
} from '../src/workitem/dashboard/board.ts';
import { HostError } from '../src/kit/host-login.ts';
import { timeRange } from '../src/workitem/dashboard/charts/buckets.ts';
import { buildOverviewModel, collectAlerts, openTicketsAt } from '../src/workitem/dashboard/pages/overview-data.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = new Date(2026, 11, 31, 14, 6, 0, 0).getTime();

function slice<T>(value?: T): ReadSlice<T> {
  return { value, reading: false, refresh: () => {} };
}

function makeFilter(range: DashboardFilter['range'] = '7d', project = ''): DashboardFilter {
  const span = timeRange(range, NOW);
  return {
    range,
    from: span.from,
    to: span.to,
    before: span.before,
    beforeTo: span.beforeTo,
    project,
    scope: 'mine',
  };
}

function makeReads(partial: {
  runs?: RunsReply;
  turns?: TurnsReply;
  quota?: QuotaReply;
  tasks?: TasksReply;
  links?: LinksReply;
  work?: WorkReply;
  tickets?: HubTicketsSlice[];
} = {}): DashboardReads {
  return {
    runs: slice(partial.runs),
    agentRuns: slice(),
    turns: slice(partial.turns),
    quota: slice(partial.quota),
    tasks: slice(partial.tasks),
    links: slice(partial.links),
    work: slice(partial.work),
    team: slice(),
    usage: slice(),
    tickets: partial.tickets ?? [],
  };
}

test('quota alerts appear at 10% or less remaining before reset and stay silent at 11% or after reset', () => {
  const future = new Date(NOW + 2 * HOUR).toISOString();
  const past = new Date(NOW - 5 * MIN).toISOString();
  const checkedAt = new Date(NOW - MIN).toISOString();
  const dataAt = new Date(NOW - 3 * MIN).toISOString();
  const quotaOf = (usedPercent: number, resetsAt = future, withDataAt = true): QuotaReply => ({
    accounts: [
      {
        harness: 'claude',
        account: 'work',
        name: 'Claude 工作号',
        quota: {
          status: 'ok',
          checkedAt,
          ...(withDataAt ? { dataAt } : {}),
          meters: [{ type: 'limit', id: '5h', label: '5 小时窗口', usedPercent, resetsAt }],
        },
      },
      {
        harness: 'pi',
        account: 'down',
        name: 'Pi 网关',
        quota: { status: 'failed', checkedAt, meters: [] },
      },
    ],
  });

  const at9 = collectAlerts(quotaOf(91), undefined, NOW);
  assert.equal(at9.length, 1);
  assert.equal(at9[0]!.head, 'Claude 工作号快用完了');
  assert.match(at9[0]!.sub, /5 小时窗口还剩 9%/);
  assert.match(at9[0]!.sub, /14:03 更新/);
  assert.equal(at9[0]!.go, '看用量');
  assert.equal(at9[0]!.def, undefined);

  const at10 = collectAlerts(quotaOf(90, future, false), undefined, NOW);
  assert.equal(at10.length, 1);
  assert.match(at10[0]!.sub, /还剩 10%/);
  assert.match(at10[0]!.sub, /14:05 查询/);

  assert.equal(collectAlerts(quotaOf(89), undefined, NOW).length, 0);
  assert.equal(collectAlerts(quotaOf(95, past), undefined, NOW).length, 0);
});

test('timer alerts appear after 3 consecutive failed runs and stay silent at 2 or for workflows', () => {
  const makeTimerRuns = (states: TaskRun['state'][]): TaskRun[] => states.map((state, index) => ({
    id: `t-${index}`,
    kind: 'timer',
    def: 'duty',
    name: '值班汇总',
    at: NOW - (index + 1) * HOUR,
    end: state === 'running' || state === 'waiting' ? undefined : NOW - (index + 1) * HOUR + 5 * MIN,
    state,
    ...(state === 'failed' ? { why: 'signin' as const } : {}),
  }));

  const threeFails: TasksReply = {
    runs: [],
    recent: { duty: makeTimerRuns(['failed', 'failed', 'failed', 'done']) },
    before: {},
  };
  const alerts3 = collectAlerts(undefined, threeFails, NOW);
  assert.equal(alerts3.length, 1);
  assert.equal(alerts3[0]!.head, '值班汇总连着 3 次失败');
  assert.match(alerts3[0]!.sub, /没登录/);
  assert.equal(alerts3[0]!.def, 'duty');

  const twoFails: TasksReply = {
    runs: [],
    recent: { duty: makeTimerRuns(['failed', 'failed', 'done', 'failed']) },
    before: {},
  };
  assert.equal(collectAlerts(undefined, twoFails, NOW).length, 0);

  const runningThenThreeFails: TasksReply = {
    runs: [],
    recent: { duty: makeTimerRuns(['running', 'failed', 'failed', 'failed']) },
    before: {},
  };
  assert.equal(collectAlerts(undefined, runningThenThreeFails, NOW).length, 1);

  const workflowFails: TasksReply = {
    runs: [],
    recent: {
      release: makeTimerRuns(['failed', 'failed', 'failed']).map(run => ({ ...run, kind: 'workflow', def: 'release' })),
    },
    before: {},
  };
  assert.equal(collectAlerts(undefined, workflowFails, NOW).length, 0);
});

test('openTicketsAt counts tickets started on or before a moment and not closed yet', () => {
  const tickets: DashTicket[] = [
    { id: '1', slug: '#1', title: 'a', project: 'p', status: 'running', at: 'doing', created: 10, started: 20, moved: 20 },
    { id: '2', slug: '#2', title: 'b', project: 'p', status: 'done', at: 'done', created: 10, started: 20, closed: 50, moved: 50 },
    { id: '3', slug: '#3', title: 'c', project: 'p', status: 'ready', at: 'queued', created: 10, moved: 10 },
  ];
  assert.equal(openTicketsAt(tickets, 15), 0);
  assert.equal(openTicketsAt(tickets, 20), 2);
  assert.equal(openTicketsAt(tickets, 49), 2);
  assert.equal(openTicketsAt(tickets, 50), 1);
});

test('buildOverviewModel computes counts, deltas, unkept task slots, active ordering, waiting stats and project filters', () => {
  const hubs: HubOption[] = [
    { profile: 'team', name: '团队', builtin: false, projects: ['商城前端', '订单服务'] },
    { profile: 'out', name: '外包', builtin: false, projects: ['会员小程序'] },
  ];
  const teamTickets: DashTicket[] = [
    {
      id: 'w1', slug: '商城前端#1', title: '等回答的票', project: '商城前端',
      status: 'needs_owner', at: 'waiting', created: NOW - 4 * HOUR, started: NOW - 3 * HOUR, moved: NOW - 10 * MIN,
    },
    {
      id: 'w2', slug: '订单服务#2', title: '停太久的票', project: '订单服务',
      status: 'running', at: 'doing', created: NOW - 30 * HOUR, started: NOW - 29 * HOUR, moved: NOW - 26 * HOUR,
    },
    {
      id: 'w3', slug: '商城前端#3', title: '正常在做的票', project: '商城前端',
      status: 'running', at: 'doing', created: NOW - 2 * HOUR, started: NOW - HOUR, moved: NOW - 5 * MIN,
    },
    {
      id: 'w4', slug: '商城前端#4', title: '刚完成的票', project: '商城前端',
      status: 'done', at: 'done', created: NOW - 2 * DAY, started: NOW - 2 * DAY + HOUR, closed: NOW - DAY, moved: NOW - DAY,
    },
    {
      id: 'w5', slug: '商城前端#5', title: '排队的票', project: '商城前端',
      status: 'ready', at: 'queued', created: NOW - 3 * HOUR, moved: NOW - 3 * HOUR,
    },
  ];
  const outTickets: DashTicket[] = [
    {
      id: 'o1', slug: '会员小程序#1', title: '外包在做的票', project: '会员小程序',
      status: 'running', at: 'doing', created: NOW - 5 * HOUR, started: NOW - 4 * HOUR, moved: NOW - 20 * MIN,
    },
  ];
  const runs: AgentRun[] = [
    {
      session: 's1', title: '在跑', harness: 'claude', by: { kind: 'user' },
      at: NOW - 30 * MIN, last: NOW, state: 'running', project: 'team/商城前端', worked: 30 * MIN,
    },
    {
      session: 's2', title: '无项目', harness: 'pi', by: { kind: 'user' },
      at: NOW - 2 * HOUR, last: NOW - HOUR, state: 'done', worked: HOUR,
    },
  ];
  const tasks: TasksReply = {
    since: NOW - 2 * DAY,
    runs: [
      { id: 'k1', kind: 'workflow', def: 'night', name: '夜间回归', project: 'team/商城前端', at: NOW - 3 * HOUR, end: NOW - 2 * HOUR, state: 'done' },
      { id: 'k2', kind: 'timer', def: 'duty', name: '值班汇总', project: 'out/会员小程序', at: NOW - 4 * HOUR, end: NOW - 3 * HOUR, state: 'done' },
    ],
    recent: {},
    before: {},
  };
  const waitingAsks: DashboardWaitingAsk[] = [
    { id: 'a1', profile: 'team', project: '商城前端', wi: 'w1', title: '先算哪个', at: NOW - 45 * MIN, render: () => null },
  ];
  const waitingSessions: DashboardWaitingSession[] = [
    { id: 's-wait', title: '外包会话', harness: 'codex', at: NOW - 15 * MIN, project: 'out/会员小程序' },
  ];
  const reads = makeReads({
    runs: { since: NOW - 10 * DAY, runs, before: { 'team/商城前端': 3, '': 2 } },
    turns: {
      since: NOW - 10 * DAY,
      runs: [runs[0]!],
      turns: [
        { session: 's1', at: NOW - 50 * MIN, state: 'broken' },
        { session: 's1', at: NOW - 30 * MIN, state: 'running' },
        { session: 's1', at: NOW - 40 * MIN, state: 'awaiting' },
      ],
    },
    tasks,
    links: {
      nodes: [{ id: 'p:me', kind: 'person', name: '你' }, { id: 'a:code', kind: 'agent', name: '写代码' }],
      starts: [{ from: 'p:me', to: 'a:code', session: 's1', at: NOW - 30 * MIN, project: 'team/商城前端', live: true }],
      letters: [],
    },
    tickets: [
      {
        profile: 'team',
        name: '团队',
        builtin: false,
        value: { profile: 'team', people: { me: '你' }, projects: ['商城前端', '订单服务'], tickets: teamTickets, before: { 商城前端: 2, 订单服务: 1 } },
        reading: false,
        refresh: () => {},
      },
      {
        profile: 'out',
        name: '外包',
        builtin: false,
        value: { profile: 'out', people: { me: '你' }, projects: ['会员小程序'], tickets: outTickets, before: { 会员小程序: 4 } },
        reading: false,
        refresh: () => {},
      },
    ],
  });

  const all = buildOverviewModel({ filter: makeFilter('7d', ''), now: NOW, hubs, reads, waitingAsks, waitingSessions });
  assert.deepEqual(all.concurrencyRuns.map(({ start, end }) => [start, end]), [
    [NOW - 50 * MIN, NOW - 50 * MIN],
    [NOW - 30 * MIN, NOW],
    [NOW - 40 * MIN, NOW],
  ]);
  const waitingRun = buildOverviewModel({
    filter: makeFilter('7d', ''), now: NOW, hubs, reads, waitingAsks,
    waitingSessions: [{ id: 's1', title: '等回答的会话', harness: 'codex', at: NOW - 25 * MIN }],
  });
  assert.equal(waitingRun.concurrencyRuns.at(-1)!.end, NOW - 25 * MIN);
  assert.equal(all.doneTickets.length, 1);
  assert.equal(all.doneBefore, 7);
  assert.equal(all.activeTickets.length, 4);
  assert.equal(all.activeTickets[0]!.ticket.id, 'w2');
  assert.equal(all.runs.length, 2);
  assert.equal(all.runsBefore, 5);
  assert.equal(all.waitingTotal, 2);
  assert.deepEqual(all.waitingAsks.map(({ wi }) => wi), ['商城前端#1']);
  assert.equal(all.oldestWaitMs, 45 * MIN);
  assert.equal(all.doneSeries[1]!.values[0], null);
  assert.equal(all.doneSeries[1]!.values.at(-1), 2);

  const teamOnly = buildOverviewModel({ filter: makeFilter('7d', 'hub:team'), now: NOW, hubs, reads, waitingAsks, waitingSessions });
  assert.equal(teamOnly.activeTickets.length, 3);
  assert.equal(teamOnly.doneBefore, 3);
  assert.equal(teamOnly.runs.length, 1);
  assert.equal(teamOnly.runsBefore, 3);
  assert.equal(teamOnly.waitingTotal, 1);

  const shopOnly = buildOverviewModel({ filter: makeFilter('7d', 'team/商城前端'), now: NOW, hubs, reads, waitingAsks, waitingSessions });
  assert.equal(shopOnly.activeTickets.length, 2);
  assert.equal(shopOnly.doneTickets.length, 1);
  assert.equal(shopOnly.doneBefore, 2);
  assert.equal(shopOnly.doneSeries[1]!.values.at(-1), 1);
});

test('missed hubs mark partial or complete ticket outage according to project filter', () => {
  const hubs: HubOption[] = [
    { profile: 'team', name: '团队', builtin: false, projects: ['商城前端'] },
    { profile: 'out', name: '外包', builtin: false, projects: ['会员小程序'] },
  ];
  const reads = makeReads({
    tickets: [
      {
        profile: 'team',
        name: '团队',
        builtin: false,
        value: { profile: 'team', people: {}, projects: ['商城前端'], tickets: [], before: {} },
        reading: false,
        refresh: () => {},
      },
      {
        profile: 'out',
        name: '外包',
        builtin: false,
        value: { profile: 'out', people: {}, projects: [], tickets: [], before: {}, issue: { reason: 'old' } },
        reading: false,
        refresh: () => {},
      },
    ],
  });

  const all = buildOverviewModel({ filter: makeFilter('7d', ''), now: NOW, hubs, reads, waitingAsks: [], waitingSessions: [] });
  assert.equal(all.ticketsGone, false);
  assert.deepEqual(all.missedHubs.map(h => [h.profile, h.reason]), [['out', '版本过低']]);

  const outOnly = buildOverviewModel({ filter: makeFilter('7d', 'out/会员小程序'), now: NOW, hubs, reads, waitingAsks: [], waitingSessions: [] });
  assert.equal(outOnly.ticketsGone, true);
  assert.deepEqual(outOnly.missedHubs.map(h => [h.profile, h.reason]), [['out', '版本过低']]);
});

test('activeBefore counts tickets open at filter.from, waiting tickets with work.wait are not sorted as idle, and pending reads are flagged', () => {
  const filter = makeFilter('today', '');
  const hubs: HubOption[] = [{ profile: 'team', name: '团队', builtin: false, projects: ['商城前端'] }];
  const tickets: DashTicket[] = [
    {
      id: 'closed-in-range', slug: '#1', title: '今天零点开着后来关了', project: '商城前端',
      status: 'done', at: 'done', created: filter.from - 5 * HOUR, started: filter.from - 4 * HOUR,
      closed: filter.from + 2 * HOUR, moved: filter.from + 2 * HOUR,
    },
    {
      id: 'still-open', slug: '#2', title: '从昨天做到现在', project: '商城前端',
      status: 'running', at: 'doing', created: filter.from - 30 * HOUR, started: filter.from - 29 * HOUR,
      moved: NOW - 26 * HOUR,
    },
    {
      id: 'wait-over-day', slug: '#3', title: '停了一天但其实在等你', project: '商城前端',
      status: 'running', at: 'doing', created: filter.from - 30 * HOUR, started: filter.from - 28 * HOUR,
      moved: NOW - 27 * HOUR,
    },
    {
      id: 'started-after-from', slug: '#4', title: '今天才开工', project: '商城前端',
      status: 'running', at: 'doing', created: filter.from + HOUR, started: filter.from + HOUR,
      moved: NOW - 5 * MIN,
    },
  ];
  const reads = makeReads({
    work: {
      since: NOW - 10 * DAY,
      work: [{
        hub: 'team', wi: 'wait-over-day', rounds: 1, returned: 0, sessions: [],
        wait: { what: '要确认吗', at: NOW - 27 * HOUR },
      }],
    },
    tickets: [{
      profile: 'team',
      name: '团队',
      builtin: false,
      value: { profile: 'team', people: { me: '你' }, projects: ['商城前端'], tickets, before: {} },
      reading: false,
      refresh: () => {},
    }],
  });

  const model = buildOverviewModel({ filter, now: NOW, hubs, reads, waitingAsks: [], waitingSessions: [] });
  assert.equal(model.activeBefore, 3);
  assert.equal(model.activeTickets[0]!.ticket.id, 'still-open');
  assert.equal(model.ticketsPending, false);
  assert.equal(model.runsReady, false);

  const loadingModel = buildOverviewModel({
    filter,
    now: NOW,
    hubs,
    reads: {
      ...makeReads(),
      tickets: [{ profile: 'team', name: '团队', builtin: false, reading: true, refresh: () => {} }],
    },
    waitingAsks: [],
    waitingSessions: [],
  });
  assert.equal(loadingModel.ticketsPending, true);
  assert.equal(loadingModel.ticketsGone, false);

  const secondHub: HubOption = { profile: 'second', name: '第二个', builtin: false, projects: [] };
  const halfRead = (second: Partial<HubTicketsSlice>) => buildOverviewModel({
    filter,
    now: NOW,
    hubs: [...hubs, secondHub],
    reads: { ...reads, tickets: [...reads.tickets, { profile: 'second', name: '第二个', builtin: false, reading: false, refresh: () => {}, ...second }] },
    waitingAsks: [],
    waitingSessions: [],
  });
  assert.equal(halfRead({ reading: true }).ticketsPending, true);
  assert.equal(halfRead({ error: new HostError('连不上') }).ticketsPending, false);
});
