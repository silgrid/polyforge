import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
