import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { HarnessQuota } from '@polyforge/contract';
import {
  SessionStore,
  createHarnessAccounts,
  dashboardQuota,
  dashboardTimers,
  dashboardTurns,
  failureReasonOf,
  readSessionSnapshot,
  type DashboardSessionSource,
  type Harness,
  type Session,
} from '@polyforge/session/host';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 31, 12, 0, 0);

function makeSource(
  state: string,
  store: SessionStore,
  overrides: Partial<DashboardSessionSource> = {},
): DashboardSessionSource {
  return {
    state,
    store,
    liveState: () => undefined,
    workspaceOf: () => undefined,
    workspaceProjects: () => [],
    agentName: () => undefined,
    now: () => NOW,
    ...overrides,
  };
}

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

  const snapshot = readSessionSnapshot(f.state, f.store);
  const reply = dashboardTurns(
    makeSource(f.state, f.store, {
      liveState: id => (id === overnight.id ? 'running' : undefined),
    }),
    { from: NOW - 6 * HOUR, to: NOW },
    snapshot,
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

  assert.equal(failureReasonOf(snapshot.records, chainHead.id, snapshot.chains), undefined);
  assert.equal(failureReasonOf(snapshot.records, overnight.id, snapshot.chains), undefined);
});

test('dashboardTimers handles running, broken, handover chain tail, deleted sessions, 14-item cap, and previous window', t => {
  const f = openFixture(t);
  const dutyHead = f.store.create('claude', f.cwd, {
    agent: { id: 'duty', name: '值班看护', project: 'team/ops', prompt: '' },
    timer: 't-duty',
  });
  const dutyTail = f.store.create('codex', f.cwd, {
    agent: { id: 'duty', name: '值班看护', project: 'team/ops', prompt: '' },
    timer: 't-duty',
  });
  f.setCreatedAt(dutyHead, NOW - 20 * DAY);
  f.setCreatedAt(dutyTail, NOW - 1 * DAY);
  f.store.update(dutyHead, { archived: true, handedTo: dutyTail.id });

  for (let i = 0; i < 16; i++) {
    const at = NOW - (i + 2) * HOUR;
    const failed = i < 3;
    f.addTurn({
      turn: `timer-${i}`,
      session: i < 5 ? dutyTail.id : dutyHead.id,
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
    turn: 'timer-live',
    session: dutyTail.id,
    harness: 'codex',
    at: NOW - 10 * MIN,
    openedBy: 'timer',
    timer: 't-duty',
    agent: 'duty',
    project: 'team/ops',
  });

  const brokenTimer = f.store.create('pi', f.cwd, {
    agent: { id: 'deps', name: '依赖巡检', project: 'team/shop', prompt: '' },
    timer: 't-deps',
  });
  f.setCreatedAt(brokenTimer, NOW - 3 * HOUR);
  f.addTurn({
    turn: 'timer-broken',
    session: brokenTimer.id,
    harness: 'pi',
    at: NOW - 2 * HOUR,
    openedBy: 'timer',
    timer: 't-deps',
    agent: 'deps',
    project: 'team/shop',
  });

  f.addTurn({
    turn: 'timer-deleted',
    session: 'deleted-timer-session',
    harness: 'claude',
    at: NOW - 4 * HOUR,
    end: NOW - 4 * HOUR + 3 * MIN,
    openedBy: 'timer',
    timer: 't-gone',
    agent: 'deps',
    project: 'team/shop',
    how: 'failed',
    reason: 'quota',
  });

  f.addTurn({
    turn: 'timer-prev-done',
    session: dutyHead.id,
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
    session: dutyHead.id,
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

  const snapshot = readSessionSnapshot(f.state, f.store);
  const reply = dashboardTimers(
    {
      ...makeSource(f.state, f.store, {
        liveState: id => (id === dutyTail.id ? 'running' : undefined),
        agentName: id => (id === 'deps' ? '依赖巡检' : undefined),
      }),
      timerName: id => (id === 't-duty' ? '值班汇总' : undefined),
    },
    { from: NOW - 7 * DAY, to: NOW, before: NOW - 14 * DAY },
    snapshot,
  );

  assert.equal(reply.since, NOW - 10 * DAY);
  assert.equal(reply.recent['t-duty']!.length, 14);
  assert.deepEqual(reply.before, { 'team/ops': { runs: 2, done: 1 } });

  const liveRun = reply.runs.find(item => item.id === 'timer-live')!;
  assert.equal(liveRun.state, 'running');
  assert.equal(liveRun.end, undefined);
  assert.equal(liveRun.session, dutyTail.id);

  const headRun = reply.runs.find(item => item.id === 'timer-10')!;
  assert.equal(headRun.session, dutyTail.id);

  const brokenRun = reply.runs.find(item => item.id === 'timer-broken')!;
  assert.equal(brokenRun.state, 'broken');
  assert.equal(brokenRun.end, undefined);

  const deletedRun = reply.runs.find(item => item.id === 'timer-deleted')!;
  assert.equal(deletedRun.session, 'deleted-timer-session');
  assert.equal(deletedRun.name, '依赖巡检');
  assert.equal(deletedRun.project, 'team/shop');
  assert.equal(deletedRun.state, 'failed');
  assert.equal(deletedRun.why, 'quota');

  assert.equal(failureReasonOf(snapshot.records, 'deleted-timer-session', snapshot.chains), 'quota');
});

test('dashboardTimers keeps open timer runs started before the window but drops older broken ones', t => {
  const f = openFixture(t);
  const waitingSession = f.store.create('claude', f.cwd, {
    agent: { id: 'duty', name: '值班看护', prompt: '' },
    timer: 't-wait',
  });
  f.setCreatedAt(waitingSession, NOW - 2 * DAY);
  f.addTurn({
    turn: 'timer-waiting',
    session: waitingSession.id,
    harness: 'claude',
    at: NOW - 30 * HOUR,
    openedBy: 'timer',
    timer: 't-wait',
    agent: 'duty',
  });

  const runningSession = f.store.create('codex', f.cwd, {
    agent: { id: 'sync', name: '同步巡检', prompt: '' },
    timer: 't-run',
  });
  f.setCreatedAt(runningSession, NOW - 2 * DAY);
  f.addTurn({
    turn: 'timer-running',
    session: runningSession.id,
    harness: 'codex',
    at: NOW - 26 * HOUR,
    openedBy: 'timer',
    timer: 't-run',
    agent: 'sync',
  });

  const oldBroken = f.store.create('pi', f.cwd, {
    agent: { id: 'stale', name: '旧巡检', prompt: '' },
    timer: 't-broken',
  });
  f.setCreatedAt(oldBroken, NOW - 3 * DAY);
  f.addTurn({
    turn: 'timer-old-broken',
    session: oldBroken.id,
    harness: 'pi',
    at: NOW - 28 * HOUR,
    openedBy: 'timer',
    timer: 't-broken',
    agent: 'stale',
  });

  const reply = dashboardTimers(
    {
      ...makeSource(f.state, f.store, {
        liveState: id => (id === waitingSession.id ? 'awaiting' : id === runningSession.id ? 'running' : undefined),
      }),
      timerName: () => undefined,
    },
    { from: NOW - 12 * HOUR, to: NOW },
  );

  assert.deepEqual(
    reply.runs.map(item => ({ id: item.id, state: item.state })),
    [
      { id: 'timer-running', state: 'running' },
      { id: 'timer-waiting', state: 'waiting' },
    ],
  );
});

test('dashboardQuota reads saved quotas and account names without querying CLI providers', () => {
  const namesByHarness: Record<string, Readonly<Record<string, string>>> = {
    claude: { work: 'Claude 工作号', empty: '未登录号' },
    codex: {},
    antigravity: {},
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
    codex: {
      supported: true,
      interval: 30,
      accounts: {
        backup: { status: 'failed', checkedAt: '2026-12-31T11:55:00.000Z', meters: [] },
      },
    },
    antigravity: {
      supported: true,
      interval: 30,
      accounts: {
        default: { status: 'unavailable', checkedAt: '2026-12-31T11:55:00.000Z', meters: [] },
      },
    },
  };

  const reply = dashboardQuota({
    accounts: { names: harness => namesByHarness[harness] ?? {} },
    quota: { read: harness => quotaByHarness[harness]! },
  });

  assert.deepEqual(reply.accounts, [
    {
      harness: 'claude',
      account: 'work',
      name: 'Claude Code · Claude 工作号',
      quota: quotaByHarness.claude!.accounts.work,
    },
    {
      harness: 'antigravity',
      account: 'default',
      name: 'Antigravity',
      quota: quotaByHarness.antigravity!.accounts.default,
    },
    {
      harness: 'codex',
      account: 'backup',
      name: 'Codex · backup',
      quota: quotaByHarness.codex!.accounts.backup,
    },
  ]);

  let cliCalled = false;
  const provider = (names: Record<string, string>) => ({
    name: 'fixture',
    read: async () => {
      cliCalled = true;
      throw new Error('must not run CLI');
    },
    signIn: () => { throw new Error('unused'); },
    several: { load: () => ({ names }), save: () => {}, create: () => {} },
  });
  const harnessAccounts = createHarnessAccounts(
    {
      claude: provider({ work: 'Claude 工作号' }),
      antigravity: provider({}),
      codex: provider({}),
    },
    () => true,
  );
  const fromService = dashboardQuota({
    accounts: harnessAccounts,
    quota: { read: harness => quotaByHarness[harness]! },
  });
  assert.equal(cliCalled, false);
  assert.deepEqual(fromService, reply);
});
