import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  SessionStore,
  allowAll,
  dashboardRuns,
  readTurnRecords,
  sessionLiveState,
  sessionSummary,
  sessions,
  type Adapter,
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
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pf-dash-runs-')));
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
    startedBy?: string;
    timer?: string;
    step?: string;
    butler?: string;
    workflow?: string;
    model?: string;
  }) {
    writeTurnRow({
      turn: input.turn,
      at: input.at,
      session: input.session,
      harness: input.harness,
      openedBy: input.openedBy ?? 'user',
      ...(input.agent ? { agent: input.agent } : {}),
      ...(input.project ? { project: input.project } : {}),
      ...(input.startedBy ? { startedBy: input.startedBy } : {}),
      ...(input.timer ? { timer: input.timer } : {}),
      ...(input.step ? { step: input.step } : {}),
      ...(input.butler ? { butler: input.butler } : {}),
      ...(input.workflow ? { workflow: input.workflow } : {}),
    });
    if (input.end !== undefined && input.how) {
      writeTurnRow({
        turn: input.turn,
        at: input.end,
        how: input.how,
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.model ? { model: input.model } : {}),
      });
    }
  }

  return { root, state, cwd, store, setCreatedAt, addTurn };
}

function stubAdapter(): Adapter {
  return {
    available: async () => true,
    accessCapability: async () => ({ refusal: () => undefined }),
    async start() {
      return {
        access: () => allowAll,
        options: () => ({ busy: false }),
        async configure() {},
        async prompt() {},
        async abort() {},
        async answer() {},
        close() {},
      };
    },
  };
}

test('counts the five agent run kinds, excludes non-run sessions, and collapses handover chains', t => {
  const f = openFixture(t);

  const main = f.store.create('claude', f.cwd);
  f.store.update(main, { title: '商城改版' });
  f.setCreatedAt(main, NOW - 5 * HOUR);

  const step = f.store.stage('claude', f.cwd, {}, undefined, 'step').publish();
  f.setCreatedAt(step, NOW - 4 * HOUR);

  const butler = f.store.create('pi', f.cwd, {}, {
    kind: 'butler',
    butler: { cell: 'team', project: 'shop', generation: 1, wi: 'wi_1' },
  });
  f.setCreatedAt(butler, NOW - 4 * HOUR);

  const draft = f.store.create('claude', f.cwd, {
    agent: { id: 'authoring', name: '编辑智能体', prompt: '' },
  });
  f.setCreatedAt(draft, NOW - 4 * HOUR);

  const workflowEdit = f.store.create('claude', f.cwd, {}, {
    kind: 'workflow',
    workflow: { id: 'wf_0123456789abcdef' },
  });
  f.setCreatedAt(workflowEdit, NOW - 4 * HOUR);

  const manual = f.store.create('claude', f.cwd, {
    agent: { id: 'coder', name: '写代码', prompt: '' },
  });
  f.setCreatedAt(manual, NOW - 3 * HOUR);

  const startedAgent = f.store.create('codex', f.cwd, {
    agent: { id: 'review', name: '代码审查', prompt: '' },
    startedBy: main.id,
  });
  f.setCreatedAt(startedAgent, NOW - 3 * HOUR + 10 * MIN);

  const adhoc = f.store.create('codex', f.cwd, { startedBy: main.id });
  f.setCreatedAt(adhoc, NOW - 3 * HOUR + 20 * MIN);

  const timed = f.store.create('pi', f.cwd, {
    agent: { id: 'duty', name: '值班看护', prompt: '' },
    timer: 't-daily',
  });
  f.setCreatedAt(timed, NOW - 3 * HOUR + 30 * MIN);

  const liaison = f.store.create('claude', f.cwd, {
    agent: { id: 'liaison', name: '联络员', prompt: '' },
  });
  f.setCreatedAt(liaison, NOW - 3 * HOUR + 40 * MIN);

  const base = dashboardRuns(makeSource(f.state, f.store), { from: NOW - DAY, to: NOW });
  assert.equal(base.runs.length, 5);
  assert.deepEqual(
    new Set(base.runs.map(row => row.session)),
    new Set([manual.id, startedAgent.id, adhoc.id, timed.id, liaison.id]),
  );
  const adhocRow = base.runs.find(row => row.session === adhoc.id)!;
  assert.equal(adhocRow.agent, undefined);
  assert.equal(adhocRow.title, '临时开的 Codex');
  assert.deepEqual(adhocRow.by, { kind: 'session', session: main.id, title: '商城改版' });
  assert.deepEqual(base.runs.find(row => row.session === timed.id)!.by, { kind: 'timer', timer: 't-daily' });

  const h1 = f.store.create('claude', f.cwd, {
    agent: { id: 'coder', name: '写代码', prompt: '' },
    startedBy: main.id,
  });
  f.store.update(h1, { title: '优惠券改动', archived: true });
  f.setCreatedAt(h1, NOW - 2 * HOUR);

  const h2 = f.store.create('codex', f.cwd, {
    agent: { id: 'coder', name: '写代码', prompt: '' },
    startedBy: main.id,
  });
  f.store.update(h2, { title: '优惠券改动', continues: h1.id, archived: true });
  f.store.update(h1, { handedTo: h2.id });
  f.setCreatedAt(h2, NOW - 90 * MIN);

  const h3 = f.store.create('pi', f.cwd, {
    agent: { id: 'coder', name: '写代码', prompt: '' },
    startedBy: main.id,
  });
  f.store.update(h3, { title: '优惠券改动终版' });
  f.store.update(h2, { handedTo: h3.id });
  f.setCreatedAt(h3, NOW - 60 * MIN);

  f.addTurn({ turn: 't-h1', session: h1.id, harness: 'claude', at: NOW - 115 * MIN, end: NOW - 105 * MIN, how: 'done', agent: 'coder', startedBy: main.id });
  f.addTurn({ turn: 't-h2', session: h2.id, harness: 'codex', at: NOW - 85 * MIN, end: NOW - 70 * MIN, how: 'failed', reason: 'rate', agent: 'coder', startedBy: main.id });
  f.addTurn({ turn: 't-h3', session: h3.id, harness: 'pi', at: NOW - 55 * MIN, end: NOW - 35 * MIN, how: 'done', agent: 'coder', startedBy: main.id, model: 'glm-5.3' });

  const fallback1 = f.store.create('claude', f.cwd, { agent: { id: 'review', name: '代码审查', prompt: '' } });
  const fallback2 = f.store.create('codex', f.cwd, { agent: { id: 'review', name: '代码审查', prompt: '' } });
  f.setCreatedAt(fallback1, NOW - 50 * MIN);
  f.setCreatedAt(fallback2, NOW - 45 * MIN);
  f.store.update(fallback1, { archived: true, handedTo: fallback2.id });
  f.addTurn({ turn: 't-fb1', session: fallback1.id, harness: 'claude', at: NOW - 49 * MIN, end: NOW - 47 * MIN, how: 'failed', reason: 'quota', agent: 'review' });
  f.addTurn({ turn: 't-fb2', session: fallback2.id, harness: 'codex', at: NOW - 44 * MIN, end: NOW - 40 * MIN, how: 'done', agent: 'review' });

  const withChains = dashboardRuns(makeSource(f.state, f.store), { from: NOW - DAY, to: NOW });
  assert.equal(withChains.runs.length, 7);
  const chainRow = withChains.runs.find(row => row.session === h3.id)!;
  assert.equal(chainRow.at, h1.createdAt);
  assert.equal(chainRow.title, '优惠券改动终版');
  assert.equal(chainRow.harness, 'pi');
  assert.equal(chainRow.model, 'glm-5.3');
  assert.equal(chainRow.state, 'done');
  assert.equal(chainRow.why, undefined);
  assert.equal(chainRow.worked, (10 + 15 + 20) * MIN);
  assert.deepEqual(chainRow.by, { kind: 'session', session: main.id, title: '商城改版' });

  const fbRow = withChains.runs.find(row => row.session === fallback2.id)!;
  assert.equal(fbRow.at, fallback1.createdAt);
  assert.equal(fbRow.state, 'done');
  assert.equal(fbRow.worked, 6 * MIN);
});

test('erasing the middle, head, or tail of a handover chain still counts as one run', async t => {
  const user = { kind: 'user' };

  async function buildAndErase(target: 'h1' | 'h2' | 'h3') {
    const root = realpathSync(mkdtempSync(join(tmpdir(), `pf-dash-erase-${target}-`)));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const state = join(root, 'state');
    const cwd = join(root, 'ws');
    mkdirSync(cwd, { recursive: true });
    const adapter = stubAdapter();
    const service = sessions({
      state,
      workspace: root,
      adapters: { pi: adapter, claude: adapter, codex: adapter, antigravity: adapter },
      publish() {},
    });
    t.after(() => service.stopTimers());

    const setCreated = (session: Session, createdAt: number) => {
      session.createdAt = createdAt;
      writeFileSync(join(state, 'sessions', session.id, 'meta.json'), JSON.stringify(session), { mode: 0o600 });
    };
    const appendTurn = (turn: string, session: string, harness: Harness, at: number, end: number) => {
      const dir = join(state, 'turns');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${new Date(at).toISOString().slice(0, 7)}.jsonl`);
      appendFileSync(file, `${JSON.stringify({ turn, at, session, harness, openedBy: 'user', agent: 'coder' })}\n`, { mode: 0o600 });
      appendFileSync(file, `${JSON.stringify({ turn, at: end, how: 'done' })}\n`, { mode: 0o600 });
    };

    const h1 = service.store.create('claude', cwd, { agent: { id: 'coder', name: '写代码', prompt: '' } });
    const h2 = service.store.create('codex', cwd, { agent: { id: 'coder', name: '写代码', prompt: '' } });
    const h3 = service.store.create('pi', cwd, { agent: { id: 'coder', name: '写代码', prompt: '' } });
    setCreated(h1, NOW - 120 * MIN);
    setCreated(h2, NOW - 90 * MIN);
    setCreated(h3, NOW - 60 * MIN);
    service.store.update(h1, { archived: true, handedTo: h2.id });
    service.store.update(h2, { archived: true, continues: h1.id, handedTo: h3.id });

    appendTurn('t1', h1.id, 'claude', NOW - 115 * MIN, NOW - 105 * MIN);
    appendTurn('t2', h2.id, 'codex', NOW - 85 * MIN, NOW - 70 * MIN);
    appendTurn('t3', h3.id, 'pi', NOW - 55 * MIN, NOW - 35 * MIN);

    const picked = target === 'h1' ? h1 : target === 'h2' ? h2 : h3;
    await service.erase(user, { id: picked.id, removeWorktrees: false });

    const reply = dashboardRuns(makeSource(state, service.store), { from: NOW - DAY, to: NOW });
    assert.equal(reply.runs.length, 1, `erasing ${target} should still count as 1 run`);
    assert.equal(reply.runs[0]!.session, target === 'h3' ? h2.id : h3.id);
    assert.equal(reply.runs[0]!.gone, undefined);
    assert.equal(reply.runs[0]!.worked, (10 + 15 + 20) * MIN);
  }

  await buildAndErase('h2');
  await buildAndErase('h1');
  await buildAndErase('h3');
});

test('handles continues pointing to a deleted unrecorded session and keeps manually opened duty session as user-started', t => {
  const f = openFixture(t);

  const dangling = f.store.create('codex', f.cwd, {
    agent: { id: 'coder', name: '写代码', prompt: '' },
  });
  f.store.update(dangling, { continues: 'deleted-before-turn-records' });
  f.setCreatedAt(dangling, NOW - 2 * HOUR);

  const dutyManual = f.store.create('claude', f.cwd, {
    agent: { id: 'duty', name: '值班看护', prompt: '' },
  });
  f.setCreatedAt(dutyManual, NOW - 3 * HOUR);
  f.addTurn({
    turn: 'duty-t1',
    session: dutyManual.id,
    harness: 'claude',
    at: NOW - 1 * HOUR,
    end: NOW - 55 * MIN,
    openedBy: 'timer',
    timer: 't-duty',
    how: 'done',
    agent: 'duty',
  });

  const reply = dashboardRuns(makeSource(f.state, f.store), { from: NOW - DAY, to: NOW });
  assert.equal(reply.runs.length, 2);

  const danglingRow = reply.runs.find(row => row.session === dangling.id)!;
  assert.equal(danglingRow.at, dangling.createdAt);
  assert.equal('model' in danglingRow, false);

  const dutyRow = reply.runs.find(row => row.session === dutyManual.id)!;
  assert.deepEqual(dutyRow.by, { kind: 'user' });
});

test('pairs cross-month turns and invalidates month cache when a file grows', t => {
  const f = openFixture(t);
  const novEnd = Date.UTC(2026, 10, 30, 23, 55, 0);
  const decStart = Date.UTC(2026, 11, 1, 0, 10, 0);

  const cross = f.store.create('claude', f.cwd, {
    agent: { id: 'coder', name: '写代码', prompt: '' },
  });
  f.setCreatedAt(cross, novEnd - 5 * MIN);
  f.addTurn({
    turn: 'cross-month-1',
    session: cross.id,
    harness: 'claude',
    at: novEnd,
    end: decStart,
    how: 'done',
    agent: 'coder',
    model: 'claude-sonnet',
  });

  const first = dashboardRuns(makeSource(f.state, f.store), { from: novEnd - HOUR, to: decStart + HOUR });
  assert.equal(first.runs.length, 1);
  assert.equal(first.runs[0]!.worked, 15 * MIN);
  assert.equal(first.runs[0]!.state, 'done');
  assert.equal(first.runs[0]!.model, 'claude-sonnet');

  f.addTurn({
    turn: 'cross-month-2',
    session: cross.id,
    harness: 'claude',
    at: decStart + 5 * MIN,
    end: decStart + 25 * MIN,
    how: 'failed',
    reason: 'timeout',
    agent: 'coder',
  });

  const second = dashboardRuns(makeSource(f.state, f.store), { from: novEnd - HOUR, to: decStart + HOUR });
  assert.equal(second.runs[0]!.worked, 35 * MIN);
  assert.equal(second.runs[0]!.state, 'failed');
  assert.equal(second.runs[0]!.why, 'timeout');
});

test('tracks terminal outcomes, unrecorded sessions, deleted sessions, broken turns, and previous-window counts', t => {
  const f = openFixture(t);

  const doneSession = f.store.create('claude', f.cwd, {
    agent: { id: 'coder', name: '写代码', project: 'team/shop', prompt: '' },
  });
  f.setCreatedAt(doneSession, NOW - 4 * HOUR);
  f.addTurn({ turn: 'r1', session: doneSession.id, harness: 'claude', at: NOW - 230 * MIN, end: NOW - 220 * MIN, how: 'failed', reason: 'rate', agent: 'coder', project: 'team/shop' });
  f.addTurn({ turn: 'r2', session: doneSession.id, harness: 'claude', at: NOW - 210 * MIN, end: NOW - 195 * MIN, how: 'done', agent: 'coder', project: 'team/shop' });

  const rateSession = f.store.create('codex', f.cwd, {
    agent: { id: 'review', name: '代码审查', project: 'team/shop', prompt: '' },
  });
  f.setCreatedAt(rateSession, NOW - 3 * HOUR);
  f.addTurn({ turn: 'r3', session: rateSession.id, harness: 'codex', at: NOW - 175 * MIN, end: NOW - 170 * MIN, how: 'failed', reason: 'rate', agent: 'review', project: 'team/shop' });

  const stoppedSession = f.store.create('pi', f.cwd, {
    agent: { id: 'coder', name: '写代码', prompt: '' },
  });
  f.setCreatedAt(stoppedSession, NOW - 2 * HOUR);
  f.addTurn({ turn: 'r4', session: stoppedSession.id, harness: 'pi', at: NOW - 115 * MIN, end: NOW - 110 * MIN, how: 'stopped', agent: 'coder' });

  const closedSession = f.store.create('pi', f.cwd, {
    agent: { id: 'coder', name: '写代码', prompt: '' },
  });
  f.setCreatedAt(closedSession, NOW - 90 * MIN);
  f.addTurn({ turn: 'r5', session: closedSession.id, harness: 'pi', at: NOW - 85 * MIN, end: NOW - 82 * MIN, how: 'closed', agent: 'coder' });

  const legacySession = f.store.create('claude', f.cwd, {
    agent: { id: 'coder', name: '写代码', prompt: '' },
  });
  f.setCreatedAt(legacySession, NOW - 5 * HOUR);

  const brokenSession = f.store.create('claude', f.cwd, {
    agent: { id: 'coder', name: '写代码', prompt: '' },
  });
  f.setCreatedAt(brokenSession, NOW - 70 * MIN);
  f.addTurn({ turn: 'r6', session: brokenSession.id, harness: 'claude', at: NOW - 65 * MIN, agent: 'coder' });

  f.addTurn({
    turn: 'r-deleted',
    session: 'deleted-agent-session',
    harness: 'codex',
    at: NOW - 50 * MIN,
    end: NOW - 42 * MIN,
    how: 'done',
    agent: 'review',
    project: 'team/order',
  });

  f.addTurn({
    turn: 'r-deleted-main',
    session: 'deleted-main-session',
    harness: 'claude',
    at: NOW - 40 * MIN,
    end: NOW - 35 * MIN,
    how: 'done',
  });

  const beforeSession = f.store.create('claude', f.cwd, {
    agent: { id: 'coder', name: '写代码', project: 'team/shop', prompt: '' },
  });
  f.setCreatedAt(beforeSession, NOW - 30 * HOUR);

  const beforeNoProject = f.store.create('claude', f.cwd, {
    agent: { id: 'liaison', name: '联络员', prompt: '' },
  });
  f.setCreatedAt(beforeNoProject, NOW - 28 * HOUR);

  const reply = dashboardRuns(
    makeSource(f.state, f.store, {
      agentName: id => (id === 'review' ? '代码审查' : undefined),
    }),
    { from: NOW - DAY, to: NOW, before: NOW - 2 * DAY },
  );

  assert.equal(reply.since, NOW - 230 * MIN);
  assert.deepEqual(reply.before, { 'team/shop': 1, '': 1 });
  assert.equal(reply.runs.some(row => row.session === 'deleted-main-session'), false);

  const byId = new Map(reply.runs.map(row => [row.session, row]));
  assert.equal(byId.size, 7);

  assert.equal(byId.get(doneSession.id)!.state, 'done');
  assert.equal(byId.get(doneSession.id)!.why, undefined);
  assert.equal(byId.get(doneSession.id)!.worked, 25 * MIN);

  assert.equal(byId.get(rateSession.id)!.state, 'failed');
  assert.equal(byId.get(rateSession.id)!.why, 'rate');
  assert.equal(byId.get(rateSession.id)!.worked, 5 * MIN);

  assert.equal(byId.get(stoppedSession.id)!.state, 'stopped');
  assert.equal(byId.get(stoppedSession.id)!.why, undefined);

  assert.equal(byId.get(closedSession.id)!.state, 'stopped');
  assert.equal(byId.get(closedSession.id)!.why, undefined);

  const legacyRow = byId.get(legacySession.id)!;
  assert.equal('state' in legacyRow, false);
  assert.equal('worked' in legacyRow, false);
  assert.equal('why' in legacyRow, false);

  const brokenRow = byId.get(brokenSession.id)!;
  assert.equal(brokenRow.state, 'broken');
  assert.equal('worked' in brokenRow, false);
  assert.equal('why' in brokenRow, false);

  const deletedRow = byId.get('deleted-agent-session')!;
  assert.equal(deletedRow.gone, true);
  assert.equal(deletedRow.title, '已删的会话');
  assert.deepEqual(deletedRow.agent, { id: 'review', name: '代码审查' });
  assert.equal(deletedRow.project, 'team/order');
  assert.equal(deletedRow.state, 'done');
  assert.equal(deletedRow.worked, 8 * MIN);
});

test('reading by agent id returns old, archived, and deleted-agent sessions newest first without range filtering', t => {
  const f = openFixture(t);

  const oldDeletedAgent = f.store.create('codex', f.cwd, {
    agent: { id: 'custom-gone', name: '已删智能体', prompt: '' },
  });
  f.setCreatedAt(oldDeletedAgent, NOW - 45 * DAY);

  const archived = f.store.create('codex', f.cwd, {
    agent: { id: 'custom-gone', name: '已删智能体', prompt: '' },
  });
  f.store.update(archived, { archived: true });
  f.setCreatedAt(archived, NOW - 2 * DAY);

  const recent = f.store.create('codex', f.cwd, {
    agent: { id: 'custom-gone', name: '已删智能体', prompt: '' },
  });
  f.setCreatedAt(recent, NOW - 1 * HOUR);

  const other = f.store.create('claude', f.cwd, {
    agent: { id: 'coder', name: '写代码', prompt: '' },
  });
  f.setCreatedAt(other, NOW - 30 * MIN);

  const reply = dashboardRuns(makeSource(f.state, f.store), {
    agent: 'custom-gone',
    from: NOW - DAY,
    to: NOW,
  });

  assert.deepEqual(reply.before, {});
  assert.deepEqual(
    reply.runs.map(row => row.session),
    [recent.id, archived.id, oldDeletedAgent.id],
  );
  assert.deepEqual(reply.runs[0]!.agent, { id: 'custom-gone', name: '已删智能体' });
});

test('a workflow step that started a run is named by its ticket and step, not by its first instruction', t => {
  const f = openFixture(t);
  const places = new Map<string, { hub: string; wi: string; run: string; step: string }>();
  const source = makeSource(f.state, f.store, { stepOf: id => places.get(id) });
  const step = f.store.create('claude', f.cwd);
  step.dispatch = 'step';
  step.firstMessage = 'Language: English.';
  const run = f.store.create('codex', f.cwd, { startedBy: step.id });
  f.setCreatedAt(run, NOW - HOUR);
  const titleOfStarter = () => dashboardRuns(source, { from: NOW - DAY, to: NOW }).runs.map(({ by }) => by.kind === 'session' && by.title);

  places.set(step.id, { hub: 'team', wi: 'wi_7', run: 'shop#7', step: 'investigate' });
  assert.deepEqual(titleOfStarter(), ['shop#7 · investigate']);
  assert.equal(sessionSummary(step, source)?.title, 'shop#7 · investigate');

  places.clear();
  assert.deepEqual(titleOfStarter(), ['工作流步骤']);
});

test('ad-hoc agent session handed over across harnesses still appears in dashboardRuns', t => {
  const f = openFixture(t);
  const parent = f.store.create('claude', f.cwd);
  f.store.update(parent, { title: '主会话' });
  f.setCreatedAt(parent, NOW - 4 * HOUR);

  const head = f.store.create('codex', f.cwd, { startedBy: parent.id });
  const tail = f.store.create('claude', f.cwd);
  f.setCreatedAt(head, NOW - 3 * HOUR);
  f.setCreatedAt(tail, NOW - 2 * HOUR);
  f.store.update(head, { archived: true, handedTo: tail.id, title: '临时排查' });
  f.store.update(tail, { continues: head.id, title: '临时排查' });

  const reply = dashboardRuns(makeSource(f.state, f.store), { from: NOW - DAY, to: NOW });
  const row = reply.runs.find(item => item.session === tail.id);
  assert.ok(row);
  assert.equal(row.agent, undefined);
  assert.equal(row.harness, 'claude');
  assert.deepEqual(row.by, { kind: 'session', session: parent.id, title: '主会话' });
});

test('readTurnRecords incrementally appends turns, ends, links, out-of-order rows, new months, and handles truncation', t => {
  const f = openFixture(t);
  const turnsDir = join(f.state, 'turns');
  mkdirSync(turnsDir, { recursive: true });
  const dec = join(turnsDir, '2026-12.jsonl');
  const jan = join(turnsDir, '2027-01.jsonl');
  const dec1 = Date.UTC(2026, 11, 20, 10, 0, 0);
  const dec2 = Date.UTC(2026, 11, 20, 11, 0, 0);
  const decEarlier = Date.UTC(2026, 11, 20, 9, 0, 0);
  const jan1 = Date.UTC(2027, 0, 1, 0, 5, 0);

  appendFileSync(dec, `${JSON.stringify({ turn: 't1', at: dec1, session: 's1', harness: 'claude', openedBy: 'user' })}\n`);
  const first = readTurnRecords(f.state);
  assert.equal(first.since, dec1);
  assert.equal(first.turns.length, 1);
  assert.equal(first.turns[0]!.how, undefined);

  appendFileSync(dec, [
    JSON.stringify({ turn: 't1', at: dec1 + MIN, how: 'done', model: 'opus' }),
    JSON.stringify({ turn: 't2', at: dec2, session: 's1', harness: 'claude', openedBy: 'user' }),
    JSON.stringify({ turn: 't0', at: decEarlier, session: 's1', harness: 'claude', openedBy: 'user' }),
    JSON.stringify({ at: dec2 + MIN, from: 's1', to: 's2' }),
  ].join('\n') + '\n');

  const second = readTurnRecords(f.state);
  assert.equal(second.since, decEarlier);
  assert.deepEqual(second.turns.map(item => item.turn), ['t0', 't1', 't2']);
  assert.equal(second.turns[1]!.how, 'done');
  assert.equal(second.turns[1]!.model, 'opus');
  assert.equal(second.links.length, 1);

  appendFileSync(jan, `${JSON.stringify({ turn: 't2', at: jan1, how: 'failed', reason: 'rate' })}\n`);
  const third = readTurnRecords(f.state);
  assert.equal(third.turns[2]!.how, 'failed');
  assert.equal(third.turns[2]!.reason, 'rate');
  assert.equal(third.turns[2]!.end, jan1);

  writeFileSync(dec, `${JSON.stringify({ turn: 't-only', at: dec2, session: 's3', harness: 'pi', openedBy: 'user' })}\n`);
  const rebuilt = readTurnRecords(f.state);
  assert.equal(rebuilt.since, dec2);
  assert.deepEqual(rebuilt.turns.map(item => item.turn), ['t-only']);
  assert.equal(rebuilt.links.length, 0);
});

test('sessionLiveState orders awaiting over running/switching over background and sessionSummary resolves title and project', t => {
  const f = openFixture(t);
  const hosts = new Map<string, { status(): { awaitingInput?: boolean; running?: boolean; background?: number } }>([
    ['s-await', { status: () => ({ awaitingInput: true, running: true, background: 1 }) }],
    ['s-run', { status: () => ({ running: true, background: 1 }) }],
    ['s-bg', { status: () => ({ background: 2 }) }],
    ['s-idle', { status: () => ({}) }],
  ]);
  const switching = (id: string) => id === 's-switch' || id === 's-bg';
  const liveSource = { hosts, running: (id: string) => hosts.get(id)?.status().running === true || switching(id) };
  assert.equal(sessionLiveState(liveSource, 's-await'), 'awaiting');
  assert.equal(sessionLiveState(liveSource, 's-run'), 'running');
  assert.equal(sessionLiveState(liveSource, 's-switch'), 'running');
  assert.equal(sessionLiveState(liveSource, 's-bg'), 'running');
  assert.equal(sessionLiveState({ hosts, running: (id: string) => hosts.get(id)?.status().running === true }, 's-bg'), 'background');
  assert.equal(sessionLiveState(liveSource, 's-idle'), undefined);

  const named = f.store.create('claude', f.cwd);
  f.store.update(named, { firstMessage: '先看日志' });
  const unnamed = f.store.create('codex', f.cwd);
  const ctx = { workspaceProjects: (dir: string) => (dir === f.cwd ? ['team/shop'] : []) };
  assert.deepEqual(sessionSummary(named, ctx), { title: '先看日志', harness: 'claude', project: 'team/shop' });
  assert.deepEqual(sessionSummary(unnamed, ctx), { harness: 'codex', project: 'team/shop' });
  assert.equal(sessionSummary(undefined, ctx), undefined);
});
