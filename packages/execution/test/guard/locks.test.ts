import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Guard, Slots, type LandingOptions } from '../../src/guard/index.ts';

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'landing-'));
  const queued = Promise.withResolvers<void>();
  const lost = Promise.withResolvers<void>();
  const events: string[] = [];
  const state = { offline: false, denied: false, refuseToken: false };
  const calls: string[] = [];
  const holders = new Map<string, string>();
  const requests = new Map<string, string>();
  const client: LandingOptions['client'] = {
    async acquireLease(kind, req) {
      const { work_item, request_id } = req;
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
      if (state.denied || holders.get(req.key) !== req.request_id) throw new Error('lost');
      assert.equal(req.token, 'fixture-grant');
      return { status: 'held', kind, key: req.key, request_id: req.request_id };
    },
    async releaseLease(kind, req) {
      if (state.offline || (state.refuseToken && req.token)) throw new Error('release unavailable');
      if (holders.get(req.key) === req.request_id) holders.delete(req.key);
      requests.delete(req.request_id);
      return { status: 'released', kind, key: req.key, request_id: req.request_id };
    },
    async lookupLease(request_id) {
      if (state.offline) throw new Error('offline');
      return { status: 'held', kind: 'landing', key: requests.get(request_id)!, request_id };
    },
  };
  const create = () => new Guard({
    root, hub: 'test', slots: new Slots({ job: 1, task: 1, heavy: 1 }), stepTimeoutMs: 60000,
    landing: { client, branch: () => 'main', pollMs: 2, renewMs: 10000 },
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
  state.denied = true;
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
