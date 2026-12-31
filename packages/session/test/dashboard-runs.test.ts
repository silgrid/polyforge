import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { SessionStore, dashboardRuns, type Harness, type Session } from '@polyforge/session/host';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 31, 12, 0, 0);

function openFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pf-dash-runs-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const cwd = join(root, 'ws-shop');
  mkdirSync(cwd, { recursive: true });
  const store = new SessionStore(state);

  function setCreatedAt(session: Session, createdAt: number) {
    session.createdAt = createdAt;
    const metaPath = join(state, 'sessions', session.id, 'meta.json');
    writeFileSync(metaPath, JSON.stringify(session), { mode: 0o600 });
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

test('counts the five agent run kinds, excludes non-run sessions, and collapses handover chains', t => {
  const f = openFixture(t);

  const main = f.store.create('claude', f.cwd);
  f.store.update(main, { title: '商城改版' });
  f.setCreatedAt(main, NOW - 5 * HOUR);

  const stepStaged = f.store.stage('claude', f.cwd, {}, undefined, 'step');
  const step = stepStaged.publish();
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

  const base = dashboardRuns(
    { state: f.state, store: f.store, now: () => NOW },
    { from: NOW - DAY, to: NOW },
  );
  assert.equal(base.runs.length, 5);
  assert.deepEqual(
    new Set(base.runs.map(row => row.session)),
    new Set([manual.id, startedAgent.id, adhoc.id, timed.id, liaison.id]),
  );
  const adhocRow = base.runs.find(row => row.session === adhoc.id)!;
  assert.equal(adhocRow.agent, undefined);
  assert.equal(adhocRow.title, '临时开的 Codex');
  assert.deepEqual(adhocRow.by, { kind: 'session', session: main.id, title: '商城改版' });
  const timedRow = base.runs.find(row => row.session === timed.id)!;
  assert.deepEqual(timedRow.by, { kind: 'timer', timer: 't-daily' });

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

  const withChain = dashboardRuns(
    { state: f.state, store: f.store, now: () => NOW },
    { from: NOW - DAY, to: NOW },
  );
  assert.equal(withChain.runs.length, 6);
  const chainRow = withChain.runs.find(row => row.session === h3.id)!;
  assert.ok(chainRow);
  assert.equal(chainRow.at, h1.createdAt);
  assert.equal(chainRow.title, '优惠券改动终版');
  assert.equal(chainRow.harness, 'pi');
  assert.equal(chainRow.model, 'glm-5.3');
  assert.equal(chainRow.state, 'done');
  assert.equal(chainRow.why, undefined);
  assert.equal(chainRow.worked, (10 + 15 + 20) * MIN);
  assert.deepEqual(chainRow.by, { kind: 'session', session: main.id, title: '商城改版' });

  const mid1 = f.store.create('claude', f.cwd, { agent: { id: 'coder', name: '写代码', prompt: '' } });
  const mid2 = f.store.create('codex', f.cwd, { agent: { id: 'coder', name: '写代码', prompt: '' } });
  const mid3 = f.store.create('pi', f.cwd, { agent: { id: 'coder', name: '写代码', prompt: '' } });
  f.setCreatedAt(mid1, NOW - 80 * MIN);
  f.setCreatedAt(mid2, NOW - 70 * MIN);
  f.setCreatedAt(mid3, NOW - 60 * MIN);
  f.store.update(mid1, { archived: true, handedTo: mid2.id });
  f.store.update(mid2, { archived: true, handedTo: mid3.id });
  f.store.update(mid3, { continues: mid2.id });
  f.addTurn({ turn: 't-m1', session: mid1.id, harness: 'claude', at: NOW - 79 * MIN, end: NOW - 75 * MIN, how: 'done', agent: 'coder' });
  f.addTurn({ turn: 't-m2', session: mid2.id, harness: 'codex', at: NOW - 69 * MIN, end: NOW - 64 * MIN, how: 'done', agent: 'coder' });
  f.addTurn({ turn: 't-m3', session: mid3.id, harness: 'pi', at: NOW - 59 * MIN, end: NOW - 53 * MIN, how: 'done', agent: 'coder' });
  f.store.update(mid1, { handedTo: mid3.id });
  f.store.remove(mid2.id);

  const fallback1 = f.store.create('claude', f.cwd, { agent: { id: 'review', name: '代码审查', prompt: '' } });
  const fallback2 = f.store.create('codex', f.cwd, { agent: { id: 'review', name: '代码审查', prompt: '' } });
  f.setCreatedAt(fallback1, NOW - 50 * MIN);
  f.setCreatedAt(fallback2, NOW - 45 * MIN);
  f.store.update(fallback1, { archived: true, handedTo: fallback2.id });
  f.addTurn({ turn: 't-fb1', session: fallback1.id, harness: 'claude', at: NOW - 49 * MIN, end: NOW - 47 * MIN, how: 'failed', reason: 'quota', agent: 'review' });
  f.addTurn({ turn: 't-fb2', session: fallback2.id, harness: 'codex', at: NOW - 44 * MIN, end: NOW - 40 * MIN, how: 'done', agent: 'review' });

  const afterDeletes = dashboardRuns(
    { state: f.state, store: f.store, now: () => NOW },
    { from: NOW - DAY, to: NOW },
  );
  assert.equal(afterDeletes.runs.length, 8);
  const midRow = afterDeletes.runs.find(row => row.session === mid3.id)!;
  assert.equal(midRow.at, mid1.createdAt);
  assert.equal(midRow.worked, (4 + 5 + 6) * MIN);
  const fbRow = afterDeletes.runs.find(row => row.session === fallback2.id)!;
  assert.equal(fbRow.at, fallback1.createdAt);
  assert.equal(fbRow.state, 'done');
  assert.equal(fbRow.worked, (2 + 4) * MIN);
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
    {
      state: f.state,
      store: f.store,
      now: () => NOW,
      agentName: id => (id === 'review' ? '代码审查' : undefined),
    },
    { from: NOW - DAY, to: NOW, before: NOW - 2 * DAY },
  );

  assert.equal(reply.since, NOW - 230 * MIN);
  assert.deepEqual(reply.before, { 'team/shop': 1, '': 1 });
  assert.equal(reply.runs.some(row => row.session === 'deleted-main-session'), false);

  const byId = new Map(reply.runs.map(row => [row.session, row]));
  assert.equal(byId.size, 7);

  const doneRow = byId.get(doneSession.id)!;
  assert.equal(doneRow.state, 'done');
  assert.equal(doneRow.why, undefined);
  assert.equal(doneRow.worked, 25 * MIN);

  const rateRow = byId.get(rateSession.id)!;
  assert.equal(rateRow.state, 'failed');
  assert.equal(rateRow.why, 'rate');
  assert.equal(rateRow.worked, 5 * MIN);

  const stoppedRow = byId.get(stoppedSession.id)!;
  assert.equal(stoppedRow.state, 'stopped');
  assert.equal(stoppedRow.why, undefined);

  const closedRow = byId.get(closedSession.id)!;
  assert.equal(closedRow.state, 'stopped');
  assert.equal(closedRow.why, undefined);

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

  const reply = dashboardRuns(
    {
      state: f.state,
      store: f.store,
      now: () => NOW,
      agentName: () => undefined,
    },
    { agent: 'custom-gone', from: NOW - DAY, to: NOW },
  );

  assert.deepEqual(reply.before, {});
  assert.deepEqual(
    reply.runs.map(row => row.session),
    [recent.id, archived.id, oldDeletedAgent.id],
  );
  assert.deepEqual(reply.runs[0]!.agent, { id: 'custom-gone', name: '已删智能体' });
});
