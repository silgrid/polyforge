import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { RunsScope } from '@polyforge/contract';
import {
  SessionStore,
  dashboardUsage,
  type DashboardUsageSource,
  type Harness,
  type Session,
} from '@polyforge/session/host';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const DAY0 = Date.UTC(2026, 11, 29, 0, 0, 0);
const DAY1 = DAY0 + DAY;
const DAY2 = DAY0 + 2 * DAY;
const DAY3 = DAY0 + 3 * DAY;

type TurnUsage = { input: number; output: number; cacheRead: number; cacheWrite: number };

function openFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pf-dash-usage-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const wsOne = join(root, 'ws-one');
  const wsTwo = join(root, 'ws-two');
  mkdirSync(wsOne, { recursive: true });
  mkdirSync(wsTwo, { recursive: true });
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
    agent?: string;
    project?: string;
    startedBy?: string;
    timer?: string;
    step?: string;
    butler?: string;
    workflow?: string;
    model?: string;
    usage?: TurnUsage;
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
        ...(input.model ? { model: input.model } : {}),
        ...(input.usage ? { usage: input.usage } : {}),
      });
    }
  }

  function addLink(from: string, to: string, at: number) {
    writeTurnRow({ at, from, to });
  }

  function makeSource(overrides: Partial<DashboardUsageSource> = {}): DashboardUsageSource {
    return {
      state,
      store,
      workspaceProjects: cwd => (cwd === wsOne ? ['team/shop'] : cwd === wsTwo ? ['team/shop', 'team/order'] : []),
      agentName: id => (id === 'review' ? '代码审查' : undefined),
      ...overrides,
    };
  }

  return { state, wsOne, wsTwo, store, setCreatedAt, addTurn, addLink, makeSource };
}

test('dashboardUsage buckets by turn end across midnight, splits model switches, merges handover chains to tail, and sums totals exactly', t => {
  const f = openFixture(t);

  const main = f.store.create('claude', f.wsOne);
  f.setCreatedAt(main, DAY0 + HOUR);
  f.store.update(main, { title: '商城改版' });

  const chainHead = f.store.create('claude', f.wsOne, {
    agent: { id: 'coder', name: '写代码', project: 'team/shop', prompt: '' },
  });
  const chainTail = f.store.create('codex', f.wsOne, {
    agent: { id: 'coder', name: '写代码', project: 'team/shop', prompt: '' },
  });
  f.setCreatedAt(chainHead, DAY0 + 2 * HOUR);
  f.setCreatedAt(chainTail, DAY1 + 2 * HOUR);
  f.store.update(chainHead, { archived: true, handedTo: chainTail.id, title: '结算页改造' });
  f.store.update(chainTail, { continues: chainHead.id, title: '结算页改造' });

  const recorded: TurnUsage[] = [];
  const track = (usage: TurnUsage) => {
    recorded.push(usage);
    return usage;
  };

  f.addTurn({
    turn: 'before-range',
    session: main.id,
    harness: 'claude',
    at: DAY0 - 2 * HOUR,
    end: DAY0 - MIN,
    how: 'done',
    model: 'claude-sonnet-4-5',
    usage: { input: 999, output: 99, cacheRead: 9999, cacheWrite: 9 },
  });

  f.addTurn({
    turn: 'cross-midnight',
    session: main.id,
    harness: 'claude',
    at: DAY0 + 23 * HOUR + 50 * MIN,
    end: DAY1 + 10 * MIN,
    how: 'done',
    model: 'claude-sonnet-4-5',
    usage: track({ input: 1000, output: 200, cacheRead: 5000, cacheWrite: 300 }),
  });

  f.addTurn({
    turn: 'same-model-1',
    session: main.id,
    harness: 'claude',
    at: DAY1 + 2 * HOUR,
    end: DAY1 + 2 * HOUR + 5 * MIN,
    how: 'done',
    model: 'claude-sonnet-4-5',
    usage: track({ input: 1500, output: 300, cacheRead: 4000, cacheWrite: 100 }),
  });

  f.addTurn({
    turn: 'switched-model',
    session: main.id,
    harness: 'claude',
    at: DAY1 + 3 * HOUR,
    end: DAY1 + 3 * HOUR + 5 * MIN,
    how: 'done',
    model: 'claude-opus-4-5',
    usage: track({ input: 2000, output: 500, cacheRead: 8000, cacheWrite: 400 }),
  });

  f.addTurn({
    turn: 'chain-head-day0',
    session: chainHead.id,
    harness: 'claude',
    at: DAY0 + 4 * HOUR,
    end: DAY0 + 4 * HOUR + 10 * MIN,
    how: 'done',
    agent: 'coder',
    project: 'team/shop',
    model: 'claude-sonnet-4-5',
    usage: track({ input: 800, output: 150, cacheRead: 3000, cacheWrite: 200 }),
  });

  f.addTurn({
    turn: 'chain-head-day1',
    session: chainHead.id,
    harness: 'claude',
    at: DAY1 + 1 * HOUR,
    end: DAY1 + 1 * HOUR + 10 * MIN,
    how: 'done',
    agent: 'coder',
    project: 'team/shop',
    model: 'claude-sonnet-4-5',
    usage: track({ input: 600, output: 120, cacheRead: 2500, cacheWrite: 150 }),
  });

  f.addTurn({
    turn: 'chain-tail-same-harness',
    session: chainTail.id,
    harness: 'claude',
    at: DAY1 + 4 * HOUR,
    end: DAY1 + 4 * HOUR + 10 * MIN,
    how: 'done',
    agent: 'coder',
    project: 'team/shop',
    model: 'claude-sonnet-4-5',
    usage: track({ input: 400, output: 80, cacheRead: 1500, cacheWrite: 50 }),
  });

  f.addTurn({
    turn: 'chain-tail-codex',
    session: chainTail.id,
    harness: 'codex',
    at: DAY1 + 5 * HOUR,
    end: DAY1 + 5 * HOUR + 10 * MIN,
    how: 'done',
    agent: 'coder',
    project: 'team/shop',
    model: 'gpt-5.3-codex',
    usage: track({ input: 1200, output: 250, cacheRead: 6000, cacheWrite: 350 }),
  });

  f.addLink('gone-head', 'gone-tail', DAY2 + HOUR);
  f.addTurn({
    turn: 'gone-1',
    session: 'gone-head',
    harness: 'pi',
    at: DAY2 + 30 * MIN,
    end: DAY2 + 40 * MIN,
    how: 'done',
    agent: 'review',
    project: 'team/order',
    model: 'glm-5',
    usage: track({ input: 700, output: 140, cacheRead: 2000, cacheWrite: 110 }),
  });
  f.addTurn({
    turn: 'gone-2',
    session: 'gone-tail',
    harness: 'pi',
    at: DAY2 + 2 * HOUR,
    end: DAY2 + 2 * HOUR + 5 * MIN,
    how: 'done',
    agent: 'review',
    project: 'team/order',
    model: 'glm-5',
    usage: track({ input: 300, output: 60, cacheRead: 1000, cacheWrite: 90 }),
  });

  f.addTurn({
    turn: 'at-upper-edge',
    session: main.id,
    harness: 'claude',
    at: DAY3 - 5 * MIN,
    end: DAY3,
    how: 'done',
    model: 'claude-sonnet-4-5',
    usage: { input: 555, output: 55, cacheRead: 5555, cacheWrite: 5 },
  });

  const reply = dashboardUsage(f.makeSource(), [DAY0, DAY1, DAY2, DAY3]);
  assert.equal(reply.silent, 0);

  const mainDay1 = reply.rows.filter(row => row.session === main.id && row.slot === 1);
  assert.equal(mainDay1.length, 2);
  assert.deepEqual(
    mainDay1.find(row => row.model === 'claude-sonnet-4-5'),
    {
      slot: 1,
      session: main.id,
      title: '商城改版',
      harness: 'claude',
      model: 'claude-sonnet-4-5',
      kind: 'main',
      project: 'team/shop',
      turns: 2,
      input: 2500,
      output: 500,
      cacheRead: 9000,
      cacheWrite: 400,
    },
  );
  assert.deepEqual(
    mainDay1.find(row => row.model === 'claude-opus-4-5'),
    {
      slot: 1,
      session: main.id,
      title: '商城改版',
      harness: 'claude',
      model: 'claude-opus-4-5',
      kind: 'main',
      project: 'team/shop',
      turns: 1,
      input: 2000,
      output: 500,
      cacheRead: 8000,
      cacheWrite: 400,
    },
  );
  assert.equal(reply.rows.some(row => row.session === main.id && row.slot === 0), false);

  assert.equal(reply.rows.some(row => row.session === chainHead.id), false);
  const chainDay0 = reply.rows.find(row => row.session === chainTail.id && row.slot === 0);
  assert.deepEqual(chainDay0, {
    slot: 0,
    session: chainTail.id,
    title: '结算页改造',
    harness: 'claude',
    model: 'claude-sonnet-4-5',
    agent: { id: 'coder', name: '写代码' },
    kind: 'agent',
    project: 'team/shop',
    turns: 1,
    input: 800,
    output: 150,
    cacheRead: 3000,
    cacheWrite: 200,
  });

  const chainDay1Claude = reply.rows.find(row => row.session === chainTail.id && row.slot === 1 && row.harness === 'claude');
  assert.deepEqual(chainDay1Claude, {
    slot: 1,
    session: chainTail.id,
    title: '结算页改造',
    harness: 'claude',
    model: 'claude-sonnet-4-5',
    agent: { id: 'coder', name: '写代码' },
    kind: 'agent',
    project: 'team/shop',
    turns: 2,
    input: 1000,
    output: 200,
    cacheRead: 4000,
    cacheWrite: 200,
  });

  const chainDay1Codex = reply.rows.find(row => row.session === chainTail.id && row.slot === 1 && row.harness === 'codex');
  assert.deepEqual(chainDay1Codex, {
    slot: 1,
    session: chainTail.id,
    title: '结算页改造',
    harness: 'codex',
    model: 'gpt-5.3-codex',
    agent: { id: 'coder', name: '写代码' },
    kind: 'agent',
    project: 'team/shop',
    turns: 1,
    input: 1200,
    output: 250,
    cacheRead: 6000,
    cacheWrite: 350,
  });

  const goneRow = reply.rows.find(row => row.session === 'gone-tail');
  assert.deepEqual(goneRow, {
    slot: 2,
    session: 'gone-tail',
    title: '已删的会话',
    harness: 'pi',
    model: 'glm-5',
    agent: { id: 'review', name: '代码审查' },
    kind: 'agent',
    project: 'team/order',
    turns: 2,
    input: 1000,
    output: 200,
    cacheRead: 3000,
    cacheWrite: 200,
    gone: true,
  });

  const sumRows = reply.rows.reduce(
    (acc, row) => ({
      input: acc.input + row.input,
      output: acc.output + row.output,
      cacheRead: acc.cacheRead + row.cacheRead,
      cacheWrite: acc.cacheWrite + row.cacheWrite,
    }),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  );
  const sumRecorded = recorded.reduce(
    (acc, row) => ({
      input: acc.input + row.input,
      output: acc.output + row.output,
      cacheRead: acc.cacheRead + row.cacheRead,
      cacheWrite: acc.cacheWrite + row.cacheWrite,
    }),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  );
  assert.deepEqual(sumRows, sumRecorded);
});

test('dashboardUsage applies project rules, classifies session kinds, attaches ticket refs, counts silent turns, skips unfinished turns, and reports since', t => {
  const f = openFixture(t);

  const mainOne = f.store.create('claude', f.wsOne);
  f.store.update(mainOne, { title: '单项目主会话' });
  const mainTwo = f.store.create('claude', f.wsTwo);
  f.store.update(mainTwo, { title: '双项目主会话' });

  const draftAgent = f.store.create('claude', f.wsOne, {
    agent: { id: 'authoring', name: '编辑智能体', prompt: '' },
  });
  const draftWorkflow = f.store.create('pi', f.wsOne, undefined, { kind: 'workflow', workflow: { id: 'wf_1' } });
  const liaison = f.store.create('pi', f.wsOne, {
    agent: { id: 'liaison', name: '联络员', prompt: '' },
  });

  const adhocHead = f.store.create('codex', f.wsOne, { startedBy: mainOne.id });
  const adhocTail = f.store.create('codex', f.wsOne);
  f.store.update(adhocHead, { archived: true, handedTo: adhocTail.id });
  f.store.update(adhocTail, { continues: adhocHead.id });

  const ticketStep = f.store.create('claude', f.wsTwo);
  ticketStep.dispatch = 'step';
  const runStep = f.store.create('claude', f.wsTwo);
  runStep.dispatch = 'step';

  const ticketButler = f.store.create('pi', f.wsTwo, undefined, {
    kind: 'butler',
    butler: { cell: 'team', project: 'order', generation: 1, wi: 'wi_502' },
  });
  const runButler = f.store.create('claude', f.wsTwo, undefined, {
    kind: 'butler',
    butler: { cell: RunsScope.hub, project: RunsScope.project, generation: 1, wi: 'run_7' },
  });

  const u = (n: number): TurnUsage => ({ input: n * 100, output: n * 10, cacheRead: n * 50, cacheWrite: n * 5 });
  const firstAt = DAY1 + HOUR;

  f.addTurn({ turn: 't-main-1', session: mainOne.id, harness: 'claude', at: firstAt, end: firstAt + 5 * MIN, how: 'done', usage: u(1) });
  f.addTurn({ turn: 't-main-2', session: mainTwo.id, harness: 'claude', at: DAY1 + 2 * HOUR, end: DAY1 + 2 * HOUR + 5 * MIN, how: 'done', usage: u(2) });
  f.addTurn({ turn: 't-draft-agent', session: draftAgent.id, harness: 'claude', at: DAY1 + 3 * HOUR, end: DAY1 + 3 * HOUR + 5 * MIN, how: 'done', agent: 'authoring', usage: u(3) });
  f.addTurn({ turn: 't-draft-wf', session: draftWorkflow.id, harness: 'pi', at: DAY1 + 4 * HOUR, end: DAY1 + 4 * HOUR + 5 * MIN, how: 'done', workflow: 'wf_1', usage: u(4) });
  f.addTurn({ turn: 't-liaison', session: liaison.id, harness: 'pi', at: DAY1 + 5 * HOUR, end: DAY1 + 5 * HOUR + 5 * MIN, how: 'done', agent: 'liaison', usage: u(5) });
  f.addTurn({ turn: 't-adhoc', session: adhocTail.id, harness: 'codex', at: DAY1 + 6 * HOUR, end: DAY1 + 6 * HOUR + 5 * MIN, how: 'done', usage: u(6) });
  f.addTurn({ turn: 't-step-wi', session: ticketStep.id, harness: 'claude', at: DAY1 + 7 * HOUR, end: DAY1 + 7 * HOUR + 5 * MIN, how: 'done', step: 'team/wi_101/code', usage: u(7) });
  f.addTurn({ turn: 't-step-run', session: runStep.id, harness: 'claude', at: DAY1 + 8 * HOUR, end: DAY1 + 8 * HOUR + 5 * MIN, how: 'done', step: `${RunsScope.hub}/run_7/check`, usage: u(8) });
  f.addTurn({ turn: 't-butler-wi', session: ticketButler.id, harness: 'pi', at: DAY1 + 9 * HOUR, end: DAY1 + 9 * HOUR + 5 * MIN, how: 'done', butler: 'team/wi_502', project: 'team/order', usage: u(9) });
  f.addTurn({ turn: 't-butler-run', session: runButler.id, harness: 'claude', at: DAY1 + 10 * HOUR, end: DAY1 + 10 * HOUR + 5 * MIN, how: 'done', butler: `${RunsScope.hub}/run_7`, usage: u(10) });

  f.addTurn({ turn: 't-silent-1', session: mainOne.id, harness: 'claude', at: DAY1 + 11 * HOUR, end: DAY1 + 11 * HOUR + 5 * MIN, how: 'done' });
  f.addTurn({ turn: 't-silent-2', session: mainTwo.id, harness: 'claude', at: DAY2 + HOUR, end: DAY2 + HOUR + 5 * MIN, how: 'failed' });
  f.addTurn({ turn: 't-silent-outside', session: mainOne.id, harness: 'claude', at: DAY3 + HOUR, end: DAY3 + HOUR + 5 * MIN, how: 'done' });
  f.addTurn({ turn: 't-unfinished', session: mainOne.id, harness: 'claude', at: DAY2 + 2 * HOUR });

  const reply = dashboardUsage(
    f.makeSource({
      stepOf: id => (id === ticketStep.id ? { hub: 'team', wi: 'wi_101' } : id === runStep.id ? { hub: RunsScope.hub, wi: 'run_7' } : undefined),
      placeOf: (hub, wi) => (hub === 'team' && wi === 'wi_101' ? 'team/shop' : hub === RunsScope.hub && wi === 'run_7' ? 'team/ops' : undefined),
    }),
    [DAY0, DAY1, DAY2, DAY3],
  );

  assert.equal(reply.since, firstAt);
  assert.equal(reply.silent, 2);
  assert.equal(reply.rows.some(row => row.slot === 0), false);
  assert.equal(reply.rows.some(row => row.slot === 2), false);

  const bySession = new Map(reply.rows.map(row => [row.session, row]));
  assert.equal(bySession.get(mainOne.id)?.kind, 'main');
  assert.equal(bySession.get(mainOne.id)?.project, 'team/shop');
  assert.equal(bySession.get(mainOne.id)?.turns, 1);

  assert.equal(bySession.get(mainTwo.id)?.kind, 'main');
  assert.equal(bySession.get(mainTwo.id)?.project, undefined);

  assert.equal(bySession.get(draftAgent.id)?.kind, 'main');
  assert.equal(bySession.get(draftAgent.id)?.agent, undefined);
  assert.equal(bySession.get(draftWorkflow.id)?.kind, 'main');
  assert.equal(bySession.get(draftWorkflow.id)?.agent, undefined);

  assert.equal(bySession.get(liaison.id)?.kind, 'agent');
  assert.deepEqual(bySession.get(liaison.id)?.agent, { id: 'liaison', name: '联络员' });
  assert.equal(bySession.get(liaison.id)?.project, undefined);

  assert.equal(bySession.get(adhocTail.id)?.kind, 'agent');
  assert.equal(bySession.get(adhocTail.id)?.agent, undefined);
  assert.equal(bySession.get(adhocTail.id)?.project, 'team/shop');

  assert.equal(bySession.get(ticketStep.id)?.kind, 'step');
  assert.equal(bySession.get(ticketStep.id)?.project, 'team/shop');
  assert.equal(bySession.get(ticketStep.id)?.hub, 'team');
  assert.equal(bySession.get(ticketStep.id)?.wi, 'wi_101');

  assert.equal(bySession.get(runStep.id)?.kind, 'step');
  assert.equal(bySession.get(runStep.id)?.project, 'team/ops');
  assert.equal(bySession.get(runStep.id)?.hub, undefined);
  assert.equal(bySession.get(runStep.id)?.wi, undefined);

  assert.equal(bySession.get(ticketButler.id)?.kind, 'butler');
  assert.equal(bySession.get(ticketButler.id)?.project, 'team/order');
  assert.equal(bySession.get(ticketButler.id)?.hub, 'team');
  assert.equal(bySession.get(ticketButler.id)?.wi, 'wi_502');

  assert.equal(bySession.get(runButler.id)?.kind, 'butler');
  assert.equal(bySession.get(runButler.id)?.project, 'team/ops');
  assert.equal(bySession.get(runButler.id)?.hub, undefined);
  assert.equal(bySession.get(runButler.id)?.wi, undefined);
});

test('dashboardUsage classifies deleted step, butler, ad-hoc agent, and draft sessions from turn records', t => {
  const f = openFixture(t);
  const u = (n: number): TurnUsage => ({ input: n * 100, output: n * 10, cacheRead: n * 20, cacheWrite: n * 5 });

  f.addTurn({
    turn: 'del-step',
    session: 'gone-step',
    harness: 'claude',
    at: DAY1 + HOUR,
    end: DAY1 + HOUR + 5 * MIN,
    how: 'done',
    step: 'team/wi_201/code',
    usage: u(1),
  });
  f.addTurn({
    turn: 'del-butler-wi',
    session: 'gone-butler-wi',
    harness: 'pi',
    at: DAY1 + 2 * HOUR,
    end: DAY1 + 2 * HOUR + 5 * MIN,
    how: 'done',
    butler: 'team/wi_202',
    project: 'team/order',
    usage: u(2),
  });
  f.addTurn({
    turn: 'del-butler-run',
    session: 'gone-butler-run',
    harness: 'claude',
    at: DAY1 + 3 * HOUR,
    end: DAY1 + 3 * HOUR + 5 * MIN,
    how: 'done',
    butler: `${RunsScope.hub}/run_9`,
    usage: u(3),
  });
  f.addTurn({
    turn: 'del-adhoc',
    session: 'gone-adhoc',
    harness: 'codex',
    at: DAY1 + 4 * HOUR,
    end: DAY1 + 4 * HOUR + 5 * MIN,
    how: 'done',
    startedBy: 'parent-1',
    project: 'team/shop',
    usage: u(4),
  });
  f.addTurn({
    turn: 'del-draft-wf',
    session: 'gone-draft-wf',
    harness: 'pi',
    at: DAY1 + 5 * HOUR,
    end: DAY1 + 5 * HOUR + 5 * MIN,
    how: 'done',
    workflow: 'wf_2',
    usage: u(5),
  });
  f.addTurn({
    turn: 'del-draft-agent',
    session: 'gone-draft-agent',
    harness: 'claude',
    at: DAY1 + 6 * HOUR,
    end: DAY1 + 6 * HOUR + 5 * MIN,
    how: 'done',
    agent: 'authoring',
    usage: u(6),
  });

  const reply = dashboardUsage(
    f.makeSource({
      placeOf: (hub, wi) => (hub === 'team' && wi === 'wi_201' ? 'team/shop' : hub === RunsScope.hub && wi === 'run_9' ? 'team/ops' : undefined),
    }),
    [DAY0, DAY1, DAY2],
  );

  const bySession = new Map(reply.rows.map(row => [row.session, row]));
  assert.deepEqual(
    {
      kind: bySession.get('gone-step')?.kind,
      project: bySession.get('gone-step')?.project,
      hub: bySession.get('gone-step')?.hub,
      wi: bySession.get('gone-step')?.wi,
      gone: bySession.get('gone-step')?.gone,
    },
    { kind: 'step', project: 'team/shop', hub: 'team', wi: 'wi_201', gone: true },
  );
  assert.deepEqual(
    {
      kind: bySession.get('gone-butler-wi')?.kind,
      project: bySession.get('gone-butler-wi')?.project,
      hub: bySession.get('gone-butler-wi')?.hub,
      wi: bySession.get('gone-butler-wi')?.wi,
      gone: bySession.get('gone-butler-wi')?.gone,
    },
    { kind: 'butler', project: 'team/order', hub: 'team', wi: 'wi_202', gone: true },
  );
  assert.deepEqual(
    {
      kind: bySession.get('gone-butler-run')?.kind,
      project: bySession.get('gone-butler-run')?.project,
      hub: bySession.get('gone-butler-run')?.hub,
      wi: bySession.get('gone-butler-run')?.wi,
      gone: bySession.get('gone-butler-run')?.gone,
    },
    { kind: 'butler', project: 'team/ops', hub: undefined, wi: undefined, gone: true },
  );
  assert.deepEqual(
    {
      kind: bySession.get('gone-adhoc')?.kind,
      agent: bySession.get('gone-adhoc')?.agent,
      project: bySession.get('gone-adhoc')?.project,
      gone: bySession.get('gone-adhoc')?.gone,
    },
    { kind: 'agent', agent: undefined, project: 'team/shop', gone: true },
  );
  assert.equal(bySession.get('gone-draft-wf')?.kind, 'main');
  assert.equal(bySession.get('gone-draft-wf')?.gone, true);
  assert.equal(bySession.get('gone-draft-agent')?.kind, 'main');
  assert.equal(bySession.get('gone-draft-agent')?.agent, undefined);
  assert.equal(bySession.get('gone-draft-agent')?.gone, true);
});
