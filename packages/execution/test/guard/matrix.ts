import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  Guard, Slots, type Change, type Crashpoint, type DecisionComment, type GuardOptions,
  type LaneSnapshot, type Run,
} from '../../src/guard/index.ts';

const lane: LaneSnapshot = { project: 'p', header: { lane: 'matrix', max_rework: 1, steps: [
  { id: 'a', run: 'session' }, { id: 'b', run: 'session' },
  { id: 'sync', run: 'tool:sync' }, { id: 'publish', run: 'tool:publish' }, { id: 'merge', run: 'tool:merge' },
] } };
const start = { kind: 'step.started', step: 'a', session: 's' } as const;
const end = { kind: 'step.ended', session: 's' } as const;
const back = { kind: 'decision', action: 'rework', target: 'a', why: 'red', evidence: ['log'] } as const;
const park = { kind: 'decision', action: 'park', why: 'ask' } as const;
const crash = new Error('power off');

type Scenario = {
  name: string;
  before: Change[];
  change: Change | 'open' | 'restart' | 'expire';
};
const cases: Scenario[] = [
  { name: 'open', before: [], change: 'open' },
  { name: 'session dispatch', before: [], change: start },
  { name: 'session exit', before: [start], change: end },
  { name: 'handoff', before: [start], change: { ...end, kind: 'step.handed_off' } },
  { name: 'orphan', before: [start], change: 'restart' },
  { name: 'deadline', before: [start], change: 'expire' },
  { name: 'next', before: [start, end], change: { kind: 'decision', action: 'next', target: 'b', why: 'review' } },
  { name: 'back', before: [start, end], change: { ...back, evidence: ['first'] } },
  { name: 'limit', before: [{ ...back, evidence: ['first'] }, start, end], change: { ...back, evidence: ['second'] } },
  { name: 'limit released', before: [{ ...back, evidence: ['first'] }, start, end], change: { ...back, evidence: ['second'], released: true } },
  { name: 'park', before: [start, end], change: park },
  { name: 'resume', before: [park], change: { kind: 'run.resumed' } },
  { name: 'done', before: [start, end], change: { kind: 'decision', action: 'done', why: 'landed' } },
  { name: 'fail', before: [start, end], change: { kind: 'decision', action: 'fail', why: 'failed' } },
];
for (const tool of ['sync', 'publish', 'merge'] as const) {
  const started = { kind: 'tool.started', tool } as const;
  cases.push(
    { name: `${tool} start`, before: [], change: started },
    { name: `${tool} complete`, before: [started], change: { kind: 'tool.done', tool, result: { head: 'abc' } } },
    { name: `${tool} interrupted`, before: [started], change: 'restart' },
  );
}

const cuts: Crashpoint[] = ['beforeAppend', 'afterAppend', 'afterSnapshot', 'afterEvent'];
for (const scenario of cases) {
  const points = [...cuts];
  if (scenario.name === 'orphan' || scenario.name === 'deadline') points.push('afterStop');
  for (const cut of points) test(`${scenario.name} / ${cut} / restart twice`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const root = mkdtempSync(join(tmpdir(), 'guard-matrix-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, 'w/run.json');
    const snapshot = (): Run => JSON.parse(readFileSync(path, 'utf8'));
    const comments = new Map<number, DecisionComment>();
    const events: string[] = [];
    const stopped = new Set<string>();
    const hit = Promise.withResolvers<void>();
    let armed = false;
    const options: GuardOptions = {
      root, hub: 'h', stepTimeoutMs: 1000, slots: new Slots({ job: 1, task: 1, heavy: 1 }),
      stop: async (wi, session) => { stopped.add(`${wi}/${session}`); },
      pendingwrites: { enqueue: async comment => {
        if (comments.has(comment.ledgerSeq)) assert.deepEqual(comment, comments.get(comment.ledgerSeq));
        comments.set(comment.ledgerSeq, comment);
      } },
      bus: { publish(topic, kind, data) {
        assert.equal(topic, 'run/h/w');
        assert.equal((data as Run).seq, snapshot().seq);
        events.push(kind);
      } },
      crashpoint(point) {
        if (armed && point === cut) {
          armed = false;
          hit.resolve();
          throw crash;
        }
      },
    };
    const g = new Guard(options);
    const { before, change } = scenario;
    const open = () => g.open('w', lane, { skip: ['one'] });
    if (change !== 'open') await open();
    for (const c of before) await g.apply('w', c, g.get('w'));
    const oldSeq = g.ledger('w').length;
    events.length = 0;
    armed = true;
    if (change === 'expire') {
      t.mock.timers.tick(1000);
      await hit.promise;
    } else {
      const operation = change === 'open' ? open() : change === 'restart' ? new Guard(options).recover()
        : g.apply('w', change, g.get('w'));
      await assert.rejects(operation, e => e === crash);
    }
    assert.equal(armed, false);
    const appended = cut !== 'beforeAppend' && cut !== 'afterStop';
    const saved = cut === 'afterSnapshot' || cut === 'afterEvent';
    const seq = oldSeq + Number(appended);
    assert.equal(g.ledger('w').length, seq);
    assert.equal(existsSync(path) ? snapshot().seq : 0, oldSeq + Number(saved));
    assert.equal(events.length, Number(cut === 'afterEvent'));
    if (seq) {
      // A stale or incomplete snapshot cannot override the committed prefix.
      writeFileSync(path, '{');
      appendFileSync(join(root, 'w/ledger.jsonl'), Buffer.from([123, 34, 0xe4, 0xb8]));
    }
    let first: Run | undefined;
    for (let i = 0; i < 2; i++) {
      events.length = 0;
      const restarted = new Guard(options);
      await restarted.recover();
      if (!seq) {
        assert.deepEqual(restarted.list(), []);
        assert.deepEqual(events, []);
        continue;
      }
      const actual = restarted.get('w');
      assert.deepEqual(snapshot(), actual);
      if (first) assert.deepEqual(actual, first);
      first = actual;
      assert.deepEqual(actual.lane, lane);
      assert.deepEqual(actual.settings, { skip: ['one'] });
      const ledger = restarted.ledger('w');
      const interrupted = ledger[seq - 1].change;
      const inFlight = interrupted.kind === 'step.started' || interrupted.kind === 'tool.started';
      assert.equal(actual.seq, seq + Number(inFlight));
      assert.deepEqual(ledger.map(e => e.seq), Array.from({ length: actual.seq }, (_, j) => j + 1));
      if (inFlight || (appended && change === 'restart')) {
        const last = ledger.at(-1)!.change;
        assert.ok(last.kind === 'step.ended' || last.kind === 'tool.done');
        assert.equal(last.cause, 'station_restart');
      } else if (appended && change === 'expire') assert.equal(interrupted.kind, 'step.overtime');
      else if (appended && typeof change !== 'string') assert.deepEqual(interrupted, change);
      assert.equal(stopped.has('w/s'), inFlight && interrupted.kind === 'step.started' ||
        (appended && (scenario.name === 'orphan' || scenario.name === 'deadline')));
      assert.deepEqual([...comments.keys()], ledger.filter(e => e.change.kind === 'decision').map(e => e.seq));
      assert.equal(actual.session, undefined);
      assert.equal(actual.tool, undefined);
      if (actual.status === 'active') {
        assert.equal(actual.awaiting, 'butler');
        assert.equal(events.at(-1), 'run.recovered');
      } else assert.deepEqual(events, []);
      if (scenario.name === 'limit released' && appended) {
        assert.equal(actual.status, 'active');
        assert.equal(actual.rework, 2);
      }
    }
  });
}


const memberLane: LaneSnapshot = { project: 'p', header: { lane: 'members', steps: [
  { id: 'alpha', run: 'session' }, { id: 'beta', run: 'session' }, { id: 'gamma', run: 'session' },
  { id: 'sync', run: 'tool:sync' }, { id: 'lit', run: 'tool:sync', brief: 'lit.md' },
] } };
const arrived = [{ role: 'user', content: 'hello' }];
const memberNames = ['alpha', 'beta', 'gamma', 'lit'];

function memberGuard(t: TestContext, root: string, cut: Crashpoint,
  messages: () => readonly unknown[] = () => arrived) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events: string[] = [];
  const stopped: string[] = [];
  const hit = Promise.withResolvers<void>();
  let armed = false;
  const options: GuardOptions = {
    root, hub: 'h', stepTimeoutMs: 1000, slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stop: async (wi, session) => { stopped.push(`${wi}/${session}`); },
    pendingwrites: { enqueue: async () => {} },
    bus: { publish(_, kind) { events.push(kind); } },
    sessionMessages: messages,
    crashpoint(point) {
      if (armed && point === cut) {
        armed = false;
        hit.resolve();
        throw crash;
      }
    },
  };
  return { options, events, stopped, hit, arm: () => { armed = true; }, get armed() { return armed; } };
}

for (const cut of ['beforeMemberWrite', 'afterMemberWrite'] as const) test(`member file write / ${cut} / restart twice`, async t => {
  const root = mkdtempSync(join(tmpdir(), 'guard-members-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const memberFile = join(root, '.members/w.json');
  const f = memberGuard(t, root, cut);
  const g = new Guard(f.options);
  f.arm();
  await assert.rejects(g.open('w', memberLane, { skip: ['one'] }), e => e === crash);
  assert.equal(f.armed, false);
  assert.equal(g.ledger('w').length, 1);
  assert.equal(existsSync(memberFile), cut === 'afterMemberWrite');
  const written = existsSync(memberFile) ? JSON.parse(readFileSync(memberFile, 'utf8')) : undefined;
  let firstRun: Run | undefined;
  let firstMembers: unknown;
  for (let i = 0; i < 2; i++) {
    f.events.length = 0;
    const restarted = new Guard(f.options);
    await restarted.recover();
    const run = restarted.get('w');
    const members = JSON.parse(readFileSync(memberFile, 'utf8'));
    assert.deepEqual(Object.keys(members.agents).sort(), memberNames);
    assert.ok(members.butler);
    assert.deepEqual(members.woken, {});
    assert.equal(run.seq, 1);
    assert.equal(run.step, '');
    if (written) assert.deepEqual(members, written);
    if (firstRun) {
      assert.deepEqual(run, firstRun);
      assert.deepEqual(members, firstMembers);
    }
    firstRun = run;
    firstMembers = members;
    assert.equal(f.events.includes('member.failed'), false);
    assert.equal(f.events.at(-1), 'run.recovered');
  }
});

for (const cut of ['beforeMemberWrite', 'afterMemberWrite'] as const) test(`woken member write / ${cut} / restart twice`, async t => {
  const root = mkdtempSync(join(tmpdir(), 'guard-woken-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const memberFile = join(root, '.members/w.json');
  const f = memberGuard(t, root, cut);
  const g = new Guard(f.options);
  await g.open('w', memberLane, {});
  f.arm();
  await assert.rejects(g.setWoken('w', 'beta', { session: 'wake-1', model: 'model-1' }), e => e === crash);
  assert.equal(f.armed, false);
  const crashed = JSON.parse(readFileSync(memberFile, 'utf8'));
  assert.equal('beta' in crashed.woken, cut === 'afterMemberWrite');
  let firstRun: Run | undefined;
  let firstMembers: unknown;
  for (let i = 0; i < 2; i++) {
    f.events.length = 0;
    const restarted = new Guard(f.options);
    await restarted.recover();
    const run = restarted.get('w');
    const members = JSON.parse(readFileSync(memberFile, 'utf8'));
    if (cut === 'afterMemberWrite') {
      assert.equal(members.woken.beta.session, 'wake-1');
      assert.equal(members.woken.beta.seq, 1);
      assert.equal(members.woken.beta.at, crashed.woken.beta.at);
      assert.equal(members.woken.beta.model, 'model-1');
      assert.equal(members.woken.beta.live, false);
      assert.deepEqual(restarted.view('wake-1'), { wi: 'w', step: 'beta', round: 0, session: 'wake-1' });
      assert.equal(f.events.includes('member.failed'), i === 0);
      assert.deepEqual(restarted.interruptedMembers(), i === 0 ? [{
        wi: 'w', step: 'beta', session: 'wake-1', seq: 1, at: crashed.woken.beta.at, model: 'model-1',
        cause: 'station_restart',
      }] : []);
    } else {
      assert.deepEqual(members.woken, {});
      assert.equal(restarted.view('wake-1'), undefined);
      assert.equal(f.events.includes('member.failed'), false);
    }
    if (firstRun) {
      assert.deepEqual(run, firstRun);
      assert.deepEqual(members, firstMembers);
    }
    firstRun = run;
    firstMembers = members;
  }
});

test('woken member with an empty session / afterMemberWrite / restart twice', async t => {
  const root = mkdtempSync(join(tmpdir(), 'guard-empty-woken-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const memberFile = join(root, '.members/w.json');
  const f = memberGuard(t, root, 'afterMemberWrite', () => []);
  const g = new Guard(f.options);
  await g.open('w', memberLane, {});
  f.arm();
  await assert.rejects(g.setWoken('w', 'gamma', { session: 'wake-empty', model: 'model-1' }), e => e === crash);
  assert.equal(JSON.parse(readFileSync(memberFile, 'utf8')).woken.gamma.session, 'wake-empty');
  let firstRun: Run | undefined;
  let firstMembers: unknown;
  for (let i = 0; i < 2; i++) {
    f.events.length = 0;
    const restarted = new Guard(f.options);
    await restarted.recover();
    const run = restarted.get('w');
    const members = JSON.parse(readFileSync(memberFile, 'utf8'));
    assert.deepEqual(members.woken, {});
    assert.equal(restarted.view('wake-empty'), undefined);
    assert.equal(f.events.includes('member.failed'), false);
    if (firstRun) {
      assert.deepEqual(run, firstRun);
      assert.deepEqual(members, firstMembers);
    }
    firstRun = run;
    firstMembers = members;
  }
});

for (const cut of ['beforeAppend', 'afterAppend', 'afterSnapshot', 'afterEvent', 'beforeMemberWrite', 'afterMemberWrite'] as const)
test(`promotion / ${cut} / restart twice`, async t => {
  const root = mkdtempSync(join(tmpdir(), 'guard-promote-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const memberFile = join(root, '.members/w.json');
  const f = memberGuard(t, root, cut);
  const g = new Guard(f.options);
  await g.open('w', memberLane, {});
  await g.apply('w', { kind: 'step.started', step: 'alpha', session: 's1', model: 'm1' }, g.get('w'));
  await g.apply('w', { kind: 'step.ended', session: 's1' }, g.get('w'));
  await g.setWoken('w', 'beta', { session: 'wake-2', model: 'm2' });
  f.arm();
  await assert.rejects(g.apply('w', { kind: 'step.started', step: 'beta', session: 'wake-2', model: 'm2' }, g.get('w')),
    e => e === crash);
  assert.equal(f.armed, false);
  const promoted = cut !== 'beforeAppend';
  let firstRun: Run | undefined;
  let firstMembers: unknown;
  for (let i = 0; i < 2; i++) {
    f.events.length = 0;
    const restarted = new Guard(f.options);
    await restarted.recover();
    const run = restarted.get('w');
    const members = JSON.parse(readFileSync(memberFile, 'utf8'));
    const ledger = restarted.ledger('w');
    if (promoted) {
      assert.equal(run.step, 'beta');
      assert.equal(run.round, 2);
      assert.equal(run.awaiting, 'butler');
      assert.equal(run.session, undefined);
      assert.equal(ledger.filter(e => e.change.kind === 'step.started' && e.change.step === 'beta').length, 1);
      assert.deepEqual(ledger.at(-1)!.change, { kind: 'step.ended', session: 'wake-2', cause: 'station_restart' });
      assert.equal(ledger.length, 5);
      assert.deepEqual(members.woken, {});
      assert.equal(f.events.includes('member.failed'), false);
      assert.equal(restarted.view('wake-2'), undefined);
    } else {
      assert.equal(run.step, 'alpha');
      assert.equal(run.round, 1);
      assert.equal(run.awaiting, 'butler');
      assert.equal(ledger.length, 3);
      assert.equal(ledger.some(e => e.change.kind === 'step.started' && e.change.step === 'beta'), false);
      assert.equal(members.woken.beta.session, 'wake-2');
      assert.equal(members.woken.beta.live, false);
      assert.equal(f.events.includes('member.failed'), i === 0);
      assert.deepEqual(restarted.view('wake-2'), { wi: 'w', step: 'beta', round: 0, session: 'wake-2' });
    }
    if (firstRun) {
      assert.deepEqual(run, firstRun);
      assert.deepEqual(members, firstMembers);
    }
    firstRun = run;
    firstMembers = members;
  }
});

test('view resolves the ledger session and woken members; only the current session hands off', async t => {
  const root = mkdtempSync(join(tmpdir(), 'guard-view-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const events: string[] = [];
  const g = new Guard({
    root, hub: 'h', stepTimeoutMs: 1000, slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stop: async () => {}, pendingwrites: { enqueue: async () => {} },
    bus: { publish(_, kind) { events.push(kind); } }, sessionMessages: () => arrived,
  });
  await g.open('w', memberLane, {});
  assert.equal(g.view('s1'), undefined);
  await g.apply('w', { kind: 'step.started', step: 'alpha', session: 's1', model: 'm1' }, g.get('w'));
  assert.deepEqual(g.view('s1'), { wi: 'w', step: 'alpha', round: 1, session: 's1' });
  await g.setWoken('w', 'beta', { session: 'wake-1', model: 'm2' });
  assert.deepEqual(g.view('wake-1'), { wi: 'w', step: 'beta', round: 0, session: 'wake-1' });
  assert.equal(g.previousSession('w', 'beta'), 'wake-1');
  assert.deepEqual(await g.withStep('w', 'wake-1', run => [run.step, run.round]), ['beta', 0]);
  await assert.rejects(g.handoff('w', 'wake-1', async () => 'no'), /还没轮到 beta/);
  assert.deepEqual(await g.withStep('w', 's1', run => [run.step, run.round]), ['alpha', 1]);
  assert.equal(await g.handoff('w', 's1', async run => run.step), 'alpha');
  assert.equal(g.view('s1'), undefined);
  await assert.rejects(g.withStep('w', 'nobody', () => 'no'), /Not the current session/);
  assert.equal(events.includes('step.handed_off'), true);
  await g.close();
});

test('leaving the active status and starting a tool stop every live woken member', async t => {
  const root = mkdtempSync(join(tmpdir(), 'guard-stop-members-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stopped: string[] = [];
  const g = new Guard({
    root, hub: 'h', stepTimeoutMs: 1000, slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stop: async (wi, session) => { stopped.push(`${wi}/${session}`); },
    pendingwrites: { enqueue: async () => {} }, bus: { publish() {} }, sessionMessages: () => arrived,
  });
  await g.open('w', memberLane, {});
  await g.setWoken('w', 'beta', { session: 'wake-b' });
  await g.setWoken('w', 'gamma', { session: 'wake-g' });
  await g.apply('w', { kind: 'tool.started', tool: 'sync' });
  assert.deepEqual(stopped.sort(), ['w/wake-b', 'w/wake-g']);
  assert.deepEqual(Object.values(g.members('w').woken).map(w => w.live), [false, false]);
  stopped.length = 0;
  await g.apply('w', { kind: 'tool.done', tool: 'sync' });
  await g.setWoken('w', 'gamma', { session: 'wake-g2' });
  await g.apply('w', { kind: 'decision', action: 'park', why: 'wait' }, g.get('w'));
  assert.deepEqual(stopped, ['w/wake-g2']);
  assert.equal(g.get('w').status, 'needs_owner');
  assert.equal(Object.values(g.members('w').woken).every(w => !w.live), true);
  await g.close();
});


test('previousSession keeps an interrupted formal dispatch with no messages, while an empty woken session still has none', async t => {
  const root = mkdtempSync(join(tmpdir(), 'guard-previous-empty-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const g = new Guard({
    root, hub: 'h', stepTimeoutMs: 1000, slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stop: async () => {}, pendingwrites: { enqueue: async () => {} },
    bus: { publish() {} }, sessionMessages: () => [],
  });
  await g.open('w', memberLane, {});
  await g.apply('w', { kind: 'step.started', step: 'alpha', session: 's1', model: 'm1' }, g.get('w'));
  await g.apply('w', { kind: 'step.ended', session: 's1', cause: 'station_restart' }, g.get('w'));
  assert.equal(g.previousSession('w', 'alpha'), 's1');
  await g.setWoken('w', 'beta', { session: 'wake-b' });
  assert.equal(g.previousSession('w', 'beta'), undefined);
  await g.close();
});

test('previousSession drops the last session after a replan and replanning clears woken', async t => {
  const root = mkdtempSync(join(tmpdir(), 'guard-replan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const g = new Guard({
    root, hub: 'h', stepTimeoutMs: 1000, slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stop: async () => {}, pendingwrites: { enqueue: async () => {} },
    bus: { publish() {} }, sessionMessages: () => arrived,
  });
  await g.open('w', memberLane, {});
  await g.apply('w', { kind: 'step.started', step: 'alpha', session: 's1', model: 'm1' }, g.get('w'));
  await g.apply('w', { kind: 'step.ended', session: 's1' }, g.get('w'));
  await g.setWoken('w', 'beta', { session: 'wake-b', model: 'm2' });
  assert.equal(g.previousSession('w', 'alpha'), 's1');
  assert.equal(g.previousSession('w', 'beta'), 'wake-b');
  await g.apply('w', { kind: 'decision', action: 'park', why: 'replan' }, g.get('w'));
  assert.equal(g.members('w').woken.beta.live, false);
  assert.equal(g.previousSession('w', 'beta'), 'wake-b');
  await g.apply('w', { kind: 'run.resumed', settings: { replan: true } });
  assert.deepEqual(g.members('w').woken, {});
  assert.equal(g.previousSession('w', 'alpha'), undefined);
  assert.equal(g.previousSession('w', 'beta'), undefined);
  await g.close();
});

test('discard stops live woken members before quarantining', async t => {
  const root = mkdtempSync(join(tmpdir(), 'guard-discard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const order: string[] = [];
  const g = new Guard({
    root, hub: 'h', stepTimeoutMs: 1000, slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stop: async (_, session) => { order.push(`stop:${session}`); },
    pendingwrites: { enqueue: async () => {} }, bus: { publish() {} }, sessionMessages: () => arrived,
  });
  await g.open('w', memberLane, {});
  await g.setWoken('w', 'beta', { session: 'wake-b' });
  await g.discard('w', () => { order.push('quarantine'); });
  assert.deepEqual(order, ['stop:wake-b', 'quarantine']);
  assert.deepEqual(g.list(), []);
  assert.equal(g.members('w').woken.beta.live, false);
});

test('setWoken refuses a live wake while a tool runs or the ticket is parked', async t => {
  const root = mkdtempSync(join(tmpdir(), 'guard-wake-recheck-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const g = new Guard({
    root, hub: 'h', stepTimeoutMs: 1000, slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stop: async () => {}, pendingwrites: { enqueue: async () => {} },
    bus: { publish() {} }, sessionMessages: () => arrived,
  });
  await g.open('w', memberLane, {});
  await g.apply('w', { kind: 'tool.started', tool: 'sync' });
  await assert.rejects(g.setWoken('w', 'beta', { session: 'wake-tool' }), /not running/);
  await g.setWoken('w', 'beta', { session: 'idle-b', live: false });
  await g.apply('w', { kind: 'tool.done', tool: 'sync' });
  await g.apply('w', { kind: 'decision', action: 'park', why: 'wait' }, g.get('w'));
  await assert.rejects(g.setWoken('w', 'gamma', { session: 'wake-park' }), /not running/);
  assert.equal(g.members('w').woken.beta.session, 'idle-b');
  await g.close();
});

test('a failed member stop is logged while every member is still attempted and committed', async t => {
  const root = mkdtempSync(join(tmpdir(), 'guard-stop-fail-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stopped: string[] = [];
  const logs: string[] = [];
  const events: string[] = [];
  const g = new Guard({
    root, hub: 'h', stepTimeoutMs: 1000, slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stop: async (_, session) => {
      stopped.push(session);
      if (session === 'wake-b') throw new Error('boom');
    },
    log: line => { logs.push(line); },
    pendingwrites: { enqueue: async () => {} }, bus: { publish(_, kind) { events.push(kind); } },
    sessionMessages: () => arrived,
  });
  await g.open('w', memberLane, {});
  await g.setWoken('w', 'beta', { session: 'wake-b' });
  await g.setWoken('w', 'gamma', { session: 'wake-g' });
  await g.apply('w', { kind: 'tool.started', tool: 'sync' });
  assert.deepEqual([...stopped].sort(), ['wake-b', 'wake-g']);
  assert.equal(g.get('w').tool, 'sync');
  assert.equal(events.includes('tool.started'), true);
  assert.equal(logs.some(line => /boom/.test(line)), true);
  assert.deepEqual(Object.values(g.members('w').woken).map(w => w.live), [false, false]);
  await g.close();
});

test('open writes members before its event and read interfaces never write the member file', async t => {
  const root = mkdtempSync(join(tmpdir(), 'guard-member-read-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const memberFile = join(root, '.members/w.json');
  const events: string[] = [];
  const fileAtEvent: boolean[] = [];
  const options: GuardOptions = {
    root, hub: 'h', stepTimeoutMs: 1000, slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stop: async () => {}, pendingwrites: { enqueue: async () => {} }, sessionMessages: () => arrived,
    bus: { publish(_, kind) {
      events.push(kind);
      if (kind === 'run.opened') fileAtEvent.push(existsSync(memberFile));
    } },
  };
  const g = new Guard(options);
  await g.open('w', memberLane, {});
  assert.deepEqual(fileAtEvent, [true]);
  assert.equal(events.includes('run.opened'), true);
  rmSync(memberFile);
  assert.deepEqual(g.members('w'), { agents: {}, butler: '', woken: {} });
  assert.equal(g.previousSession('w', 'alpha'), undefined);
  assert.equal(existsSync(memberFile), false);
  const restarted = new Guard(options);
  await restarted.recover();
  assert.equal(existsSync(memberFile), true);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(memberFile, 'utf8')).agents).sort(), memberNames);
  await g.close();
  await restarted.close();
});

test('member addresses survive resume and rework, and a takeover host generates new ones', async t => {
  const root = mkdtempSync(join(tmpdir(), 'guard-member-ids-'));
  const root2 = mkdtempSync(join(tmpdir(), 'guard-member-takeover-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(root2, { recursive: true, force: true });
  });
  const options: GuardOptions = {
    root, hub: 'h', stepTimeoutMs: 1000, slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stop: async () => {}, pendingwrites: { enqueue: async () => {} },
    bus: { publish() {} }, sessionMessages: () => arrived,
  };
  const g = new Guard(options);
  await g.open('w', memberLane, {});
  const agents = g.members('w').agents;
  const butler = g.members('w').butler;
  await g.apply('w', { kind: 'step.started', step: 'alpha', session: 's1', model: 'm1' }, g.get('w'));
  await g.apply('w', { kind: 'step.ended', session: 's1' }, g.get('w'));
  await g.apply('w', { kind: 'decision', action: 'rework', target: 'alpha', why: 'again' }, g.get('w'));
  await g.apply('w', { kind: 'step.started', step: 'alpha', session: 's2', model: 'm1' }, g.get('w'));
  await g.apply('w', { kind: 'step.ended', session: 's2' }, g.get('w'));
  await g.setWoken('w', 'beta', { session: 'wake-b', model: 'm2' });
  assert.deepEqual(g.members('w').agents, agents);
  const resumed = new Guard(options);
  await resumed.recover();
  assert.deepEqual(resumed.members('w').agents, agents);
  assert.equal(resumed.members('w').butler, butler);
  assert.equal(resumed.previousSession('w', 'beta'), 'wake-b');
  cpSync(join(root, 'w'), join(root2, 'w'), { recursive: true });
  const takeover = new Guard({ ...options, root: root2 });
  await takeover.recover();
  const next = takeover.members('w');
  assert.deepEqual(Object.keys(next.agents).sort(), memberNames);
  assert.notDeepEqual(next.agents, agents);
  assert.notEqual(next.butler, butler);
  for (const step of memberNames) assert.notEqual(next.agents[step], agents[step]);
  await resumed.close();
  await takeover.close();
});

test('stopAll returns the stopped members and a repeated call returns none', async t => {
  const root = mkdtempSync(join(tmpdir(), 'guard-stop-all-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stopped: string[] = [];
  const g = new Guard({
    root, hub: 'h', stepTimeoutMs: 1000, slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stop: async (_, session, cause) => { stopped.push(`${session}:${cause}`); },
    pendingwrites: { enqueue: async () => {} }, bus: { publish() {} }, sessionMessages: () => arrived,
  });
  await g.open('w', memberLane, {});
  await g.setWoken('w', 'beta', { session: 'wake-b' });
  await g.setWoken('w', 'gamma', { session: 'wake-g' });
  assert.deepEqual((await g.stopAll('w', 'tool')).sort(), ['beta', 'gamma']);
  assert.deepEqual([...stopped].sort(), ['wake-b:tool', 'wake-g:tool']);
  assert.deepEqual(await g.stopAll('w'), []);
  assert.equal(stopped.length, 2);
  await g.setWoken('w', 'gamma', { session: 'wake-close' });
  await g.close();
  assert.deepEqual(stopped.at(-1), 'wake-close:undefined');
  assert.equal(stopped.length, 3);
  assert.equal(g.members('w').woken.gamma.live, true);
});

for (const cut of ['beforeMemberWrite', 'afterMemberWrite'] as const)
test(`stop members on tool start / ${cut} / restart twice`, async t => {
  const root = mkdtempSync(join(tmpdir(), 'guard-stop-crash-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const memberFile = join(root, '.members/w.json');
  const f = memberGuard(t, root, cut);
  const g = new Guard(f.options);
  await g.open('w', memberLane, {});
  await g.setWoken('w', 'beta', { session: 'wake-b', model: 'm2' });
  f.arm();
  await assert.rejects(g.apply('w', { kind: 'tool.started', tool: 'sync' }), e => e === crash);
  assert.equal(f.armed, false);
  assert.equal(g.ledger('w').length, 2);
  assert.equal(JSON.parse(readFileSync(memberFile, 'utf8')).woken.beta.live, cut === 'beforeMemberWrite');
  let firstRun: Run | undefined;
  let firstMembers: unknown;
  for (let i = 0; i < 2; i++) {
    f.events.length = 0;
    const restarted = new Guard(f.options);
    await restarted.recover();
    const run = restarted.get('w');
    const members = JSON.parse(readFileSync(memberFile, 'utf8'));
    const ledger = restarted.ledger('w');
    assert.equal(run.status, 'active');
    assert.equal(run.tool, undefined);
    assert.equal(run.awaiting, 'butler');
    assert.equal(ledger.length, 3);
    assert.deepEqual(ledger[2].change, { kind: 'tool.done', tool: 'sync', cause: 'station_restart' });
    assert.equal(members.woken.beta.live, false);
    const reported = cut === 'beforeMemberWrite' && i === 0;
    assert.equal(f.events.includes('member.failed'), reported);
    assert.equal(restarted.interruptedMembers().length, reported ? 1 : 0);
    if (firstRun) {
      assert.deepEqual(run, firstRun);
      assert.deepEqual(members, firstMembers);
    }
    firstRun = run;
    firstMembers = members;
  }
});

for (const cut of ['afterAppend', 'afterSnapshot', 'afterEvent', 'beforeMemberWrite'] as const)
test(`replan ledger wins over woken after crash / ${cut} / restart twice`, async t => {
  const root = mkdtempSync(join(tmpdir(), 'guard-replan-crash-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const memberFile = join(root, '.members/w.json');
  const f = memberGuard(t, root, cut);
  const g = new Guard(f.options);
  await g.open('w', memberLane, {});
  await g.setWoken('w', 'beta', { session: 'wake-b', model: 'm2' });
  await g.apply('w', { kind: 'decision', action: 'park', why: 'replan' }, g.get('w'));
  assert.equal(JSON.parse(readFileSync(memberFile, 'utf8')).woken.beta.live, false);
  f.arm();
  await assert.rejects(g.apply('w', { kind: 'run.resumed', settings: { replan: true } }), e => e === crash);
  assert.equal(f.armed, false);
  assert.equal(g.ledger('w').length, 3);
  assert.equal('beta' in JSON.parse(readFileSync(memberFile, 'utf8')).woken, true);
  let firstRun: Run | undefined;
  let firstMembers: unknown;
  for (let i = 0; i < 2; i++) {
    f.events.length = 0;
    const restarted = new Guard(f.options);
    await restarted.recover();
    const run = restarted.get('w');
    const members = JSON.parse(readFileSync(memberFile, 'utf8'));
    const ledger = restarted.ledger('w');
    assert.deepEqual(members.woken, {});
    assert.equal(restarted.previousSession('w', 'beta'), undefined);
    assert.equal(restarted.view('wake-b'), undefined);
    assert.equal(run.status, 'active');
    assert.equal(run.awaiting, 'butler');
    assert.equal(run.round, 2);
    assert.equal(run.session, undefined);
    assert.equal(ledger.length, 3);
    assert.deepEqual(ledger[2].change, { kind: 'run.resumed', settings: { replan: true } });
    assert.equal(f.events.includes('member.failed'), false);
    assert.deepEqual(restarted.interruptedMembers(), []);
    if (firstRun) {
      assert.deepEqual(run, firstRun);
      assert.deepEqual(members, firstMembers);
    }
    firstRun = run;
    firstMembers = members;
  }
});
