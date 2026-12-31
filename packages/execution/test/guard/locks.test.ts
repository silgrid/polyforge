import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';
import { GoRawJSON, PfError } from '@polyforge/kernel';
import { Guard, Slots, type LandingOptions } from '../../src/guard/index.ts';

const expired = () => new PfError('CORE-409', 'lease landing/r expired', new GoRawJSON('{"reason":"LEASE_LOST"}'));

async function setup(t: TestContext, renewMs = 10000) {
  const root = await mkdtemp(join(tmpdir(), 'landing-'));
  const queued = Promise.withResolvers<void>();
  const lost = Promise.withResolvers<void>();
  const events: string[] = [];
  const state: {
    offline: boolean;
    denied?: Error;
    refuseToken: boolean;
    lookup?: Error;
    release?: Error;
    acquire?: Error;
    beforeRelease?: () => Promise<void>;
    asked: number;
    renewals: number;
  } = { offline: false, refuseToken: false, asked: 0, renewals: 0 };
  const calls: string[] = [];
  const holders = new Map<string, string>();
  const requests = new Map<string, string>();
  const client: LandingOptions['client'] = {
    async acquireLease(kind, req) {
      const { work_item, request_id } = req;
      if (state.acquire) { state.asked++; throw state.acquire; }
      const key = `${req.repo}/${req.branch}`;
      requests.set(request_id, key);
      if (holders.has(key)) {
        queued.resolve();
        return { status: 'queued', key, kind, request_id };
      }
      calls.push(`${work_item}:${key}`);
      holders.set(key, request_id);
      return { status: 'granted', key, kind, request_id, token: 'fixture-grant' };
    },
    async renewLease(kind, req) {
      state.renewals++;
      if (state.denied || holders.get(req.key) !== req.request_id) throw state.denied ?? expired();
      assert.equal(req.token, 'fixture-grant');
      return { status: 'held', kind, key: req.key, request_id: req.request_id };
    },
    async releaseLease(kind, req) {
      await state.beforeRelease?.();
      if (state.release) throw state.release;
      if (state.offline || (state.refuseToken && req.token)) throw new Error('release unavailable');
      if (holders.get(req.key) === req.request_id) holders.delete(req.key);
      requests.delete(req.request_id);
      return { status: 'released', kind, key: req.key, request_id: req.request_id };
    },
    async lookupLease(request_id) {
      if (state.offline) throw new Error('offline');
      if (state.lookup) throw state.lookup;
      return { status: 'held', kind: 'landing', key: requests.get(request_id)!, request_id };
    },
  };
  const create = () => new Guard({
    root, hub: 'test', slots: new Slots({ job: 1, task: 1, heavy: 1 }), stepTimeoutMs: 60000,
    landing: { client, branch: () => 'main', pollMs: 2, renewMs },
    bus: { publish(topic, kind) {
      events.push(`${topic}:${kind}`);
      if (kind === 'landing.lost') lost.resolve();
    } },
    pendingwrites: { enqueue: async () => {} }, stop: async () => {},
  });
  const g = create();
  t.after(async () => {
    await g.landing.leave('a');
    await g.landing.leave('b');
    await rm(root, { recursive: true, force: true });
  });
  return { g, create, root, queued, lost, state, calls, holders, requests, events };
}

test('one multi-repo interval survives sync; merge releases it to a queued peer', async t => {
  const { g, calls, queued, holders, requests, root } = await setup(t);
  const steps = [{ id: 'sync', run: 'tool:sync' }, { id: 'merge', run: 'tool:merge' }];
  await g.open('a', { project: 'p', header: { lane: 'tools', steps } }, {});
  await g.apply('a', { kind: 'tool.started', tool: 'sync' });
  await Promise.all([g.landing.enter('a', ['z', 'a', 'a']), g.landing.enter('a', ['a', 'z'])]);
  await g.apply('a', { kind: 'tool.done', tool: 'sync' });
  const peer = g.landing.enter('b', ['z', 'a']);
  await queued.promise;
  assert.deepEqual(calls, ['a:a/main', 'a:z/main']);
  await g.apply('a', { kind: 'tool.started', tool: 'merge' });
  await g.landing.check('a');
  assert.doesNotMatch(await readFile(join(root, 'landing-leases.json'), 'utf8'), /fixture-grant/);
  await g.apply('a', { kind: 'tool.done', tool: 'merge' });
  await peer;
  await assert.rejects(g.landing.check('a'));
  await g.landing.check('b');
  assert.deepEqual(calls, ['a:a/main', 'a:z/main', 'b:a/main', 'b:z/main']);
  await g.landing.leave('b');
  await g.landing.leave('b');
  assert.equal(holders.size + requests.size, 0);
});

test('cancelling a queued group withdraws its request and releases earlier grants', async t => {
  const { g, queued, holders, requests } = await setup(t);
  await g.landing.enter('a', ['z']);
  const abort = new AbortController();
  const peer = g.landing.enter('b', ['a', 'z'], abort.signal);
  await queued.promise;
  abort.abort();
  await assert.rejects(peer);
  assert.deepEqual([...holders.keys()], ['z/main']);
  assert.equal(requests.size, 1);
  await g.landing.check('a');
});

test('a lost lease invalidates the whole interval and notifies once', async t => {
  const { g, state, events, holders } = await setup(t);
  await g.landing.enter('a', ['a', 'z']);
  state.denied = expired();
  const checked = await Promise.allSettled([g.landing.check('a'), g.landing.check('a')]);
  assert.deepEqual(checked.map(r => r.status), ['rejected', 'rejected']);
  await assert.rejects(g.landing.check('a'));
  assert.equal(holders.size, 0);
  assert.deepEqual(events, ['run/test/a:landing.lost']);
});

test('park retries release by request id after the first release fails', async t => {
  const { g, state, holders } = await setup(t);
  const initial = await g.open('a', { project: 'p', header: { lane: 'tools', steps: [] } }, {});
  await g.landing.enter('a', ['a']);
  state.refuseToken = true;
  await g.apply('a', { kind: 'decision', action: 'park', why: 'hold' }, initial);
  assert.equal(holders.size, 0);
});

test('rework to a step before the lock-taking tool releases the landing lock; after it keeps it', async t => {
  const { g, holders } = await setup(t);
  const steps = [{ id: 'alpha', run: 'session' }, { id: 'lock', run: 'tool:sync' }, { id: 'check', run: 'session' }, { id: 'land', run: 'tool:merge' }];
  await g.open('a', { project: 'p', header: { lane: 'tools', max_rework: 2, steps } }, {});
  await g.landing.enter('a', ['a']);
  await g.apply('a', { kind: 'decision', action: 'rework', target: 'check', why: 'advance' }, g.get('a'));
  await g.landing.check('a');
  assert.equal(holders.size, 1);
  await g.apply('a', { kind: 'decision', action: 'rework', target: 'alpha', why: 'back' }, g.get('a'));
  await assert.rejects(g.landing.check('a'), /not held/);
  assert.equal(holders.size, 0);
});

test('a merge that failed keeps the landing lock until the ticket merges, goes back before sync, on past the merge, stops or ends', async t => {
  const { g, holders, root } = await setup(t);
  const steps = [{ id: 'build', run: 'session' }, { id: 'sync', run: 'tool:sync' }, { id: 'verify', run: 'session' }, { id: 'merge', run: 'tool:merge' }, { id: 'land', run: 'session' }];
  const decide = (decision: object) => g.apply('a', { kind: 'decision', why: 'why', ...decision } as never, g.get('a'));
  const merge = async (end: object) => {
    await g.apply('a', { kind: 'tool.started', tool: 'merge' });
    await g.apply('a', { kind: 'tool.done', tool: 'merge', ...end });
  };
  const ways: Record<string, () => Promise<unknown>> = {
    merged: () => merge({ result: { status: 'merged' } }),
    'base-moved': () => merge({ result: { status: 'base-moved' } }),
    'back before sync': () => decide({ action: 'rework', target: 'build' }),
    'a step before sync started': () => g.apply('a', { kind: 'step.started', step: 'build', session: 's', brief_sent: 'b' } as never),
    'on past the merge': () => g.apply('a', { kind: 'step.started', step: 'land', session: 's', brief_sent: 'b' } as never),
    parked: () => decide({ action: 'park' }),
    failed: () => decide({ action: 'fail' }),
    done: () => decide({ action: 'done' }),
    discarded: () => g.discard('a', () => {}),
    'host stopped': () => g.close(),
  };
  for (const [way, go] of Object.entries(ways)) {
    await g.open('a', { project: 'p', header: { lane: 'tools', max_rework: 9, steps } }, {});
    await g.landing.enter('a', ['a']);
    await merge({ cause: 'no answer' });
    await merge({ cause: 'no answer again' });
    await decide({ action: 'rework', target: 'verify' });
    await g.landing.check('a');
    await go();
    assert.equal(holders.size, 0, way);
    if (way !== 'host stopped') await g.discard('a', () => rmSync(join(root, 'a'), { recursive: true, force: true }));
  }
});

test('a lane with a second sync and merge holds the landing lock for each pair', async t => {
  const { g, holders } = await setup(t);
  const steps = [{ id: 'sync', run: 'tool:sync' }, { id: 'merge', run: 'tool:merge' }, { id: 'more', run: 'session' },
    { id: 'sync-again', run: 'tool:sync' }, { id: 'verify', run: 'session' }, { id: 'merge-again', run: 'tool:merge' }];
  await g.open('a', { project: 'p', header: { lane: 'tools', steps } }, {});
  const use = async (tool: 'sync' | 'merge', step: string, held: number, end: object = { result: {} }) => {
    await g.apply('a', { kind: 'tool.started', tool, step });
    if (tool === 'sync') await g.landing.enter('a', ['a']);
    await g.apply('a', { kind: 'tool.done', tool, ...end });
    assert.equal(holders.size, held, step);
  };
  await use('sync', 'sync', 1);
  await use('merge', 'merge', 0);
  await use('sync', 'sync-again', 1);
  await g.apply('a', { kind: 'decision', action: 'next', target: 'verify', why: 'why' }, g.get('a'));
  await use('merge', 'merge-again', 1, { cause: 'no answer' });
  await g.landing.check('a');
  await use('merge', 'merge-again', 0);
});

test('unconfirmed lease recovery blocks re-entry until the hub reconnects', async t => {
  const { g, create, state, requests } = await setup(t);
  await g.landing.enter('a', ['a']);
  state.offline = true;
  await g.landing.leave('a');
  assert.equal(requests.size, 1);
  const restarted = create();
  await restarted.recover();
  await assert.rejects(restarted.landing.enter('a', ['b']), /offline/);
  state.offline = false;
  await restarted.landing.enter('a', ['b']);
  assert.equal(requests.size, 1);
  await restarted.landing.leave('a');
  assert.equal(requests.size, 0);
});

async function until(done: () => boolean, what: string) {
  for (const end = Date.now() + 20_000; !done(); await sleep(5)) assert.ok(Date.now() < end, what);
}

test('a taken lock answers at once, queues on, and tells when it is granted', { timeout: 30_000 }, async t => {
  const { g, events, holders } = await setup(t);
  assert.equal(await g.landing.enter('a', ['r']), true);
  const abort = new AbortController();
  const answer = await Promise.race([g.landing.enter('b', ['r'], abort.signal), sleep(300, 'still waiting')]);
  assert.equal(answer, false);
  abort.abort();
  assert.equal(await g.landing.enter('b', ['r']), false);
  assert.deepEqual([g.landing.queues('a'), g.landing.queues('b')], [false, true]);
  assert.deepEqual(events, []);
  await g.landing.leave('a');
  await until(() => events.length > 0, 'the grant was not told');
  assert.equal(g.landing.queues('b'), false);
  assert.equal(await g.landing.enter('b', ['r']), true);
  await g.landing.check('b');
  assert.equal(holders.size, 1);
  assert.deepEqual(events, ['run/test/b:landing.granted']);
});

test('a queue outlives an unreachable AIHub, and its refusal of the request tells of the loss once', { timeout: 30_000 }, async t => {
  const { g, state, events, requests } = await setup(t);
  await g.landing.enter('a', ['r']);
  assert.equal(await g.landing.enter('b', ['r']), false);
  state.acquire = new Error('ECONNRESET');
  await until(() => state.asked > 5, 'it stopped asking');
  assert.equal(g.landing.queues('b'), true);
  state.acquire = new PfError('CORE-404', 'no such work item');
  await until(() => events.length > 0, 'the refusal was not told');
  await until(() => requests.size === 1, 'the refused request was not withdrawn');
  assert.equal(g.landing.queues('b'), false);
  assert.deepEqual(events, ['run/test/b:landing.lost']);
});

test('AIHub away for a moment keeps the lock and its refusal ends it', { timeout: 30_000 }, async t => {
  const { g, state, events } = await setup(t, 5);
  await g.landing.enter('a', ['r']);
  for (const away of [new Error('ECONNRESET'), new PfError('AUTH-401', 'unauthorized')]) {
    state.denied = away;
    const seen = state.renewals;
    await until(() => state.renewals >= seen + 3, 'it stopped renewing');
    await assert.rejects(g.landing.check('a'));
    assert.deepEqual(events, []);
  }
  state.denied = undefined;
  await g.landing.check('a');
  state.denied = expired();
  await until(() => events.length > 0, 'the loss was not told');
  await sleep(30);
  assert.deepEqual(events, ['run/test/a:landing.lost']);
  await assert.rejects(g.landing.check('a'), /not held/);
});

test('leave waits for a refused renewal drop to finish releasing and updating the journal', { timeout: 30_000 }, async t => {
  const { g, state, events, root } = await setup(t, 5);
  await g.landing.enter('a', ['r']);
  const releasing = Promise.withResolvers<void>();
  const finishRelease = Promise.withResolvers<void>();
  t.after(() => finishRelease.resolve());
  state.beforeRelease = async () => {
    releasing.resolve();
    await finishRelease.promise;
  };
  state.denied = expired();
  await until(() => events.length > 0, 'the loss was not told');
  await releasing.promise;
  let left = false;
  const leaving = g.landing.leave('a').then(() => {
    left = true;
  });
  await setImmediate();
  assert.equal(left, false);
  finishRelease.resolve();
  await leaving;
  const journal = JSON.parse(await readFile(join(root, 'landing-leases.json'), 'utf8'));
  assert.deepEqual(journal, []);
});

test('a lease that expired while the host was down does not block the next sync', async t => {
  const { g, create, state, holders, root } = await setup(t);
  await g.landing.enter('a', ['r']);
  state.lookup = expired();
  holders.clear();
  const restarted = create();
  await restarted.recover();
  assert.equal(await restarted.landing.enter('b', ['r']), true);
  const journal = JSON.parse(await readFile(join(root, 'landing-leases.json'), 'utf8'));
  assert.deepEqual(journal.map((entry: { work_item: string }) => entry.work_item), ['b']);
  state.lookup = undefined;
  await restarted.landing.leave('b');
});

for (const [name, waits] of [['has the lock', false], ['queues for it', true]] as const) {
  test(`a ticket whose session is taken away while it ${name} does not block the next sync`, { timeout: 30_000 }, async t => {
    const { g, create, state, holders, root } = await setup(t);
    if (waits) holders.set('r/main', 'another host');
    assert.equal(await g.landing.enter('a', ['r']), !waits);
    state.release = state.lookup = new PfError('AUTH-403', 'machine m does not hold the current session of a', new GoRawJSON('{"reason":"LEASE_SESSION_NOT_HELD"}'));
    const restarted = create();
    await restarted.recover();
    await g.landing.leave('a');
    holders.clear();
    for (const guard of [g, restarted]) {
      assert.equal(await guard.landing.enter('b', ['r']), true);
      const journal = JSON.parse(await readFile(join(root, 'landing-leases.json'), 'utf8'));
      assert.deepEqual(journal.map((entry: { work_item: string }) => entry.work_item), ['b']);
      state.release = undefined;
      await guard.landing.leave('b');
    }
  });
}
