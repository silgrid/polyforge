import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PfRefusal } from '@polyforge/contract/host';
import { createDashboardTickets, type TicketsSource } from '../src/dashboard/tickets.ts';

const from = Date.UTC(2026, 11, 24, 0, 0, 0);
const to = Date.UTC(2026, 11, 31, 0, 0, 0);
const before = Date.UTC(2026, 11, 17, 0, 0, 0);

const serving = { profiles: [{ profile: 'team', state: 'serving' }] };

test('maps statuses, local waits, moved timestamp, and passes scope params', async () => {
  const calls: Record<string, string>[] = [];
  const source: TicketsSource = {
    registry: async () => serving,
    waiting: () => new Set(['wi_run_wait']),
    workItems: async (_at, params) => {
      calls.push(params);
      return {
        me: 'u1',
        people: { u1: 'Alice', u2: 'Bob' },
        projects: ['alpha', 'beta'],
        before: { alpha: 3 },
        items: [
          {
            id: 'wi_draft', slug: 'alpha#1', goal: 'Draft', project: 'alpha', status: 'draft',
            created_at: '2026-12-25T00:00:00Z', updated_at: '2026-12-25T01:00:00Z', reporter: 'u1',
          },
          {
            id: 'wi_ready', slug: 'alpha#2', goal: 'Queued', project: 'alpha', status: 'ready',
            created_at: '2026-12-25T00:00:00Z', updated_at: '2026-12-25T02:00:00Z', reporter: 'u1',
          },
          {
            id: 'wi_run', slug: 'alpha#3', goal: 'Doing', project: 'alpha', status: 'running',
            created_at: '2026-12-25T00:00:00Z', updated_at: '2026-12-25T02:00:00Z',
            started_at: '2026-12-25T00:30:00Z', last_event_at: '2026-12-25T04:00:00Z',
            reporter: 'u1', assignee: 'u2', bundle_name: 'develop', step: 'review',
          },
          {
            id: 'wi_run_wait', slug: 'alpha#4', goal: 'Asking locally', project: 'alpha', status: 'running',
            created_at: '2026-12-25T00:00:00Z', updated_at: '2026-12-25T03:00:00Z', reporter: 'u1',
          },
          {
            id: 'wi_parked', slug: 'alpha#5', goal: 'Parked', project: 'alpha', status: 'parked',
            created_at: '2026-12-25T00:00:00Z', updated_at: '2026-12-25T03:00:00Z', reporter: 'u1',
          },
          {
            id: 'wi_needs', slug: 'alpha#6', goal: 'Needs owner', project: 'alpha', status: 'needs_owner',
            created_at: '2026-12-25T00:00:00Z', updated_at: '2026-12-25T03:00:00Z', reporter: 'u1',
          },
          {
            id: 'wi_paused', slug: 'alpha#7', goal: 'Paused', project: 'alpha', status: 'paused',
            created_at: '2026-12-25T00:00:00Z', updated_at: '2026-12-25T03:00:00Z', reporter: 'u1',
          },
          {
            id: 'wi_wrap', slug: 'alpha#8', goal: 'Wrapping', project: 'alpha', status: 'wrapping',
            created_at: '2026-12-25T00:00:00Z', updated_at: '2026-12-25T03:00:00Z', reporter: 'u1',
          },
          {
            id: 'wi_done', slug: 'beta#1', goal: 'Done', project: 'beta', status: 'done',
            created_at: '2026-12-20T00:00:00Z', updated_at: '2026-12-26T00:00:00Z',
            started_at: '2026-12-21T00:00:00Z', closed_at: '2026-12-26T00:00:00Z', reporter: 'u2', assignee: 'u2',
          },
          {
            id: 'wi_cancel', slug: 'beta#2', goal: 'Canceled', project: 'beta', status: 'canceled',
            created_at: '2026-12-25T00:00:00Z', updated_at: '2026-12-26T00:00:00Z',
            closed_at: '2026-12-26T00:00:00Z', reporter: 'u2',
          },
          {
            id: 'wi_fail', slug: 'beta#3', goal: 'Failed', project: 'beta', status: 'failed',
            created_at: '2026-12-25T00:00:00Z', updated_at: '2026-12-26T00:00:00Z',
            closed_at: '2026-12-26T00:00:00Z', reporter: 'u2',
          },
        ],
      };
    },
  };

  let clock = to;
  const read = createDashboardTickets({ source, cwd: '/ws', now: () => clock });
  const reply = await read({ profile: 'team', from, to, before, scope: 'mine' });

  assert.equal(reply.profile, 'team');
  assert.deepEqual(reply.people, { u1: 'Alice', u2: 'Bob' });
  assert.deepEqual(reply.projects, ['alpha', 'beta']);
  assert.deepEqual(reply.before, { alpha: 3 });
  assert.deepEqual(
    reply.tickets.map(t => [t.id, t.at]),
    [
      ['wi_draft', 'draft'],
      ['wi_ready', 'queued'],
      ['wi_run', 'doing'],
      ['wi_run_wait', 'waiting'],
      ['wi_parked', 'waiting'],
      ['wi_needs', 'waiting'],
      ['wi_paused', 'waiting'],
      ['wi_wrap', 'doing'],
      ['wi_done', 'done'],
      ['wi_cancel', 'canceled'],
      ['wi_fail', 'failed'],
    ],
  );
  const running = reply.tickets.find(t => t.id === 'wi_run')!;
  assert.equal(running.moved, Date.parse('2026-12-25T04:00:00Z'));
  assert.equal(running.started, Date.parse('2026-12-25T00:30:00Z'));
  assert.equal(running.lane, 'develop');
  assert.equal(running.step, 'review');
  assert.equal(running.owner, 'u2');
  assert.deepEqual(calls, [{
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    before: new Date(before).toISOString(),
    mine: 'any',
  }]);

  await read({ profile: 'team', from, to, before, scope: 'mine' });
  assert.equal(calls.length, 1);

  await read({ profile: 'team', from, to, scope: 'team' });
  assert.deepEqual(calls[1], {
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
  });
});

test('old AIHub 404 and 405 report reason old; keyRejected and inactive report DashboardIssue', async () => {
  for (const code of ['HTTP-404', 'HTTP-405']) {
    const read = createDashboardTickets({
      cwd: '/ws',
      source: {
        registry: async () => serving,
        workItems: async () => new PfRefusal('dashboard work-items', { code, detail: 'not found', declined: true }),
      },
    });
    const reply = await read({ profile: 'team', from, to, scope: 'mine' });
    assert.deepEqual(reply.issue, { reason: 'old' });
    assert.deepEqual(reply.tickets, []);
  }

  const rejected = createDashboardTickets({
    cwd: '/ws',
    source: {
      registry: async () => serving,
      workItems: async () => new PfRefusal('dashboard work-items', { code: 'AUTH-401', detail: 'bad key', declined: true }),
    },
  });
  const rejReply = await rejected({ profile: 'team', from, to, scope: 'mine' });
  assert.equal(rejReply.issue?.reason, 'keyRejected');

  const inactive = createDashboardTickets({
    cwd: '/ws',
    source: {
      registry: async () => ({ profiles: [{ profile: 'team', state: 'pending' }] }),
      workItems: async () => { throw new Error('should not call'); },
    },
  });
  const inReply = await inactive({ profile: 'team', from, to, scope: 'mine' });
  assert.equal(inReply.issue?.reason, 'inactive');

  let attempts = 0;
  const flaky = createDashboardTickets({
    cwd: '/ws',
    source: {
      registry: async () => serving,
      workItems: async () => {
        attempts++;
        if (attempts === 1) return new PfRefusal('dashboard work-items', { code: 'HTTP-503', detail: 'down', declined: false });
        return { me: 'u1', people: {}, projects: ['alpha'], items: [], before: {} };
      },
    },
  });
  const downReply = await flaky({ profile: 'team', from, to, scope: 'mine' });
  assert.equal(downReply.issue?.reason, 'unavailable');
  const recovered = await flaky({ profile: 'team', from, to, scope: 'mine' });
  assert.equal(recovered.issue, undefined);
  assert.deepEqual(recovered.projects, ['alpha']);
  assert.equal(attempts, 2);
});
