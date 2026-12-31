import assert from 'node:assert/strict';
import { test } from 'node:test';
import { api, decode, marshal } from '../src/contract/index.ts';
import type {
  AgentRun, By, DashTicket, Letter, LinksReply, Node, QuotaReply, QuotaRow, RunsReply, RunState,
  Start, TaskRun, TasksReply, TeamLetter, TeamReply, TeamStart, TicketsReply, TicketWork,
  TrailReply, TrailRow, TurnRow, TurnsReply, Why, WorkReply,
} from '../src/index.ts';

test('AgentRow marshals and unmarshals the start metadata fields', () => {
  const row: api.AgentRow = {
    id: 'sess-1',
    projects: ['polyforge'],
    last_active_at: '2026-12-31T08:00:00Z',
    started_at: '2026-12-31T07:00:00Z',
    starter: 'agent:main-1',
    agent: '代码审查',
    project: 'polyforge',
  };
  const encoded = marshal(api.AgentRow, row);
  assert.deepEqual(decode(api.AgentRow, encoded), row);
});

test('AIHub dashboard wire types round-trip with Go JSON layout', () => {
  const workItems: api.DashboardWorkItems = {
    people: { u1: '林川' },
    projects: ['polyforge'],
    items: [{
      id: 'wi_1',
      slug: 'polyforge#1',
      goal: '重新设计大盘',
      project: 'polyforge',
      status: 'running',
      created_at: '2026-12-30T08:00:00Z',
      updated_at: '2026-12-31T09:00:00Z',
      started_at: '2026-12-30T09:00:00Z',
      last_event_at: '2026-12-31T09:30:00Z',
      reporter: 'u1',
      assignee: 'u1',
      bundle_name: 'develop',
      step: 'review',
    }],
    before: { polyforge: 4 },
  };
  assert.deepEqual(decode(api.DashboardWorkItems, marshal(api.DashboardWorkItems, workItems)), workItems);

  const links: api.DashboardLinks = {
    people: [
      { id: 'u1', name: '林川', since: '2026-12-20T00:00:00Z', busy: 0 },
      { id: 'u2', name: '小禾' },
    ],
    nodes: [{ id: 'p:u1', kind: 'person', name: '林川' }],
    starts: [{ at: '2026-12-31T08:00:00Z', person: 'u1', from: 'p:u1', to: 'a:review', project: 'polyforge', count: 3 }],
    letters: [{ at: '2026-12-31T08:15:00Z', a: 'u1', b: 'u2', count: 2 }],
  };
  const encodedLinks = marshal(api.DashboardLinks, links);
  assert.match(encodedLinks, /"busy":0/);
  assert.deepEqual(decode(api.DashboardLinks, encodedLinks), links);
});

test('dashboard reply contract types accept exact planned shapes', () => {
  const why: Why = 'rate';
  const state: RunState = 'running';
  const by: By = { kind: 'session', session: 's0', title: '主会话' };
  const run: AgentRun = {
    session: 's1', title: '审查', agent: { id: 'review', name: '代码审查' }, harness: 'codex', model: 'gpt-5',
    project: 'polyforge', workspace: 'ws1', by, at: 1000, last: 2000, worked: 1000, state, why, gone: true,
  };
  const runs: RunsReply = { since: 500, runs: [run], before: { polyforge: 2 } };
  const turn: TurnRow = { session: 's1', at: 1000, end: 2000, state: 'done' };
  const turns: TurnsReply = { since: 500, runs: [run], turns: [turn] };
  const quotaRow: QuotaRow = { harness: 'claude', account: 'work', name: '工作号' };
  const quota: QuotaReply = { accounts: [quotaRow] };
  const task: TaskRun = {
    id: 't1', kind: 'workflow', def: 'night', name: '夜间回归', project: 'polyforge', at: 1000, end: 2000,
    state: 'done', returned: 1, steps: [{ name: '跑检查', at: 1000, end: 2000, state: 'done' }], session: 's2',
  };
  const tasks: TasksReply = { since: 500, runs: [task], recent: { night: [task] }, before: { polyforge: 1 } };
  const node: Node = { id: 'n1', kind: 'agent', name: '代码审查', harness: 'codex' };
  const start: Start = { from: 'n0', to: 'n1', session: 's1', at: 1000, project: 'polyforge', live: true };
  const letter: Letter = { from: 'n0', to: 'n1', at: 1500, session: 's1', project: 'polyforge', wi: 'wi_1' };
  const links: LinksReply = { nodes: [node], starts: [start], letters: [letter] };
  const ticket: DashTicket = {
    id: 'wi_1', slug: 'polyforge#1', title: '标题', project: 'polyforge', status: 'running', at: 'doing',
    created: 1000, started: 1100, moved: 1200, reporter: 'u1', owner: 'u1', lane: 'develop', step: 'review',
  };
  const tickets: TicketsReply = {
    profile: 'team', people: { u1: '林川' }, projects: ['polyforge'], tickets: [ticket],
    before: { polyforge: 1 }, issue: { reason: 'old' },
  };
  const workItem: TicketWork = {
    hub: 'team', wi: 'wi_1', main: { session: 's0', title: '主会话' },
    steps: [{ name: '审查', state: 'now' }], wait: { what: '等确认', at: 1200 }, moved: 1200, rounds: 2, returned: 1,
    sessions: [{ session: 's1', name: '代码审查', harness: 'codex', step: '审查', live: true }],
  };
  const work: WorkReply = { since: 500, work: [workItem] };
  const trailRow: TrailRow = {
    at: 1000, end: 1100, kind: 'start', from: '主会话', to: '代码审查', session: 's1',
    harness: 'codex', step: '审查', round: 1, state: 'done', text: '意见',
  };
  const trail: TrailReply = { rows: [trailRow], pruned: true };
  const teamStart: TeamStart = { at: 1000, person: 'u1', from: 'p:u1', to: 'a:review', project: 'polyforge', count: 2 };
  const teamLetter: TeamLetter = { at: 1000, a: 'u1', b: 'u2', count: 3 };
  const team: TeamReply = {
    people: [{ id: 'u1', name: '林川', since: 500, busy: 1 }],
    nodes: [node], starts: [teamStart], letters: [teamLetter], issue: { reason: 'old' },
  };

  assert.equal(runs.runs.length, 1);
  assert.equal(turns.turns.length, 1);
  assert.equal(quota.accounts.length, 1);
  assert.equal(tasks.runs.length, 1);
  assert.equal(links.starts.length, 1);
  assert.equal(tickets.tickets.length, 1);
  assert.equal(work.work.length, 1);
  assert.equal(trail.rows.length, 1);
  assert.equal(team.starts.length, 1);
});
