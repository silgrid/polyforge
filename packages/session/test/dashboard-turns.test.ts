import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { HarnessAccounts, HarnessQuota } from '@polyforge/contract';
import {
  SessionStore,
  dashboardQuota,
  dashboardTimers,
  dashboardTurns,
  type Harness,
  type Session,
} from '@polyforge/session/host';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 31, 12, 0, 0);

function openFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pf-dash-turns-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const cwd = join(root, 'ws-shop');
  mkdirSync(cwd, { recursive: true });
  const store = new SessionStore(state);

  function setCreatedAt(session: Session, createdAt: number) {
    session.createdAt = createdAt;
    writeFileSync(join(state, 'sessions', session.id, 'meta.json'), JSON.stringify(session), { mode: 0o600 });
  }

  function writeTurnRow(row: { at: number } & Record<string, unknown>) {
    const dir = join(state, 'turns');
    mkdirSync(dir, { recursive: true });
    const month = new Date(row.at).toISOString().slice(0, 7);
    appendFileSync(join(dir, `${month}.jsonl`), `${JSON.stringify(row)}\n`, { mode: 0o600 });
  }

  function addTurn(input: {
    turn: string;
    session: string;
    harness: Harness;
    at: number;
    end?: number;
    openedBy?: 'user' | 'letter' | 'workflow' | 'timer' | 'own';
    how?: 'done' | 'failed' | 'stopped' | 'closed';
    reason?: 'rate' | 'quota' | 'signin' | 'timeout' | 'other';
    agent?: string;
    project?: string;
    timer?: string;
  }) {
    writeTurnRow({
      turn: input.turn,
      at: input.at,
      session: input.session,
      harness: input.harness,
      openedBy: input.openedBy ?? 'user',
      ...(input.agent ? { agent: input.agent } : {}),
      ...(input.project ? { project: input.project } : {}),
      ...(input.timer ? { timer: input.timer } : {}),
    });
    if (input.end !== undefined && input.how) {
      writeTurnRow({
        turn: input.turn,
        at: input.end,
        how: input.how,
        ...(input.reason ? { reason: input.reason } : {}),
      });
    }
  }

  return { state, cwd, store, setCreatedAt, addTurn };
}

test('dashboardTurns reports agent-run turns mapped to chain tail, separates live from broken, and includes overnight running runs', t => {
  const f = openFixture(t);

  const main = f.store.create('claude', f.cwd);
  f.setCreatedAt(main, NOW - 2 * HOUR);
  f.addTurn({ turn: 'main-1', session: main.id, harness: 'claude', at: NOW - 90 * MIN, end: NOW - 85 * MIN, how: 'done' });

  const overnight = f.store.create('claude', f.cwd, {
    agent: { id: 'coder', name: '写代码', project: 'team/shop', prompt: '' },
  });
  f.setCreatedAt(overnight, NOW - 20 * HOUR);
  f.addTurn({ turn: 'ov-1', session: overnight.id, harness: 'claude', at: NOW - 19 * HOUR, end: NOW - 18 * HOUR, how: 'done', agent: 'coder', project: 'team/shop' });
  f.addTurn({ turn: 'ov-2', session: overnight.id, harness: 'claude', at: NOW - 2 * HOUR, agent: 'coder', project: 'team/shop' });

  const oldBroken = f.store.create('pi', f.cwd, {
    agent: { id: 'coder', name: '写代码', prompt: '' },
  });
  f.setCreatedAt(oldBroken, NOW - 2 * DAY);
  f.addTurn({ turn: 'old-brk', session: oldBroken.id, harness: 'pi', at: NOW - 2 * DAY + MIN, agent: 'coder' });

  const chainHead = f.store.create('claude', f.cwd, {
    agent: { id: 'review', name: '代码审查', prompt: '' },
  });
  const chainTail = f.store.create('codex', f.cwd, {
    agent: { id: 'review', name: '代码审查', prompt: '' },
  });
  f.setCreatedAt(chainHead, NOW - 5 * HOUR);
  f.setCreatedAt(chainTail, NOW - 4 * HOUR);
  f.store.update(chainHead, { archived: true, handedTo: chainTail.id });
  f.store.update(chainTail, { continues: chainHead.id });
  f.addTurn({ turn: 'ch-1', session: chainHead.id, harness: 'claude', at: NOW - 4 * HOUR - 30 * MIN, end: NOW - 4 * HOUR - 20 * MIN, how: 'stopped', agent: 'review' });
  f.addTurn({ turn: 'ch-2', session: chainTail.id, harness: 'codex', at: NOW - 3 * HOUR, end: NOW - 170 * MIN, how: 'closed', agent: 'review' });
  f.addTurn({ turn: 'ch-3', session: chainTail.id, harness: 'codex', at: NOW - 160 * MIN, end: NOW - 155 * MIN, how: 'failed', reason: 'rate', agent: 'review' });
  f.addTurn({ turn: 'ch-4', session: chainTail.id, harness: 'codex', at: NOW - 100 * MIN, agent: 'review' });

  const reply = dashboardTurns(
    {
      state: f.state,
      store: f.store,
      now: () => NOW,
      liveState: id => (id === overnight.id ? 'running' : undefined),
    },
    { from: NOW - 6 * HOUR, to: NOW },
  );

  assert.equal(reply.since, NOW - 2 * DAY + MIN);
  assert.equal(reply.turns.some(row => row.session === main.id), false);
  assert.equal(reply.turns.some(row => row.session === oldBroken.id), false);

  assert.deepEqual(
    reply.turns.map(row => ({ session: row.session, state: row.state, why: row.why, hasEnd: row.end !== undefined })),
    [
      { session: chainTail.id, state: 'stopped', why: undefined, hasEnd: true },
      { session: chainTail.id, state: 'stopped', why: undefined, hasEnd: true },
      { session: chainTail.id, state: 'failed', why: 'rate', hasEnd: true },
      { session: overnight.id, state: 'running', why: undefined, hasEnd: false },
      { session: chainTail.id, state: 'broken', why: undefined, hasEnd: false },
    ],
  );
  assert.deepEqual(
    new Set(reply.runs.map(row => row.session)),
    new Set([overnight.id, chainTail.id]),
  );
  const ovRun = reply.runs.find(row => row.session === overnight.id)!;
  assert.equal(ovRun.state, 'running');
  assert.equal(ovRun.worked, 3 * HOUR);
});

test('dashboardTimers returns timer runs in range, caps recent at 14 per timer, and counts previous window', t => {
  const f = openFixture(t);
  const duty = f.store.create('claude', f.cwd, {
    agent: { id: 'duty', name: '值班看护', project: 'team/ops', prompt: '' },
    timer: 't-duty',
  });
  f.setCreatedAt(duty, NOW - 20 * DAY);

  for (let i = 0; i < 16; i++) {
    const at = NOW - (i + 1) * HOUR;
    const failed = i < 3;
    f.addTurn({
      turn: `timer-${i}`,
      session: duty.id,
      harness: 'claude',
      at,
      end: at + 5 * MIN,
      openedBy: 'timer',
      timer: 't-duty',
      agent: 'duty',
      project: 'team/ops',
      how: failed ? 'failed' : 'done',
      ...(failed ? { reason: 'signin' as const } : {}),
    });
  }

  f.addTurn({
    turn: 'timer-prev-done',
    session: duty.id,
    harness: 'claude',
    at: NOW - 10 * DAY,
    end: NOW - 10 * DAY + 4 * MIN,
    openedBy: 'timer',
    timer: 't-duty',
    agent: 'duty',
    project: 'team/ops',
    how: 'done',
  });
  f.addTurn({
    turn: 'timer-prev-fail',
    session: duty.id,
    harness: 'claude',
    at: NOW - 9 * DAY,
    end: NOW - 9 * DAY + 4 * MIN,
    openedBy: 'timer',
    timer: 't-duty',
    agent: 'duty',
    project: 'team/ops',
    how: 'failed',
    reason: 'timeout',
  });
  f.addTurn({
    turn: 'user-turn-ignored',
    session: duty.id,
    harness: 'claude',
    at: NOW - 30 * MIN,
    end: NOW - 25 * MIN,
    openedBy: 'user',
    agent: 'duty',
    project: 'team/ops',
    how: 'done',
  });

  const reply = dashboardTimers(
    {
      state: f.state,
      store: f.store,
      now: () => NOW,
      timerName: () => '值班汇总',
    },
    { from: NOW - 7 * DAY, to: NOW, before: NOW - 14 * DAY },
  );

  assert.equal(reply.since, NOW - 10 * DAY);
  assert.equal(reply.runs.length, 16);
  assert.equal(reply.runs[0]!.kind, 'timer');
  assert.equal(reply.runs[0]!.def, 't-duty');
  assert.equal(reply.runs[0]!.name, '值班汇总');
  assert.equal(reply.runs[0]!.state, 'failed');
  assert.equal(reply.runs[0]!.why, 'signin');
  assert.equal(reply.recent['t-duty']!.length, 14);
  assert.deepEqual(reply.before, { 'team/ops': { runs: 2, done: 1 } });
});

test('dashboardQuota collects signed-in and recorded accounts across harnesses', async () => {
  const accountsByHarness: Record<string, HarnessAccounts> = {
    claude: {
      accounts: [
        { id: 'work', state: 'signed-in', name: 'Claude 工作号' },
        { id: 'empty', state: 'signed-out', name: '未登录号' },
      ],
    },
    codex: {
      accounts: [{ id: 'default', state: 'signed-in', detail: 'dev@example.com · Plus' }],
    },
    antigravity: {
      accounts: [{ id: 'default', state: 'signed-in' }],
    },
  };
  const quotaByHarness: Record<string, HarnessQuota> = {
    claude: {
      supported: true,
      interval: 30,
      accounts: {
        work: {
          status: 'ok',
          checkedAt: '2026-12-31T11:55:00.000Z',
          meters: [{ type: 'limit', id: '5h', label: '5 小时窗口', usedPercent: 91 }],
        },
      },
    },
    codex: { supported: true, interval: 30, accounts: {} },
    antigravity: {
      supported: true,
      interval: 30,
      accounts: {
        default: { status: 'unavailable', checkedAt: '2026-12-31T11:55:00.000Z', meters: [] },
      },
    },
  };

  const reply = await dashboardQuota({
    accounts: { list: async harness => accountsByHarness[harness]! },
    quota: { read: harness => quotaByHarness[harness]! },
  });

  assert.deepEqual(reply.accounts, [
    {
      harness: 'claude',
      account: 'work',
      name: 'Claude 工作号',
      quota: quotaByHarness.claude!.accounts.work,
    },
    {
      harness: 'codex',
      account: 'default',
      name: 'dev@example.com · Plus',
    },
    {
      harness: 'antigravity',
      account: 'default',
      name: 'Antigravity',
      quota: quotaByHarness.antigravity!.accounts.default,
    },
  ]);
});
