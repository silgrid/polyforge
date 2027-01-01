// carries: packages/ui/src/workitem/dashboard/pages/tickets-model.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DashTicket, TicketsReply, TicketWork } from '@polyforge/contract';
import type { DashboardFilter, DashboardWaitingAsk, HubOption, HubTicketsSlice } from '../src/workitem/dashboard/board.ts';
import { buildTicketsSummary, filterTicketRows, parseTicketFocus } from '../src/workitem/dashboard/pages/tickets-model.ts';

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
  scope: 'mine',
  ...patch,
});

const sliceOf = (
  profile: string,
  name: string,
  value?: TicketsReply,
  extra: Partial<HubTicketsSlice> = {},
): HubTicketsSlice => ({
  profile,
  name,
  builtin: false,
  value,
  reading: false,
  refresh: () => {},
  ...extra,
});

const hubs: HubOption[] = [
  { profile: 'team', name: '团队', builtin: false, projects: ['商城前端', '订单服务'] },
  { profile: 'out', name: '外包', builtin: false, projects: ['会员小程序'] },
];

test('classifies ticket states, keeps doing separate from waiting, counts drafts only in created, and keeps canceled/failed out of done', () => {
  const tickets: DashTicket[] = [
    { id: 't1', slug: 'shop#1', title: '在做一', project: '商城前端', status: 'running', at: 'doing', created: NOW - 26 * HOUR, started: NOW - 25 * HOUR, moved: NOW - 25 * HOUR, owner: 'me', lane: 'develop', step: '审查' },
    { id: 't2', slug: 'shop#2', title: '在做二', project: '商城前端', status: 'running', at: 'doing', created: NOW - 24 * HOUR, started: NOW - 23 * HOUR, moved: NOW - 23 * HOUR, owner: 'me', lane: 'session' },
    { id: 't3', slug: 'shop#3', title: '等人中', project: '商城前端', status: 'running', at: 'doing', created: NOW - 4 * HOUR, started: NOW - 3 * HOUR, moved: NOW - HOUR, owner: 'me', lane: 'develop', step: '写代码' },
    { id: 't4', slug: 'shop#4', title: '排队中', project: '订单服务', status: 'ready', at: 'queued', created: NOW - 2 * HOUR, moved: NOW - 2 * HOUR, owner: 'me' },
    { id: 't5', slug: 'shop#5', title: '草稿票', project: '商城前端', status: 'draft', at: 'draft', created: NOW - HOUR, moved: NOW - HOUR, reporter: 'me' },
    { id: 't6', slug: 'shop#6', title: '已完成', project: '订单服务', status: 'done', at: 'done', created: NOW - 3 * DAY, started: NOW - 3 * DAY + HOUR, closed: NOW - 3 * DAY + 4 * HOUR, moved: NOW - 3 * DAY + 4 * HOUR, owner: 'me' },
    { id: 't7', slug: 'shop#7', title: '取消的', project: '订单服务', status: 'canceled', at: 'canceled', created: NOW - 2 * DAY, closed: NOW - DAY, moved: NOW - DAY, owner: 'me' },
    { id: 't8', slug: 'shop#8', title: '失败的', project: '订单服务', status: 'failed', at: 'failed', created: NOW - 2 * DAY, started: NOW - 2 * DAY + HOUR, closed: NOW - DAY, moved: NOW - DAY, owner: 'me' },
    { id: 't9', slug: 'shop#9', title: '很久前完成', project: '商城前端', status: 'done', at: 'done', created: NOW - 20 * DAY, started: NOW - 20 * DAY + HOUR, closed: NOW - 18 * DAY, moved: NOW - 18 * DAY, owner: 'me' },
  ];
  const work: TicketWork[] = [
    { hub: 'team', wi: 't1', main: { session: 'm1', title: '商城改版' }, steps: [{ name: '写代码', state: 'done' }, { name: '审查', state: 'now' }], moved: NOW - 25 * HOUR, rounds: 2, returned: 1, sessions: [{ session: 's1', name: '写代码', harness: 'claude', at: NOW - 25 * HOUR, live: true }] },
    { hub: 'team', wi: 't2', main: { session: 'm1', title: '商城改版' }, rounds: 1, returned: 0, sessions: [] },
    { hub: 'team', wi: 't4', main: { session: 'm2', title: '订单提速' }, rounds: 0, returned: 0, sessions: [] },
  ];
  const waitingAsks: DashboardWaitingAsk[] = [
    { id: 'a1', profile: 'team', project: '商城前端', wi: 't3', title: '等人中', render: () => null },
  ];

  const summary = buildTicketsSummary({
    filter: filterOf(),
    now: NOW,
    hubs,
    reads: {
      tickets: [sliceOf('team', '团队', { profile: 'team', people: { me: '你' }, projects: ['商城前端', '订单服务'], tickets, before: {} })],
      work: { value: { since: NOW - 10 * DAY, work }, reading: false, refresh: () => {} },
    },
    waitingAsks,
  });

  assert.equal(summary.doing.length, 2);
  assert.equal(summary.waiting.length, 1);
  assert.equal(summary.queued.length, 1);
  assert.equal(summary.done.length, 1);
  assert.equal(summary.stateAll.length, 5);
  assert.equal(summary.listAll.length, 7);
  assert.equal(summary.madeTotal, 8);
  assert.equal(summary.done.length, 1);
  assert.equal(summary.medianTookMs, 3 * HOUR);

  const idleRow = summary.doing.find(row => row.ticket.id === 't1')!;
  const freshRow = summary.doing.find(row => row.ticket.id === 't2')!;
  assert.equal(idleRow.idleDays, 1);
  assert.equal(idleRow.stepTone, 'idle');
  assert.match(idleRow.stepText, /1 天没动/);
  assert.equal(freshRow.idleDays, 0);
  assert.equal(freshRow.sessionLane, true);
  assert.equal(freshRow.hasTrack, false);
  assert.equal(freshRow.stepText, '进行中');

  assert.deepEqual(filterTicketRows(summary, 'waiting').map(row => row.ticket.id), ['t3']);
  assert.deepEqual(filterTicketRows(summary, 'doing').map(row => row.ticket.id), ['t1', 't2']);
  assert.deepEqual(summary.mains.map(item => [item.title, item.tickets.length]), [['商城改版', 2], ['订单提速', 1]]);
  assert.deepEqual(summary.projects.map(p => [p.key, p.count, p.done, p.open]), [
    ['team/商城前端', 3, 0, 3],
    ['team/订单服务', 2, 1, 1],
    ['out/会员小程序', 0, 0, 0],
  ]);
  assert.equal(parseTicketFocus('done'), 'done');
  assert.equal(parseTicketFocus('doing'), 'doing');
  assert.equal(parseTicketFocus('waiting'), 'waiting');
  assert.equal(parseTicketFocus('queued'), 'queued');
  assert.equal(parseTicketFocus('wait'), undefined);
  assert.equal(parseTicketFocus(undefined), undefined);
});

test('marks unreachable and old hubs without dropping healthy hubs', () => {
  const summary = buildTicketsSummary({
    filter: filterOf(),
    now: NOW,
    hubs,
    reads: {
      tickets: [
        sliceOf('team', '团队', { profile: 'team', people: { me: '你' }, projects: ['商城前端'], tickets: [], before: {} }),
        sliceOf('out', '外包', { profile: 'out', people: {}, projects: [], tickets: [], before: {}, issue: { reason: 'old' } }),
      ],
      work: { value: undefined, reading: false, refresh: () => {} },
    },
    waitingAsks: [],
  });

  assert.deepEqual(summary.missedHubs.map(h => [h.profile, h.kind]), [['out', 'old']]);
  const outProject = summary.projects.find(p => p.key === 'out/会员小程序')!;
  assert.equal(outProject.count, null);
});

test('distinguishes waiting for you from waiting for another owner, handles work.wait, attaches local work in team scope, and computes span boundaries', () => {
  const tickets: DashTicket[] = [
    { id: 'w-wait-local', slug: 'shop#10', title: '本地等确认', project: '商城前端', status: 'running', at: 'doing', created: NOW - 30 * HOUR, started: NOW - 29 * HOUR, moved: NOW - 26 * HOUR, owner: 'u_me', lane: 'develop', step: '写代码' },
    { id: 'w-wait-other', slug: 'shop#11', title: '等别人回答', project: '商城前端', status: 'needs_owner', at: 'waiting', created: NOW - 5 * HOUR, started: NOW - 4 * HOUR, moved: NOW - HOUR, reporter: 'u_me', owner: 'u_lin', lane: 'develop' },
    { id: 'w-teammate', slug: 'shop#12', title: '队友在做的票', project: '订单服务', status: 'running', at: 'doing', created: NOW - 4 * HOUR, started: NOW - 3 * HOUR, moved: NOW - HOUR, owner: 'u_lin', lane: 'develop', step: '审查' },
    { id: 'd-2h', slug: 'shop#13', title: '正好两小时', project: '商城前端', status: 'done', at: 'done', created: NOW - 5 * HOUR, started: NOW - 4 * HOUR, closed: NOW - 2 * HOUR, moved: NOW - 2 * HOUR, owner: 'u_me' },
    { id: 'd-4h', slug: 'shop#14', title: '四小时完成', project: '商城前端', status: 'done', at: 'done', created: NOW - 6 * HOUR, started: NOW - 5 * HOUR, closed: NOW - HOUR, moved: NOW - HOUR, owner: 'u_me' },
    { id: 'd-nostart', slug: 'shop#15', title: '手工关闭', project: '订单服务', status: 'done', at: 'done', created: NOW - 3 * HOUR, closed: NOW - HOUR, moved: NOW - HOUR, owner: 'u_me' },
  ];
  const work: TicketWork[] = [
    {
      hub: 'team', wi: 'w-wait-local', main: { session: 'm1', title: '商城改版' },
      steps: [{ name: '写代码', state: 'wait' }],
      wait: { what: '确认方案', at: NOW - 26 * HOUR },
      rounds: 1, returned: 0,
      sessions: [{ session: 's1', name: '写代码', harness: 'claude', at: NOW - 28 * HOUR, live: true }],
    },
  ];
  const people = { u_me: '你', u_lin: '林川' };

  const mine = buildTicketsSummary({
    filter: filterOf({ scope: 'mine' }),
    now: NOW,
    hubs,
    reads: {
      tickets: [sliceOf('team', '团队', { profile: 'team', people, projects: ['商城前端', '订单服务'], tickets, before: {} })],
      work: { value: { since: NOW - 10 * DAY, work }, reading: false, refresh: () => {} },
    },
    waitingAsks: [],
  });

  const localWait = mine.waiting.find(r => r.ticket.id === 'w-wait-local')!;
  assert.equal(localWait.effectiveAt, 'waiting');
  assert.equal(localWait.stepText, '等你答复');
  assert.equal(localWait.stepTone, 'wait');
  assert.equal(localWait.idleDays, 0);

  const otherWait = mine.waiting.find(r => r.ticket.id === 'w-wait-other')!;
  assert.equal(otherWait.stepText, '等林川');
  assert.equal(otherWait.stepTone, 'wait');

  assert.equal(mine.medianTookMs, 3 * HOUR);
  assert.deepEqual(mine.spanBuckets.map(b => [b.label, b.tickets.map(t => t.ticket.id)]), [
    ['0–2时', []],
    ['2–4时', ['d-2h']],
    ['4–8时', ['d-4h']],
    ['8–24时', []],
    ['1–2 天', []],
    ['2 天+', []],
  ]);

  const noStartOnly = buildTicketsSummary({
    filter: filterOf({ scope: 'mine' }),
    now: NOW,
    hubs,
    reads: {
      tickets: [sliceOf('team', '团队', { profile: 'team', people, projects: ['订单服务'], tickets: [tickets[5]!], before: {} })],
      work: { value: undefined, reading: false, refresh: () => {} },
    },
    waitingAsks: [],
  });
  assert.equal(noStartOnly.done.length, 1);
  assert.equal(noStartOnly.medianTookMs, null);

  const team = buildTicketsSummary({
    filter: filterOf({ scope: 'team', hub: 'team' }),
    now: NOW,
    hubs,
    reads: {
      tickets: [sliceOf('team', '团队', { profile: 'team', people, projects: ['商城前端', '订单服务'], tickets, before: {} })],
      work: { value: { since: NOW - 10 * DAY, work }, reading: false, refresh: () => {} },
    },
    waitingAsks: [],
  });
  const ownInTeam = team.waiting.find(r => r.ticket.id === 'w-wait-local')!;
  assert.equal(ownInTeam.hasTrack, true);
  assert.deepEqual(ownInTeam.agents, [{ name: '写代码', live: true }]);
  const mateInTeam = team.doing.find(r => r.ticket.id === 'w-teammate')!;
  assert.equal(mateInTeam.work, undefined);
  assert.equal(mateInTeam.hasTrack, false);
  assert.deepEqual(team.mains, []);

  const read = sliceOf('team', '团队', { profile: 'team', people, projects: ['商城前端'], tickets, before: {} });
  const unread = { profile: hubs[1]!.profile, name: hubs[1]!.name, builtin: hubs[1]!.builtin, reading: true, refresh: () => {} };
  const loadingOf = (scope: 'mine' | 'team', slices: HubTicketsSlice[]) => buildTicketsSummary({
    filter: filterOf(scope === 'team' ? { scope, hub: 'team' } : { scope }),
    now: NOW,
    hubs,
    reads: { tickets: slices, work: { value: undefined, reading: false, refresh: () => {} } },
    waitingAsks: [],
  }).loading;
  assert.equal(loadingOf('mine', [read, unread]), true);
  assert.equal(loadingOf('team', [read, unread]), false);
});

test('treats done tickets closed under 10s after claim as unrecorded start while keeping 10s and open tickets', () => {
  const tickets: DashTicket[] = [
    { id: 'd-fast', slug: 'shop#20', title: '补认领秒关', project: '商城前端', status: 'done', at: 'done', created: NOW - 4 * HOUR, started: NOW - 2 * HOUR, closed: NOW - 2 * HOUR + 100, moved: NOW - 2 * HOUR + 100, owner: 'me' },
    { id: 'd-2h', slug: 'shop#21', title: '正常两小时', project: '商城前端', status: 'done', at: 'done', created: NOW - 5 * HOUR, started: NOW - 3 * HOUR, closed: NOW - HOUR, moved: NOW - HOUR, owner: 'me' },
    { id: 'doing-fresh', slug: 'shop#22', title: '刚认领在做', project: '商城前端', status: 'running', at: 'doing', created: NOW - HOUR, started: NOW - 3_000, moved: NOW - 3_000, owner: 'me', lane: 'develop', step: '写代码' },
  ];
  const summary = buildTicketsSummary({
    filter: filterOf(),
    now: NOW,
    hubs,
    reads: {
      tickets: [sliceOf('team', '团队', { profile: 'team', people: { me: '你' }, projects: ['商城前端'], tickets, before: {} })],
      work: { value: undefined, reading: false, refresh: () => {} },
    },
    waitingAsks: [],
  });

  assert.equal(summary.done.length, 2);
  assert.equal(summary.medianTookMs, 2 * HOUR);
  assert.deepEqual(summary.spanBuckets.map(b => [b.label, b.tickets.map(t => t.ticket.id)]), [
    ['0–2时', []],
    ['2–4时', ['d-2h']],
    ['4–8时', []],
    ['8–24时', []],
    ['1–2 天', []],
    ['2 天+', []],
  ]);
  const measured = summary.spanBuckets.reduce((sum, b) => sum + b.tickets.length, 0);
  assert.equal(measured, 1);
  assert.equal(summary.noStartCount, 1);
  assert.deepEqual(summary.doing.map(r => r.ticket.id), ['doing-fresh']);

  const boundaryTickets: DashTicket[] = [
    { id: 'd-9999', slug: 'shop#23', title: '差一毫秒十秒', project: '商城前端', status: 'done', at: 'done', created: NOW - 2 * HOUR, started: NOW - HOUR, closed: NOW - HOUR + 9_999, moved: NOW - HOUR + 9_999, owner: 'me' },
    { id: 'd-10000', slug: 'shop#24', title: '正好十秒', project: '商城前端', status: 'done', at: 'done', created: NOW - 2 * HOUR, started: NOW - HOUR, closed: NOW - HOUR + 10_000, moved: NOW - HOUR + 10_000, owner: 'me' },
  ];
  const boundary = buildTicketsSummary({
    filter: filterOf(),
    now: NOW,
    hubs,
    reads: {
      tickets: [sliceOf('team', '团队', { profile: 'team', people: { me: '你' }, projects: ['商城前端'], tickets: boundaryTickets, before: {} })],
      work: { value: undefined, reading: false, refresh: () => {} },
    },
    waitingAsks: [],
  });

  assert.equal(boundary.medianTookMs, 10_000);
  assert.deepEqual(boundary.spanBuckets[0]!.tickets.map(t => t.ticket.id), ['d-10000']);
  assert.equal(boundary.noStartCount, 1);
});
