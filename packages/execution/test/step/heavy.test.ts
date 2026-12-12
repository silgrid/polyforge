// `pf step heavy`'s verbs on POST /step/call: the dispatch is the token's, the lease answers only it, each call is on
// the ledger, and an accepted hand-off ends the dispatch's leases with its tokens.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HeavyLeases, VerifyQueue } from '../../src/resources/index.ts';
import { Fixture, T, c4Body } from './fixtures.ts';

function bound(wi: string) {
  const f = new Fixture(wi);
  const q = new VerifyQueue(1, 1000, { load: () => 0 });
  f.cell.heavy = new HeavyLeases(q);
  return { f, q };
}

test('heavy.enter / wait / renew / release through the step face', T, async (t) => {
  const { f, q } = bound('wi_hv1');
  t.after(() => f.cleanup());
  const blocker = q.enter({ wi: 'wi_x', step: 'verification', priority: '' });
  f.as('review', 2);
  let a = await f.call('heavy.enter', { key: 'go test ./...' });
  assert.equal(a.code, 200, a.body);
  const entered = JSON.parse(a.body);
  assert.equal(entered.granted, false);
  assert.equal(entered.position, 1);
  const waiting = f.call('heavy.wait', { lease: entered.lease, wait_ms: 10_000 });
  blocker.release();
  a = await waiting;
  assert.equal(JSON.parse(a.body).granted, true, a.body);
  a = await f.call('heavy.renew', { lease: entered.lease });
  assert.equal(a.code, 200, a.body);
  // another dispatch of the same work item cannot renew it
  f.as('review', 3);
  a = await f.call('heavy.renew', { lease: entered.lease });
  assert.equal(a.code, 410, a.body);
  assert.match(a.body, /not held by this dispatch/);
  f.as('review', 2);
  a = await f.call('heavy.release', { lease: entered.lease });
  assert.equal(a.code, 200, a.body);
  assert.equal(q.admittedFor(f.wi), false);
  const verbs = (await f.ledger()).filter((l) => l.kind === 'call').map((l) => l.verb);
  assert.deepEqual(verbs, ['heavy.enter', 'heavy.wait', 'heavy.renew', 'heavy.renew', 'heavy.release']);
});

test('an accepted hand-off releases the dispatch leases; a station without the queue refuses', T, async (t) => {
  const { f, q } = bound('wi_hv2');
  t.after(() => f.cleanup());
  f.as('review', 1);
  const a = await f.call('heavy.enter', { key: 'k' });
  assert.equal(JSON.parse(a.body).granted, true, a.body);
  assert.equal(q.admittedFor(f.wi), true);
  const h = await f.call('handoff', { status: 'fail', body: c4Body() });
  assert.equal(h.code, 200, h.body);
  assert.equal(q.admittedFor(f.wi), false);
  f.cell.heavy = null;
  f.as('review', 2);
  const r = await f.call('heavy.enter', { key: 'k' });
  assert.equal(r.code, 500, r.body);
  assert.match(r.body, /no heavy-run queue/);
});

test('heavy.enter needs the command key; an unknown heavy verb is refused naming the verbs', T, async (t) => {
  const { f } = bound('wi_hv3');
  t.after(() => f.cleanup());
  f.as('review', 1);
  let a = await f.call('heavy.enter', {});
  assert.equal(a.code, 400, a.body);
  a = await f.call('heavy.hold', {});
  assert.equal(a.code, 400, a.body);
  assert.match(a.body, /heavy\.enter, heavy\.wait, heavy\.renew, heavy\.release/);
});
