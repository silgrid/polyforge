import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import { renameSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { setImmediate as tick } from 'node:timers/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Guard, Slots, project, runTools, ticketOpen, type GuardOptions, type LaneSnapshot, type Run } from '../../src/index.ts';
import { Guard as EngineGuard } from '@polyforge/workflow/host';
import { createTicketFollow } from '../../src/guard/follow.ts';

const lane: LaneSnapshot = {
  project: 'p', header: { lane: 'example', steps: [
    { id: 'build', run: 'session' }, { id: 'review', run: 'session' }, { id: 'merge', run: 'tool:merge' },
  ] },
};

async function fixture(t: TestContext, overrides: Partial<GuardOptions> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const events: string[] = [];
  const options: GuardOptions = {
    hub: 'local', root, slots: new Slots({ job: 2, task: 1, heavy: 1 }), stepTimeoutMs: 60000,
    bus: { publish: (_, kind) => events.push(kind) },
    pendingwrites: { enqueue: async () => {} }, stop: async () => {},
    ...overrides,
  };
  return { g: new Guard(options), options, events, root };
}

const next = { kind: 'decision', action: 'next', target: 'review', why: 'ready' } as const;

test('a decision is refused while a session runs', async t => {
  const { g } = await fixture(t);
  await g.open('w', lane, {});
  await g.apply('w', { kind: 'step.started', step: 'build', session: 's' });
  await assert.rejects(g.apply('w', next, g.get('w')), /busy/);
  await g.close();
});

test('discard stops the current session before quarantine and never replays it on restart', async t => {
  const stopped: string[] = [];
  const { g, root, options, events } = await fixture(t, { stop: async (_, id) => { stopped.push(id); } });
  const dir = join(root, 'w');
  const archived = dir + '.quarantined.1';
  await g.open('w', lane, {});
  await g.slots.acquire('job', 'local/w');
  await g.apply('w', { kind: 'step.started', step: 'build', session: 's' });
  const ledger = await readFile(join(dir, 'ledger.jsonl'));
  let progress = 0;
  g.onProgress(() => { progress++; });
  const discard = g.discard('w', () => {
    assert.deepEqual(stopped, ['s']);
    renameSync(dir, archived);
  });
  const stale = assert.rejects(g.apply('w', { kind: 'step.ended', session: 's' }), /Run not open/);
  await Promise.all([discard, stale]);
  assert.equal(g.slots.snapshot().job, 0);
  assert.deepEqual(g.list(), []);
  await g.close();
  const fresh = new Guard(options);
  await fresh.recover();
  assert.deepEqual(fresh.list(), []);
  assert.deepEqual(events, ['run.opened', 'step.started']);
  assert.equal(progress, 0);
  assert.deepEqual(await readFile(join(archived, 'ledger.jsonl')), ledger);
  await fresh.close();
});

test('a start leaves an ended ticket as old as it was', async t => {
  const { g, root, options } = await fixture(t);
  await g.open('w', lane, {});
  await g.apply('w', { kind: 'decision', action: 'fail', why: 'dropped' }, g.get('w'));
  await g.close();
  const dir = join(root, 'w'), old = new Date('2026-01-01T00:00:00Z');
  for (const path of [join(dir, 'run.json'), dir]) await utimes(path, old, old);
  const fresh = new Guard(options);
  await fresh.recover();
  assert.equal(fresh.get('w').status, 'fail');
  for (const path of [join(dir, 'run.json'), dir]) assert.deepEqual((await stat(path)).mtime, old, path);
  await fresh.close();
});

test('discard can retry a failed move and quarantine a ticket before startup recovery', async t => {
  const { g, root, options } = await fixture(t);
  await g.open('w', lane, {});
  await assert.rejects(g.discard('w', () => { throw new Error('move failed'); }), /move failed/);
  assert.equal(g.get('w').wi, 'w');
  await g.close();
  const fresh = new Guard(options);
  await fresh.discard('w', () => renameSync(join(root, 'w'), join(root, 'w.quarantined.1')));
  await fresh.recover();
  assert.deepEqual(fresh.list(), []);
  await fresh.close();
});

test('shutdown stops the live dispatch, releases its job and leaves recovery to the next guard', async t => {
  const stopped: string[] = [];
  const { g, options } = await fixture(t, { stop: async (_, session) => { stopped.push(session); } });
  const { slots } = g;
  slots.setMax('job', 1);
  assert.equal(slots.max('job'), 1);
  assert.ok(slots.tryAcquire('job', 'local/w'));
  assert.ok(!slots.tryAcquire('job', 'elsewhere'));
  await g.open('w', lane, {});
  await g.apply('w', { kind: 'step.started', step: 'build', session: 's' });
  await g.close();
  assert.deepEqual(stopped, ['s']);
  assert.equal(slots.snapshot().job, 0);
  const fresh = new Guard(options);
  await fresh.recover();
  assert.equal(fresh.get('w').awaiting, 'butler');
});

test('only one concurrent decision consumes step@round; the snapshot and ledger agree', async t => {
  const { g, events, root } = await fixture(t);
  const opened = await g.open('w', lane, { skip: ['x'] });
  const results = await Promise.allSettled([g.apply('w', next, opened), g.apply('w', next, opened)]);
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected']);
  assert.deepEqual(events, ['run.opened', 'run.decided']);
  assert.deepEqual(g.get('w'), JSON.parse(await readFile(join(root, 'w/run.json'), 'utf8')));
  assert.equal(g.get('w').seq, 2);
  assert.equal(g.get('w').step, 'review');
  assert.equal((await g.ledger('w')).length, 2);
});

test('a restart ends an in-flight tool once and wakes the butler', async t => {
  const { g, options, events } = await fixture(t);
  await g.open('w', lane, {});
  await g.apply('w', { kind: 'tool.started', tool: 'merge' });
  for (let n = 0; n < 2; n++) {
    const fresh = new Guard(options);
    await fresh.recover();
    assert.equal(fresh.get('w').awaiting, 'butler');
    assert.deepEqual((await fresh.ledger('w')).at(-1)?.change,
      { kind: 'tool.done', tool: 'merge', cause: 'station_restart' });
  }
  assert.deepEqual(events, ['run.opened', 'tool.started', 'tool.done', 'run.recovered', 'run.recovered']);
});

test('a sync step with a brief can hand off and resume between tool attempts', async t => {
  const { g } = await fixture(t);
  const steps = [{ id: 'align', run: 'tool:sync', brief: 'steps/sync.md' }];
  await g.open('w', { ...lane, header: { ...lane.header, steps } }, {});
  const sync = { kind: 'tool.started', tool: 'sync', step: 'align' } as const;
  await g.apply('w', sync);
  for (const result of ['conflict', 'rejected']) {
    await g.apply('w', { kind: 'tool.done', tool: 'sync', result });
    const run = await g.apply('w', { kind: 'step.started', step: 'align', session: 's' });
    assert.equal(run.session, 's');
    await g.apply('w', { kind: 'step.handed_off', session: 's' });
    assert.equal((await g.apply('w', sync)).tool, 'sync');
  }
  await g.apply('w', { kind: 'tool.done', tool: 'sync', result: 'merged' });
});

test('a session cannot replace a plain sync or another tool even with a brief', async t => {
  const { g } = await fixture(t);
  const steps = [{ id: 'sync', run: 'tool:sync' }, { id: 'ship', run: 'tool:publish', brief: 'ship.md' }];
  const opened = await g.open('w', { ...lane, header: { ...lane.header, steps } }, {});
  for (const { id } of steps) {
    await assert.rejects(g.apply('w', { kind: 'step.started', step: id, session: 's' }), /Unknown session step/);
  }
  assert.deepEqual(g.get('w'), opened);
});

test('open freezes inputs; back is advisory; third rework parks without advancing', async t => {
  const { g } = await fixture(t);
  const settings = { by: { build: 'local' } };
  const initial = await g.open('w', lane, settings);
  settings.by.build = 'changed';
  initial.lane.header.max_rework = 0;
  assert.deepEqual((await g.open('w', lane, settings)).settings, { by: { build: 'local' } });
  const rework = { ...next, action: 'rework' } as const;
  for (let i = 1; i <= 2; i++) {
    const run = await g.apply('w', rework, g.get('w'));
    assert.equal(run.status, 'active');
    assert.equal(run.rework, i);
    await assert.rejects(g.apply('w', next, { step: run.step, round: run.round - 1 }), /Stale/);
  }
  const parked = await g.apply('w', { ...rework, target: 'build' }, g.get('w'));
  assert.equal(parked.status, 'needs_owner');
  assert.equal(parked.step, 'review');
  assert.equal(parked.rework, 2);
  await assert.rejects(g.apply('w', next, parked));
  assert.equal((await g.apply('w', { kind: 'run.resumed' })).awaiting, 'butler');
});

test('a rework the owner let past the limit goes on, and the next one without it parks', async t => {
  const { g } = await fixture(t);
  const limited = { ...lane, header: { ...lane.header, max_rework: 1 } };
  await g.open('w', limited, {});
  const below = await g.apply('w', {
    kind: 'decision', action: 'rework', target: 'review', why: 'owner asked', released: true,
  }, g.get('w'));
  assert.deepEqual([below.status, below.awaiting, below.step, below.rework], ['active', 'butler', 'review', 1]);
  const past = await g.apply('w', {
    kind: 'decision', action: 'rework', target: 'build', why: 'owner asked again', released: true,
  }, g.get('w'));
  assert.deepEqual([past.status, past.awaiting, past.step, past.rework], ['active', 'butler', 'build', 2]);
  const parked = await g.apply('w', {
    kind: 'decision', action: 'rework', target: 'review', why: 'red',
  }, g.get('w'));
  assert.deepEqual([parked.status, parked.awaiting, parked.step, parked.rework], ['needs_owner', 'owner', 'build', 2]);
});

test('a ledger whose cited rework parked replays as it ran', async t => {
  const { root, options } = await fixture(t);
  const at = '2026-12-01T00:00:00.000Z';
  const limited = { ...lane, header: { ...lane.header, max_rework: 1 } };
  const changes = [
    { kind: 'step.started', step: 'build', session: 's1' },
    { kind: 'step.handed_off', session: 's1' },
    { kind: 'decision', action: 'rework', target: 'build', why: 'missing evidence' },
    { kind: 'decision', action: 'rework', target: 'build', why: 'owner asked', perOwner: 'm1' },
    { kind: 'run.resumed' },
  ];
  await mkdir(join(root, 'w'));
  await writeFile(join(root, 'w', 'ledger.jsonl'), [{ kind: 'run.opened', lane: limited, settings: {} }, ...changes]
    .map((change, i) => JSON.stringify({ seq: i + 1, at, change }) + '\n').join(''));
  const g = new Guard(options);
  await g.recover();
  let run: Run | undefined;
  const states: unknown[] = [];
  for (const entry of g.ledger('w')) {
    run = project('w', run, entry);
    states.push([run.status, run.awaiting, run.step, run.rework]);
  }
  assert.deepEqual(states.at(-2), ['needs_owner', 'owner', 'build', 1]);
  assert.deepEqual(states.at(-1), ['active', 'butler', 'build', 1]);
  const live = g.get('w');
  assert.deepEqual([live.status, live.awaiting, live.step, live.rework], ['active', 'butler', 'build', 1]);
  await g.close();
});

test('ledgers with accept from before the completion check replay: closed runs stay closed, a run left at accept waits for its butler', async t => {
  const { root, options } = await fixture(t);
  const at = '2026-12-01T00:00:00.000Z';
  const accept = { kind: 'decision', action: 'accept', why: '送验' };
  const round = (session: string) => [{ kind: 'step.started', step: 'build', session }, { kind: 'step.handed_off', session }];
  const rework = { kind: 'decision', action: 'rework', target: 'build', why: '缺证据' };
  const write = async (wi: string, changes: object[]) => {
    await mkdir(join(root, wi));
    await writeFile(join(root, wi, 'ledger.jsonl'), [{ kind: 'run.opened', lane, settings: {} }, ...changes]
      .map((change, i) => JSON.stringify({ seq: i + 1, at, change }) + '\n').join(''));
  };
  await write('closed', [...round('s1'), accept, rework, ...round('s2'), accept, { kind: 'decision', action: 'done', why: '验收过' }]);
  await write('waiting', [...round('s1'), accept, rework, ...round('s2'), accept]);
  const g = new Guard(options);
  await g.recover();
  const shown = (wi: string) => { const { status, awaiting, step, round, rework } = g.get(wi); return [status, awaiting, step, round, rework]; };
  assert.deepEqual(shown('closed'), ['done', null, 'build', 6, 1]);
  assert.deepEqual(shown('waiting'), ['active', 'butler', 'build', 5, 1]);
  let run: Run | undefined;
  const rounds = g.ledger('closed').flatMap(entry => { run = project('closed', run, entry); return entry.change.kind === 'step.handed_off' ? [run.round] : []; });
  assert.deepEqual(rounds, [1, 4]);
  await g.apply('waiting', next, g.get('waiting'));
  assert.equal(g.get('waiting').step, 'review');
  await g.close();
});

test('project exclusivity arbitrates concurrent opens and resumes, not other projects', async t => {
  const { g } = await fixture(t);
  const exclusive = { ...lane, header: { ...lane.header, exclusive: true } };
  const both = await Promise.allSettled([g.open('a', exclusive, {}), g.open('b', lane, {})]);
  assert.deepEqual(both.map(result => result.status), ['fulfilled', 'rejected']);
  await g.open('c', { ...exclusive, project: 'q' }, {});
  await g.apply('a', { kind: 'decision', action: 'park', why: 'hold' }, g.get('a'));
  await g.open('b', lane, {});
  await assert.rejects(g.apply('a', { kind: 'run.resumed' }), /同项目有一张独占的工单正在运行，等它结束再答一次/);
  await g.apply('b', { kind: 'decision', action: 'done', why: 'ok' }, g.get('b'));
  await g.apply('a', { kind: 'run.resumed' });
});

test('a supervision verdict at the lane deadline ends the step once, before overtime', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls: unknown[] = [];
  const { g, events } = await fixture(t, {
    deadlineCause(session, ms) { calls.push([session, ms]); return 'tool_hung'; },
    async stop(_, session) { calls.push(session); },
  });
  const steps = [{ id: 'build', run: 'session', budget: '2s' }];
  await g.open('w', { ...lane, header: { ...lane.header, steps } }, {});
  await g.apply('w', { kind: 'step.started', session: 's', step: 'build' });
  t.mock.timers.tick(2000);
  await tick();
  t.mock.timers.tick(60000);
  await tick();
  assert.deepEqual(calls, [['s', 2000], 's']);
  assert.deepEqual(events.slice(2), ['step.ended']);
  assert.deepEqual(g.ledger('w').at(-1)?.change, { kind: 'step.ended', session: 's', cause: 'tool_hung' });
});

test('step budget overrides host timeout; an ended session cannot time out its successor', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stopped: string[] = [];
  const { g, events } = await fixture(t, { stepTimeoutMs: 5000, stop: async (_, session) => { stopped.push(session); } });
  const steps = [{ id: 'a', run: 'session', budget: '1.5s' }, { id: 'b', run: 'session' }];
  await g.open('w', { ...lane, header: { ...lane.header, steps } }, {});
  await g.apply('w', { kind: 'step.started', session: 'first', step: 'a' });
  t.mock.timers.tick(1499);
  await tick();
  assert.deepEqual(stopped, []);
  t.mock.timers.tick(1);
  await tick();
  assert.deepEqual(stopped, ['first']);
  assert.equal(events.at(-1), 'step.overtime');
  await g.apply('w', { kind: 'step.started', session: 'second', step: 'a' });
  await g.apply('w', { kind: 'step.handed_off', session: 'second' });
  await g.apply('w', { kind: 'step.started', session: 'third', step: 'b' });
  await assert.rejects(g.apply('w', { kind: 'step.ended', session: 'second' }));
  t.mock.timers.tick(4999);
  await tick();
  assert.equal(g.get('w').session, 'third');
  t.mock.timers.tick(1);
  await tick();
  assert.deepEqual(stopped, ['first', 'third']);
});

test('failed enqueue retries the same ledger sequence without holding the ticket', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const seqs: number[] = [];
  const blocked = Promise.withResolvers<void>();
  const { g } = await fixture(t, { pendingwrites: { enqueue: async comment => {
    seqs.push(comment.ledgerSeq);
    if (seqs.length === 1) await blocked.promise;
  } } });
  await g.open('w', lane, {});
  await g.apply('w', next, g.get('w'));
  await g.apply('w', { kind: 'step.started', step: 'build', session: 's' });
  blocked.reject(new Error('offline'));
  await tick();
  t.mock.timers.tick(5000);
  await tick();
  assert.deepEqual(seqs, [2, 2]);
});

test('ticketOpen is the one condition for a ticket that needs a ticket butler', () => {
  const run = (status: Run['status'], awaiting: Run['awaiting']) => ({ status, awaiting } as Run);
  assert.equal(ticketOpen(run('active', 'butler')), true);
  assert.equal(ticketOpen(run('needs_owner', 'owner')), true);
  assert.equal(ticketOpen(run('needs_owner', null)), false);
  assert.equal(ticketOpen(run('done', null)), false);
  assert.equal(ticketOpen(run('fail', null)), false);
});

test('guard onChange sees commit, replay and discard, and a throwing listener never blocks publish or landing', async t => {
  const logs: string[] = [];
  const { g, root, options, events } = await fixture(t, { log: line => logs.push(line) });
  const seen: string[] = [];
  g.onChange(run => {
    seen.push('removed' in run ? `removed:${run.wi}` : `${run.wi}:${run.seq}:${run.status}:${run.awaiting}`);
    throw new Error('listener failed');
  });
  await g.open('w', lane, {});
  await g.apply('w', { kind: 'decision', action: 'next', target: 'review', why: 'ok' }, g.get('w'));
  assert.ok(events.includes('run.opened') && events.includes('run.decided'));
  assert.equal(logs.filter(line => line.includes('listener failed')).length, 2);
  await g.apply('w', { kind: 'decision', action: 'done', why: 'done' }, g.get('w'));
  await g.discard('w', () => {});
  assert.equal(seen.at(-1), 'removed:w');
  const replayed: string[] = [];
  const fresh = new Guard({ ...options, root, log: () => {} });
  fresh.onChange(run => replayed.push('removed' in run ? `removed:${run.wi}` : `${run.wi}:${run.seq}`));
  await fresh.open('w', lane, {});
  assert.ok(replayed.includes('w:3'), JSON.stringify(replayed));
  await fresh.close();
});

test("a step's budget leaves out what it waited for its allowance", async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stopped: string[] = [];
  let held = 700;
  const { g, events } = await fixture(t, { heldMs: () => held, stop: async (_, session) => { stopped.push(session); } });
  const steps = [{ id: 'build', run: 'session', budget: '2s' }];
  await g.open('w', { ...lane, header: { ...lane.header, steps } }, {});
  await g.apply('w', { kind: 'step.started', session: 's', step: 'build' });
  for (let at = 500; at < 10_000; at += 500) { t.mock.timers.tick(500); held += at > 500 ? 500 : 0; await tick(); }
  t.mock.timers.tick(500);
  held += 500;
  await tick();
  t.mock.timers.tick(1000);
  await tick();
  assert.deepEqual(stopped, []);
  assert.equal(g.get('w').session, 's');
  t.mock.timers.tick(500);
  await tick();
  assert.deepEqual(stopped, ['s']);
  assert.equal(events.at(-1), 'step.overtime');
  await g.close();
});

test('the end of a step keeps what it waited for its allowance', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let waited = 0;
  const { g, root } = await fixture(t, { heldMs: () => waited, stop: async () => { waited = 0; } });
  const tools = runTools({ root, hub: 'local', guard: g, sessions: { stop() { waited = 0; } } as never });
  const steps = [{ id: 'build', run: 'session', budget: '2s' }];
  const last = () => g.ledger('w').at(-1)!.change;
  const started = async (session: string, before = 0) => {
    waited = before;
    await g.apply('w', { kind: 'step.started', session, step: 'build' });
  };
  await g.open('w', { ...lane, header: { ...lane.header, steps } }, {});
  await started('s1', 100);
  await g.handoff('w', 's1', async () => {});
  assert.deepEqual(last(), { kind: 'step.handed_off', session: 's1' });
  await started('s2', 100);
  waited = 900;
  await g.handoff('w', 's2', async () => {});
  assert.deepEqual(last(), { kind: 'step.handed_off', session: 's2', heldMs: 800 });
  await started('s3');
  waited = 500;
  await tools.call({ kind: 'user' }, '/run/stop', { wi: 'w' });
  assert.deepEqual(last(), { kind: 'step.ended', session: 's3', cause: 'stopped', heldMs: 500 });
  await started('s4');
  waited = 500;
  for (const ms of [2000, 500]) { t.mock.timers.tick(ms); for (let i = 0; i < 5; i++) await tick(); }
  assert.deepEqual(last(), { kind: 'step.overtime', session: 's4', heldMs: 500 });
  await g.close();
});

test('follow-up awaits progress before pushing while active, pushes before progress on stop, and close pushes before stopping awake members', async t => {
  const base = await mkdtemp(join(tmpdir(), 'guard-order-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'runs');
  const remoteBase = join(base, 'remote');
  await mkdir(root, { recursive: true });
  await mkdir(remoteBase, { recursive: true });
  const trace: string[] = [];
  let progressGate: PromiseWithResolvers<void> | undefined;
  let progressEntered: PromiseWithResolvers<void> | undefined;
  let wokenGate: PromiseWithResolvers<void> | undefined;
  let wokenReached: PromiseWithResolvers<void> | undefined;
  let failWokenStop = false;
  let pushesBegun = 0;
  const g = new Guard({
    hub: 'local',
    root,
    slots: new Slots({ job: 2, task: 1, heavy: 1 }),
    stepTimeoutMs: 60000,
    bus: { publish() {} },
    pendingwrites: { enqueue: async () => {} },
    stop: async (_, session) => {
      trace.push(`stop:${session}`);
      if (session === 'w1') {
        wokenReached?.resolve();
        if (wokenGate) await wokenGate.promise;
        if (failWokenStop) throw new Error('woken stop failed');
      }
    },
    capsule: {
      remoteBase,
      sessionID: wi => {
        pushesBegun++;
        return `${wi}-secret`;
      },
      history: () => [],
      log() {},
      onPushSucceeded: wi => { trace.push(`push:${wi}:${g.get(wi).status}`); },
      onPushFailed: wi => { trace.push(`push_failed:${wi}`); },
    },
  });
  const initBare = async (wi: string) => {
    const bare = join(remoteBase, `${wi}.git`);
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    execFileSync('git', ['config', 'receive.shallowUpdate', 'true'], { cwd: bare });
    await mkdir(join(root, wi), { recursive: true });
    const checked = await g.checkout(wi);
    try { await checked!.install(); } finally { await checked!.cleanup(); }
  };
  await initBare('w');
  await initBare('idle');
  g.onProgress(async run => {
    trace.push(`progress:start:${run.wi}:${run.status}`);
    progressEntered?.resolve();
    if (progressGate) await progressGate.promise;
    trace.push(`progress:done:${run.wi}:${run.status}`);
  });

  progressEntered = Promise.withResolvers();
  progressGate = Promise.withResolvers();
  pushesBegun = 0;
  const opening = g.open('w', lane, {});
  await progressEntered.promise;
  await tick();
  assert.equal(pushesBegun, 0);
  assert.deepEqual(trace, ['progress:start:w:active']);
  progressGate.resolve();
  await opening;
  assert.deepEqual(trace, ['progress:start:w:active', 'progress:done:w:active', 'push:w:active']);

  trace.length = 0;
  progressEntered = Promise.withResolvers();
  progressGate = Promise.withResolvers();
  const parking = g.apply('w', { kind: 'decision', action: 'park', why: 'wait' }, g.get('w'));
  await progressEntered.promise;
  assert.deepEqual(trace, ['push:w:needs_owner', 'progress:start:w:needs_owner']);
  progressGate.resolve();
  await parking;
  assert.deepEqual(trace, ['push:w:needs_owner', 'progress:start:w:needs_owner', 'progress:done:w:needs_owner']);

  trace.length = 0;
  progressEntered = Promise.withResolvers();
  progressGate = Promise.withResolvers();
  pushesBegun = 0;
  const resuming = g.apply('w', { kind: 'run.resumed' });
  await progressEntered.promise;
  await tick();
  assert.equal(pushesBegun, 0);
  assert.deepEqual(trace, ['progress:start:w:active']);
  progressGate.resolve();
  await resuming;
  assert.deepEqual(trace, ['progress:start:w:active', 'progress:done:w:active', 'push:w:active']);

  progressEntered = undefined;
  progressGate = undefined;
  await g.apply('w', { kind: 'step.started', step: 'build', session: 's1' });
  await g.setWoken('w', 'review', { session: 'w1', live: true });
  await g.open('idle', lane, {});
  const leave = g.landing.leave.bind(g.landing);
  t.mock.method(g.landing, 'leave', async (wi: string) => {
    trace.push(`leave:${wi}`);
    return leave(wi);
  });

  trace.length = 0;
  wokenReached = Promise.withResolvers();
  wokenGate = Promise.withResolvers();
  failWokenStop = true;
  const closing = g.close();
  await wokenReached.promise;
  assert.deepEqual(trace.filter(entry => !entry.endsWith(':idle')), ['stop:s1', 'push:w:active', 'stop:w1']);
  wokenGate.resolve();
  await assert.rejects(closing, /woken stop failed/);
  assert.equal(trace.includes('push:idle:active'), false);
});

test('close pushes formal session before stopping awake members and releases landing lock last', async t => {
  const base = await mkdtemp(join(tmpdir(), 'guard-close-order-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'runs');
  const remoteBase = join(base, 'remote');
  await mkdir(root, { recursive: true });
  await mkdir(remoteBase, { recursive: true });
  const trace: string[] = [];
  const g = new Guard({
    hub: 'local',
    root,
    slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stepTimeoutMs: 60000,
    bus: { publish() {} },
    pendingwrites: { enqueue: async () => {} },
    stop: async (_, session) => { trace.push(`stop:${session}`); },
    capsule: {
      remoteBase,
      sessionID: () => 'w-secret',
      history: () => [],
      log() {},
      onPushSucceeded: wi => { trace.push(`push:${wi}`); },
    },
  });
  const bare = join(remoteBase, 'w.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  execFileSync('git', ['config', 'receive.shallowUpdate', 'true'], { cwd: bare });
  await mkdir(join(root, 'w'), { recursive: true });
  const checked = await g.checkout('w');
  try { await checked!.install(); } finally { await checked!.cleanup(); }

  await g.open('w', lane, {});
  await g.apply('w', { kind: 'step.started', step: 'build', session: 's1' });
  await g.setWoken('w', 'review', { session: 'w1', live: true });
  const leave = g.landing.leave.bind(g.landing);
  t.mock.method(g.landing, 'leave', async (wi: string) => {
    trace.push(`leave:${wi}`);
    return leave(wi);
  });

  trace.length = 0;
  await g.close();
  assert.deepEqual(trace, ['stop:s1', 'push:w', 'stop:w1', 'leave:w']);
});

test('follow-up retries failed stop push before reporting progress and does not clear landing lock on takeover', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const base = await mkdtemp(join(tmpdir(), 'guard-takeover-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'runs');
  const remoteBase = join(base, 'remote');
  await mkdir(root, { recursive: true });
  await mkdir(remoteBase, { recursive: true });

  const trace: string[] = [];
  let retryProgressDone: PromiseWithResolvers<void> | undefined;
  const g1 = new Guard({
    hub: 'local',
    root,
    slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stepTimeoutMs: 60000,
    bus: { publish() {} },
    stop: async () => {},
    capsule: {
      remoteBase,
      sessionID: () => 'secret',
      history: () => [],
      log() {},
      onPushSucceeded: wi => { trace.push(`push:${wi}`); },
      onPushFailed: wi => { trace.push(`push_failed:${wi}`); },
    },
  });
  g1.onProgress(run => {
    trace.push(`progress:${run.wi}:${run.status}`);
    retryProgressDone?.resolve();
  });

  await g1.open('w', lane, {});
  assert.deepEqual(trace, ['progress:w:active', 'push_failed:w']);

  trace.length = 0;
  await g1.apply('w', { kind: 'decision', action: 'park', why: 'wait' }, g1.get('w'));
  assert.deepEqual(trace, ['push_failed:w']);

  const bare = join(remoteBase, 'w.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  execFileSync('git', ['config', 'receive.shallowUpdate', 'true'], { cwd: bare });
  const checked = await g1.checkout('w');
  try { await checked!.install(); } finally { await checked!.cleanup(); }

  trace.length = 0;
  retryProgressDone = Promise.withResolvers();
  t.mock.timers.tick(5000);
  await retryProgressDone.promise;
  assert.deepEqual(trace, ['push:w', 'progress:w:needs_owner']);
  await g1.close();

  const released: string[] = [];
  const g2 = new Guard({
    hub: 'local',
    root,
    slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stepTimeoutMs: 60000,
    bus: { publish() {} },
    stop: async () => {},
  });
  const leave = g2.landing.leave.bind(g2.landing);
  t.mock.method(g2.landing, 'leave', async (wi: string) => {
    released.push(wi);
    return leave(wi);
  });
  await g2.open('w', lane, {});
  assert.deepEqual(released, []);
  await g2.close();
});

test('decision comment retries are cleared before member stop and never scheduled after close starts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const root = await mkdtemp(join(tmpdir(), 'guard-comment-close-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let enqueueCalls = 0;
  const inFlightReject = Promise.withResolvers<void>();
  const wokenReached = Promise.withResolvers<void>();
  const wokenRelease = Promise.withResolvers<void>();
  const g = new Guard({
    hub: 'local',
    root,
    slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stepTimeoutMs: 60000,
    bus: { publish() {} },
    pendingwrites: {
      enqueue: async () => {
        enqueueCalls++;
        if (enqueueCalls === 1) throw new Error('hub down');
        await inFlightReject.promise;
        throw new Error('hub down during close');
      },
    },
    stop: async (_, session) => {
      if (session === 'w1') {
        wokenReached.resolve();
        await wokenRelease.promise;
        throw new Error('member stop failed');
      }
    },
  });

  await g.open('w', lane, {});
  await g.apply('w', { kind: 'decision', action: 'park', why: 'wait' }, g.get('w'));
  await g.apply('w', { kind: 'run.resumed' });
  await g.apply('w', next, g.get('w'));
  await g.setWoken('w', 'build', { session: 'w1', live: true });
  assert.equal(enqueueCalls, 2);

  const closing = g.close();
  await wokenReached.promise;
  inFlightReject.resolve();
  await tick();
  t.mock.timers.tick(10_000);
  await tick();
  assert.equal(enqueueCalls, 2);

  wokenRelease.resolve();
  await assert.rejects(closing, /member stop failed/);
  t.mock.timers.tick(10_000);
  await tick();
  assert.equal(enqueueCalls, 2);
});

test('discard releases landing lock before quarantine and clears capsule cache only after quarantine succeeds', async t => {
  const base = await mkdtemp(join(tmpdir(), 'guard-discard-cache-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'runs');
  const remoteBase = join(base, 'remote');
  await mkdir(root, { recursive: true });
  await mkdir(remoteBase, { recursive: true });
  const trace: string[] = [];
  let ticket!: ReturnType<typeof createTicketFollow>;
  const engine = new EngineGuard({
    hub: 'local',
    root,
    slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stepTimeoutMs: 60000,
    bus: { publish() {} },
    stop: async () => {},
  }, {
    dir: wi => join(root, wi),
    apart: () => undefined,
    follow: host => {
      ticket = createTicketFollow({
        root,
        capsule: { remoteBase, sessionID: () => undefined, history: () => [], log() {} },
      }, host);
      return ticket.hooks;
    },
  });
  const leave = ticket.landing.leave.bind(ticket.landing);
  t.mock.method(ticket.landing, 'leave', async (wi: string) => {
    trace.push(`leave:${wi}`);
    return leave(wi);
  });

  await engine.open('w', lane, {});
  const cached = ticket.copy('w');
  assert.ok(cached);

  trace.length = 0;
  await assert.rejects(engine.discard('w', () => {
    trace.push('quarantine:fail');
    throw new Error('move failed');
  }), /move failed/);
  assert.deepEqual(trace, ['leave:w', 'quarantine:fail']);
  assert.equal(ticket.copy('w'), cached);
  assert.ok(engine.placeOf('w'));

  trace.length = 0;
  await engine.discard('w', () => { trace.push('quarantine:ok'); });
  assert.deepEqual(trace, ['leave:w', 'quarantine:ok']);
  assert.notEqual(ticket.copy('w'), cached);
  await engine.close();
});
