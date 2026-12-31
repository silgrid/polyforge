import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DashTicket, Node, RunState, TaskRun, TicketWork, TrailRow, Why } from '@polyforge/contract';
import {
  buildDashboardFixture,
  dashboardLinksReply,
  dashboardQuotaReply,
  dashboardRunsReply,
  dashboardTasksReply,
  dashboardTeamReply,
  dashboardTicketReply,
  dashboardTicketsReply,
  dashboardTurnsReply,
  dashboardWorkReply,
} from './dashboard-fixture.ts';

const allWhys: readonly Why[] = ['rate', 'quota', 'signin', 'timeout', 'other'];
const allRunStates: readonly RunState[] = ['running', 'awaiting', 'background', 'done', 'failed', 'stopped', 'broken'];
const allByKinds = ['user', 'timer', 'session'] as const;
const allTaskStates: readonly TaskRun['state'][] = ['running', 'waiting', 'done', 'failed', 'stopped', 'broken'];
const allTaskStepStates = ['next', 'now', 'done', 'failed'] as const;
const allNodeKinds: readonly Node['kind'][] = ['person', 'timer', 'session', 'agent'];
const allTicketAts: readonly DashTicket['at'][] = ['draft', 'queued', 'doing', 'waiting', 'done', 'canceled', 'failed'];
const allWorkStepStates = ['next', 'now', 'wait', 'done', 'failed'] as const;
const allTrailKinds: readonly TrailRow['kind'][] = ['filed', 'claimed', 'start', 'returned', 'wait', 'closed'];

test('dashboard fixture includes at least one row for every state and variant', () => {
  const fixture = buildDashboardFixture();
  const from = fixture.now - 30 * 86_400_000;
  const to = fixture.now;
  const before = from - 30 * 86_400_000;

  const runs = dashboardRunsReply(fixture, { from, to, before });
  assert.ok(runs.since !== undefined && runs.since > from);
  assert.deepEqual(new Set(runs.runs.map(r => r.state)), new Set(allRunStates));
  assert.deepEqual(new Set(runs.runs.map(r => r.by.kind)), new Set(allByKinds));
  assert.ok(runs.runs.some(r => r.gone === true));
  assert.ok(runs.runs.some(r => r.worked === undefined));
  assert.ok(runs.runs.some(r => r.agent === undefined));
  assert.ok(runs.runs.some(r => r.project === undefined));

  const runsForReview = dashboardRunsReply(fixture, { agent: 'review' });
  assert.ok(runsForReview.runs.some(r => r.at < from));
  assert.ok(runsForReview.runs.every(r => r.agent?.id === 'review'));

  const turns = dashboardTurnsReply(fixture, { from, to });
  assert.ok(turns.turns.length > 0);
  assert.ok(turns.runs.length > 0);
  assert.deepEqual(new Set(turns.turns.map(t => t.state)), new Set(allRunStates));

  const tasks = dashboardTasksReply(fixture, { from, to, before });
  assert.deepEqual(new Set(tasks.runs.map(t => t.kind)), new Set(['workflow', 'timer']));
  assert.deepEqual(new Set(tasks.runs.map(t => t.state)), new Set(allTaskStates));
  const taskStepStates = new Set(tasks.runs.flatMap(t => t.steps?.map(s => s.state) ?? []));
  assert.deepEqual(taskStepStates, new Set(allTaskStepStates));
  assert.ok(tasks.runs.some(t => (t.returned ?? 0) > 0));
  assert.ok(Object.values(tasks.recent).some(list => list.length > 0 && list.length <= 14));

  const observedWhys = new Set([
    ...runs.runs.map(r => r.why).filter((w): w is Why => w !== undefined),
    ...tasks.runs.map(t => t.why).filter((w): w is Why => w !== undefined),
  ]);
  assert.deepEqual(observedWhys, new Set(allWhys));

  const links = dashboardLinksReply(fixture, { from, to });
  assert.deepEqual(new Set(links.nodes.map(n => n.kind)), new Set(allNodeKinds));
  assert.ok(links.starts.some(s => s.live === true));
  assert.ok(links.letters.some(l => l.wi !== undefined));
  assert.ok(links.letters.some(l => l.wi === undefined));

  const teamTickets = dashboardTicketsReply(fixture, { profile: 'team', from, to, before, scope: 'team' });
  const mineTickets = dashboardTicketsReply(fixture, { profile: 'team', from, to, before, scope: 'mine' });
  assert.deepEqual(new Set(teamTickets.tickets.map(t => t.at)), new Set(allTicketAts));
  assert.ok(mineTickets.tickets.length > 0 && mineTickets.tickets.length < teamTickets.tickets.length);
  const idleHours = teamTickets.tickets.filter(t => t.at === 'doing').map(t => (fixture.now - t.moved) / 3_600_000);
  assert.ok(idleHours.some(h => h > 24));
  assert.ok(idleHours.some(h => h > 1 && h < 24));

  const work = dashboardWorkReply(fixture, { from, to });
  const workStepStates = new Set(work.work.flatMap((w: TicketWork) => w.steps?.map(s => s.state) ?? []));
  assert.deepEqual(workStepStates, new Set(allWorkStepStates));
  assert.ok(work.work.some(w => w.main !== undefined && w.steps === undefined));
  assert.ok(work.work.some(w => w.returned > 0 && w.rounds >= 2));

  const trailKinds = new Set<TrailRow['kind']>();
  let hasPruned = false;
  for (const ticket of teamTickets.tickets) {
    const reply = dashboardTicketReply(fixture, { hub: 'team', wi: ticket.id });
    for (const row of reply.rows) trailKinds.add(row.kind);
    if (reply.pruned) hasPruned = true;
  }
  assert.deepEqual(trailKinds, new Set(allTrailKinds));
  assert.ok(hasPruned);

  const team = dashboardTeamReply(fixture, { profile: 'team', from, to });
  assert.ok(team.people.some(p => p.since !== undefined && p.busy !== undefined));
  assert.ok(team.people.some(p => p.since === undefined));
  assert.ok(team.people.some(p => p.busy === undefined));
  assert.ok(team.starts.length > 0);
  assert.ok(team.letters.length > 0);

  const quota = dashboardQuotaReply(fixture);
  assert.ok(quota.accounts.length >= 4);
  assert.ok(quota.accounts.some(a => a.quota?.status === 'ok'));
  assert.ok(quota.accounts.some(a => a.quota?.status === 'unavailable'));
  assert.ok(quota.accounts.some(a => a.quota?.status === 'failed'));
});

test('dashboard fixture supports trouble alerts, unavailable hub and old hub responses', () => {
  const calm = buildDashboardFixture();
  const trouble = buildDashboardFixture({ lowQuota: true, failingTimer: true, downHub: 'out', oldHub: 'team' });

  const calmMinLeft = Math.min(
    ...dashboardQuotaReply(calm).accounts
      .flatMap(a => a.quota?.meters ?? [])
      .map(m => (m.type === 'limit' && m.usedPercent !== undefined ? 100 - m.usedPercent : 100)),
  );
  const troubleMinLeft = Math.min(
    ...dashboardQuotaReply(trouble).accounts
      .flatMap(a => a.quota?.meters ?? [])
      .map(m => (m.type === 'limit' && m.usedPercent !== undefined ? 100 - m.usedPercent : 100)),
  );
  assert.ok(calmMinLeft > 10);
  assert.ok(troubleMinLeft < 10);

  const troubleTasks = dashboardTasksReply(trouble, { from: trouble.now - 7 * 86_400_000, to: trouble.now });
  const recentDuty = troubleTasks.recent['duty'] ?? [];
  assert.ok(recentDuty.length >= 3);
  assert.deepEqual(recentDuty.slice(0, 3).map(r => r.state), ['failed', 'failed', 'failed']);

  const downTickets = dashboardTicketsReply(trouble, { profile: 'out', from: trouble.now - 7 * 86_400_000, to: trouble.now, scope: 'mine' });
  assert.equal(downTickets.issue?.reason, 'unavailable');
  const oldTickets = dashboardTicketsReply(trouble, { profile: 'team', from: trouble.now - 7 * 86_400_000, to: trouble.now, scope: 'team' });
  assert.equal(oldTickets.issue?.reason, 'old');
  const oldTeam = dashboardTeamReply(trouble, { profile: 'team', from: trouble.now - 7 * 86_400_000, to: trouble.now });
  assert.equal(oldTeam.issue?.reason, 'old');
});
