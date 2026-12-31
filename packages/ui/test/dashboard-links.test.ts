import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LinksReply, TeamReply, TicketWork } from '@polyforge/contract';
import type { DashboardFilter, HubTicketsSlice } from '../src/workitem/dashboard/board.ts';
import { layoutGraph } from '../src/workitem/dashboard/graph/layout.ts';
import {
  buildMineLinks,
  buildRoundStats,
  buildTeamLinks,
  buildTraffic,
  edgeStarts,
  nodeConnections,
  topPairs,
} from '../src/workitem/dashboard/pages/links-data.ts';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const NOW = new Date(2026, 11, 31, 14, 0, 0, 0).getTime();

test('buildMineLinks filters starts and letters by project and counts unprojected starts', () => {
  const reply: LinksReply = {
    nodes: [
      { id: 's:m1', kind: 'session', name: '商城改版', harness: 'claude' },
      { id: 's:m2', kind: 'session', name: '订单提速', harness: 'claude' },
      { id: 'p:me', kind: 'person', name: '你' },
      { id: 'a:code', kind: 'agent', name: '写代码', harness: 'claude' },
      { id: 'a:dig', kind: 'agent', name: '排查问题', harness: 'pi' },
    ],
    starts: [
      { from: 's:m1', to: 'a:code', session: 'r1', at: NOW - HOUR, project: 'team/商城前端', live: true },
      { from: 's:m2', to: 'a:code', session: 'r2', at: NOW - 2 * HOUR, project: 'team/订单服务' },
      { from: 'p:me', to: 'a:dig', session: 'r3', at: NOW - 3 * HOUR },
    ],
    letters: [
      { from: 's:m1', to: 's:m2', at: NOW - 30 * 60_000, session: 'm1', project: 'team/商城前端', wi: 'wi_1' },
      { from: 's:m2', to: 's:m1', at: NOW - 90 * 60_000, session: 'm2', project: 'team/订单服务' },
    ],
  };

  const all = buildMineLinks(reply, '');
  assert.equal(all.starts.length, 3);
  assert.deepEqual(all.data.starts.filter(start => start.to.startsWith('s:')).map(start => [start.from, start.to]), [
    ['p:me', 's:m1'],
    ['p:me', 's:m2'],
  ]);
  assert.equal(all.letters.length, 2);
  assert.equal(all.unscopedStarts, 0);

  const layout = layoutGraph(all.data, { width: 760 });
  const byId = new Map(layout.nodes.map(node => [node.id, node]));
  assert.equal(byId.get('p:me')?.count, 3);
  assert.equal(byId.get('p:me')?.live, 1);
  assert.equal(byId.get('s:m1')?.count, 1);
  assert.equal(byId.get('s:m1')?.live, 1);
  assert.equal(byId.get('a:code')?.count, 2);
  assert.equal(byId.get('a:code')?.live, 1);
  const meToM1 = layout.edges.find(edge => edge.id === 'start|p:me|s:m1')!;
  assert.deepEqual(
    edgeStarts(meToM1, all.starts, byId).map(start => [start.from, start.to, start.session]),
    [['s:m1', 'a:code', 'r1']],
  );

  const byHub = buildMineLinks(reply, 'hub:team');
  assert.equal(byHub.starts.length, 2);
  assert.equal(byHub.letters.length, 2);
  assert.equal(byHub.unscopedStarts, 1);

  const byProject = buildMineLinks(reply, 'team/商城前端');
  assert.equal(byProject.starts.length, 1);
  assert.equal(byProject.letters.length, 1);
  assert.equal(byProject.unscopedStarts, 1);
});

test('buildTeamLinks expands counts, keeps letters unfiltered across projects, and computes earliest since', () => {
  const sinceA = new Date(2026, 11, 29, 0, 0, 0, 0).getTime();
  const sinceB = new Date(2026, 11, 31, 0, 0, 0, 0).getTime();
  const reply: TeamReply = {
    people: [
      { id: 'me', name: '你', since: sinceA, busy: 2 },
      { id: 'lin', name: '林川', since: sinceB, busy: 1 },
      { id: 'yuan', name: '阿远' },
    ],
    nodes: [
      { id: 'p:me', kind: 'person', name: '你' },
      { id: 'p:lin', kind: 'person', name: '林川' },
      { id: 's:pub', kind: 'session', name: '商城改版', harness: 'claude' },
      { id: 's:priv', kind: 'session', name: '没公开的会话' },
      { id: 'a:code', kind: 'agent', name: '写代码', harness: 'claude' },
    ],
    starts: [
      { at: NOW - HOUR, person: 'me', from: 's:pub', to: 'a:code', project: '商城前端', count: 4 },
      { at: NOW - 2 * HOUR, person: 'lin', from: 's:priv', to: 'a:code', project: '移动端', count: 2 },
      { at: NOW - 3 * HOUR, person: 'me', from: 'p:me', to: 'a:code', count: 1 },
    ],
    letters: [
      { at: NOW - 30 * 60_000, a: 'me', b: 'lin', count: 3 },
    ],
  };

  const all = buildTeamLinks(reply, 'team', '');
  assert.equal(all.startCount, 7);
  assert.equal(all.letterCount, 3);
  assert.equal(all.since, sinceA);
  assert.equal(all.unscopedStarts, 0);
  assert.equal(all.unrecorded.has('p:yuan'), true);
  assert.equal(all.unrecorded.has('p:me'), false);

  const layout = layoutGraph(all.data, { width: 760 });
  const byId = new Map(layout.nodes.map(node => [node.id, node]));
  assert.equal(byId.get('p:me')?.count, 5);
  assert.equal(byId.get('s:pub')?.count, 4);
  assert.equal(byId.get('a:code')?.count, 7);
  const pubCode = layout.edges.find(edge => edge.id === 'start|s:pub|a:code')!;
  assert.equal(pubCode.count, 4);
  assert.equal(pubCode.starts.length, 1);
  assert.equal(pubCode.starts[0]?.count, 4);

  const pairs = topPairs(layout, byId);
  assert.deepEqual(pairs.map(edge => [edge.from, edge.to, edge.count]), [
    ['s:pub', 'a:code', 4],
    ['s:priv', 'a:code', 2],
    ['p:me', 'a:code', 1],
  ]);

  const linConn = nodeConnections(layout, byId.get('p:lin')!);
  assert.equal(linConn.startCount, 2);
  assert.equal(linConn.letterCount, 3);

  const scoped = buildTeamLinks(reply, 'team', 'team/商城前端');
  assert.equal(scoped.startCount, 4);
  assert.equal(scoped.letterCount, 3);
  assert.equal(scoped.unscopedStarts, 1);
});

test('buildRoundStats buckets done tickets with recorded rounds, tracks unrecorded ones, and ranks top 5 back-and-forth tickets', () => {
  const filter: DashboardFilter = {
    range: '7d',
    from: NOW - 6 * DAY,
    to: NOW,
    before: NOW - 13 * DAY,
    beforeTo: NOW - 6 * DAY,
    project: '',
    scope: 'mine',
  };
  const slice: HubTicketsSlice = {
    profile: 'team',
    name: '团队',
    builtin: false,
    reading: false,
    refresh: () => {},
    value: {
      profile: 'team',
      people: { me: '你' },
      projects: ['商城前端', '订单服务'],
      before: {},
      tickets: [
        { id: 'w1', slug: '商城前端#1', title: '一轮做完', project: '商城前端', status: 'done', at: 'done', created: NOW - 3 * DAY, started: NOW - 3 * DAY, closed: NOW - 2 * DAY, moved: NOW - 2 * DAY },
        { id: 'w2', slug: '商城前端#2', title: '五轮做完', project: '商城前端', status: 'done', at: 'done', created: NOW - 3 * DAY, started: NOW - 3 * DAY, closed: NOW - DAY, moved: NOW - DAY },
        { id: 'w3', slug: '商城前端#3', title: '没记轮数', project: '商城前端', status: 'done', at: 'done', created: NOW - 2 * DAY, started: NOW - 2 * DAY, closed: NOW - DAY, moved: NOW - DAY },
        { id: 'w4', slug: '订单服务#4', title: '三轮在做', project: '订单服务', status: 'running', at: 'doing', created: NOW - DAY, started: NOW - DAY, moved: NOW - HOUR },
        { id: 'w5', slug: '订单服务#5', title: '一轮在做', project: '订单服务', status: 'running', at: 'doing', created: NOW - DAY, started: NOW - DAY, moved: NOW - HOUR },
      ],
    },
  };
  const work: TicketWork[] = [
    { hub: 'team', wi: 'w1', rounds: 1, returned: 0, sessions: [] },
    { hub: 'team', wi: 'w2', rounds: 5, returned: 2, sessions: [] },
    { hub: 'team', wi: 'w4', rounds: 3, returned: 1, sessions: [] },
    { hub: 'team', wi: 'w5', rounds: 1, returned: 0, sessions: [] },
  ];

  const stats = buildRoundStats([slice], work, filter);
  assert.equal(stats.recordedCount, 2);
  assert.equal(stats.unrecordedDone, 1);
  assert.equal(stats.average, 3);
  assert.deepEqual(stats.buckets.map(item => [item.label, item.tickets.length]), [
    ['1 轮', 1],
    ['2 轮', 0],
    ['3 轮', 0],
    ['4 轮+', 1],
  ]);
  assert.deepEqual(stats.topBack.map(entry => entry.ticket.id), ['w2', 'w4']);
});

test('buildTraffic marks team buckets before since as null instead of zero', () => {
  const since = new Date(2026, 11, 29, 0, 0, 0, 0).getTime();
  const traffic = buildTraffic(
    '7d',
    NOW,
    true,
    { starts: [], letters: [] },
    {
      since,
      starts: [{ at: NOW - HOUR, person: 'me', from: 'p:me', to: 'a:code', count: 5 }],
      letters: [{ at: NOW - 5 * DAY, a: 'me', b: 'lin', count: 2 }],
    },
  );
  assert.equal(traffic.buckets.length, 7);
  assert.deepEqual(traffic.series[0]!.values, [null, null, null, null, 0, 0, 5]);
  assert.deepEqual(traffic.series[1]!.values, [0, 2, 0, 0, 0, 0, 0]);
});

test('nodeConnections for a person excludes letters between directly dispatched agents', () => {
  const layout = layoutGraph({
    nodes: [
      { id: 'p:me', kind: 'person', name: '你' },
      { id: 'a:dig', kind: 'agent', name: '排查问题' },
      { id: 'a:code', kind: 'agent', name: '写代码' },
    ],
    starts: [{ from: 'p:me', to: 'a:dig', session: 'r1', at: NOW - HOUR }],
    letters: [{ from: 'a:dig', to: 'a:code', session: 'r1', at: NOW - 30 * 60_000 }],
  }, { width: 760 });
  const me = layout.nodes.find(node => node.id === 'p:me')!;
  const conn = nodeConnections(layout, me);
  assert.equal(conn.startCount, 1);
  assert.equal(conn.letterCount, 0);
});
