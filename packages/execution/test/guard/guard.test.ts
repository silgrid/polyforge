import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { renameSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { setImmediate as tick } from 'node:timers/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Guard, Slots, type GuardOptions, type LaneSnapshot } from '../../src/index.ts';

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
    message: async () => undefined, ...overrides,
  };
  return { g: new Guard(options), options, events, root };
}

const next = { kind: 'decision', action: 'next', target: 'review', why: 'ready' } as const;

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

test('pause queues work, abort removes waiters and resume drains in order', async () => {
  const slots = new Slots({ job: 1, task: 1, heavy: 1 });
  await slots.acquire('job', 'a');
  assert.equal(slots.pause().running, 1);
  const abort = new AbortController();
  const b = slots.acquire('job', 'b', abort.signal);
  const c = slots.acquire('job', 'c');
  slots.release('job', 'a');
  abort.abort();
  await assert.rejects(b);
  assert.equal(slots.pause().running, 0);
  slots.resume();
  await c;
  assert.equal(slots.pause().running, 1);
});

test('owner checks block only their own ticket and never read message content', async t => {
  const checking = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const { g } = await fixture(t, { message: async id => {
    switch (id) {
      case 'other': return { wi: 'b', from: 'owner' };
      case 'bot': return { wi: 'a', from: 'butler' };
      case 'valid':
        checking.resolve();
        await answer.promise;
        return { wi: 'a', from: 'owner', body: 'red' };
    }
  } });
  const a = await g.open('a', lane, {});
  const b = await g.open('b', lane, {});
  await assert.rejects(g.apply('a', next), /expect/);
  for (const perOwner of ['missing', 'other', 'bot']) {
    await assert.rejects(g.apply('a', { ...next, perOwner }, a), /owner/);
  }
  assert.deepEqual(g.get('a'), a);
  const first = g.apply('a', { ...next, perOwner: 'valid' }, a);
  await checking.promise;
  const second = g.apply('a', next, a);
  assert.equal((await g.apply('b', next, b)).seq, 2);
  assert.equal(g.get('a').seq, 1);
  answer.resolve();
  assert.equal((await first).seq, 2);
  await assert.rejects(second, /Stale/);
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

test('project exclusivity arbitrates concurrent opens and resumes, not other projects', async t => {
  const { g } = await fixture(t);
  const exclusive = { ...lane, header: { ...lane.header, exclusive: true } };
  const both = await Promise.allSettled([g.open('a', exclusive, {}), g.open('b', lane, {})]);
  assert.deepEqual(both.map(result => result.status), ['fulfilled', 'rejected']);
  await g.open('c', { ...exclusive, project: 'q' }, {});
  await g.apply('a', { kind: 'decision', action: 'park', why: 'hold' }, g.get('a'));
  await g.open('b', lane, {});
  await assert.rejects(g.apply('a', { kind: 'run.resumed' }), /Exclusive/);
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

test('decision summary counts accepted reworks, not rejected requests', async t => {
  const { g, options } = await fixture(t);
  await g.open('w', { ...lane, header: { ...lane.header, max_rework: 1 } }, {});
  const back = { ...next, action: 'rework' } as const;
  await g.apply('w', back, g.get('w'));
  await g.apply('w', back, g.get('w'));
  const fresh = new Guard(options);
  await fresh.recover();
  assert.deepEqual(fresh.summary('w'), {
    wi: 'w', lane: 'example', status: 'needs_owner', rework: 1, exhausted: true,
    decisions: 2, step: 'review', round: 2,
  });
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

test('three independent queues enforce host-wide ceilings and FIFO across hubs', async () => {
  const limits = { job: 2, task: 3, heavy: 1 };
  const slots = new Slots(limits);
  await Promise.all((['job', 'task', 'heavy'] as const).map(async kind => {
    const order: number[] = [];
    let count = 0;
    let peak = 0;
    await Promise.all(Array.from({ length: 12 }, async (_, i) => {
      const key = `${i % 2 ? 'hub1' : 'hub2'}/${i}`;
      await slots.acquire(kind, key);
      order.push(i);
      peak = Math.max(peak, ++count);
      await tick();
      count--;
      slots.release(kind, key);
    }));
    assert.deepEqual(order, Array.from({ length: 12 }, (_, i) => i));
    assert.equal(peak, limits[kind]);
  }));
  assert.equal(slots.pause().running, 0);
});
