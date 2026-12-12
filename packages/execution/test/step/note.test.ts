// `pf step note` through the step call: the note goes to the calling dispatch's own work item on the Cell's
// machine key, stamped with the call line's time; a call naming a work item or a time is refused before AIHub;
// the kind and mark take their Chinese names; the same note re-sent carries the same dedup; an AIHub without the
// routes, or one that does not answer, is said as such. Every call stays on the call ledger.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import * as stepcall from '@polyforge/pf-engine/stepcall';
import { Fixture, T } from './fixtures.ts';

const NOTE = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    id: 'win_1', work_item_id: 'wi_n1', slug: 'proj#1', kind: 'decision', title: 't', body: '', evidence: '', step: 'build', round: 1, spawn: 2,
    machine_id: 'm1', noted_at: '2026-12-07T09:00:00Z', created_at: '2026-12-07T09:00:01Z', state: 'open', ...over,
  });

function noteFixture(wi: string): Fixture {
  const f = new Fixture(wi);
  f.hub.client.setMachineIdentity('m1', generateKeyPairSync('ed25519').privateKey);
  f.as('build', 2);
  return f;
}

test('note.add: the own work item, the host stamp, the dispatch, a stable dedup; signed', T, async (t) => {
  const f = noteFixture('wi_n1');
  t.after(() => f.cleanup());
  f.hub.handler = () => NOTE();
  const a = await f.call('note.add', { kind: '自行决定', title: '  chose the cache  ', body: 'cheaper', evidence: 'npm test → 0' });
  assert.equal(a.code, 200, a.body);
  assert.match(a.body, /"id":"win_1"/);
  const c = f.hub.calls.at(-1)!;
  assert.equal(c.method, 'POST');
  assert.equal(c.path, '/api/v1/work-items/wi_n1/notes');
  const sent = JSON.parse(c.body);
  const call = (await f.ledger()).find((l) => l.kind === stepcall.KindCall && l.verb === 'note.add')!;
  assert.deepEqual(
    [sent.kind, sent.title, sent.body, sent.evidence, sent.step, sent.round, sent.spawn, sent.noted_at],
    ['decision', 'chose the cache', 'cheaper', 'npm test → 0', 'build', 1, 2, call.at],
  );
  assert.match(sent.dedup, /^[0-9a-f]{64}$/);
  await f.call('note.add', { kind: 'decision', title: 'chose the cache', body: 'cheaper', evidence: 'npm test → 0' });
  assert.equal(JSON.parse(f.hub.calls.at(-1)!.body).dedup, sent.dedup, 'the same note, the same dedup');
  await f.call('note.add', { kind: 'decision', title: 'chose the cache', body: 'other reason', evidence: 'npm test → 0' });
  assert.notEqual(JSON.parse(f.hub.calls.at(-1)!.body).dedup, sent.dedup);
  const result = (await f.ledger()).filter((l) => l.kind === stepcall.KindResult && l.verb === 'note.add');
  assert.equal(result.length, 3);
  assert.ok(result.every((l) => l.outcome === stepcall.OutcomeOK && (l.pending ?? null) === null), 'made at once, nothing pending');
});

test('note.add refuses a work item, a time, a bad kind or title before AIHub', T, async (t) => {
  const f = noteFixture('wi_n2');
  t.after(() => f.cleanup());
  f.hub.handler = () => NOTE();
  for (const [args, want] of [
    [{ kind: 'risk', title: 't', wi: 'wi_other' }, /\\"wi\\" is not yours to give/],
    [{ kind: 'risk', title: 't', noted_at: '2020-01-01T00:00:00Z' }, /\\"noted_at\\" is not yours to give/],
    [{ kind: 'guess', title: 't' }, /is none of decision, question, notice, out_of_scope, risk/],
    [{ kind: 'risk', title: 'a\nb' }, /one non-empty line/],
    [{ kind: 'risk', title: 't', extra: 1 }, /unknown field/],
  ] as const) {
    const a = await f.call('note.add', args);
    assert.equal(a.code, 400, `${JSON.stringify(args)}: ${a.body}`);
    assert.match(a.body, want);
  }
  assert.equal(f.hub.calls.length, 0, 'nothing reached AIHub');
});

test('note.list and note.mark: the own work item; marks take their Chinese names and the dash form', T, async (t) => {
  const f = noteFixture('wi_n3');
  t.after(() => f.cleanup());
  f.hub.handler = (c) => (c.method === 'GET' ? '{"notes":[],"tickets":[]}' : NOTE({ state: 'follow_up' }));
  let a = await f.call('note.list', {});
  assert.equal(a.code, 200, a.body);
  assert.equal(f.hub.calls.at(-1)!.path, '/api/v1/work-items/wi_n3/notes');
  a = await f.call('note.mark', { id: 'win_1', state: '尾巴', reason: 'later' });
  assert.equal(a.code, 200, a.body);
  assert.equal(f.hub.calls.at(-1)!.path, '/api/v1/work-items/wi_n3/notes/win_1/mark');
  assert.deepEqual(JSON.parse(f.hub.calls.at(-1)!.body), { state: 'follow_up', reason: 'later' });
  await f.call('note.mark', { id: 'win_1', state: 'follow-up' });
  assert.equal(JSON.parse(f.hub.calls.at(-1)!.body).state, 'follow_up');
  const n = f.hub.calls.length;
  assert.equal((await f.call('note.mark', { id: 'win_1', state: 'agreed' })).code, 400);
  assert.equal((await f.call('note.mark', { state: 'handled' })).code, 400);
  assert.equal((await f.call('note.list', { wi: 'wi_other' })).code, 400);
  assert.equal(f.hub.calls.length, n);
});

test('note: an AIHub without the routes, or without an answer, is DAEMON-503 naming why; its refusal passes as is', T, async (t) => {
  const f = noteFixture('wi_n4');
  t.after(() => f.cleanup());
  f.hub.handler = () => ({ status: 404, body: '404 page not found\n' });
  let a = await f.call('note.add', { kind: 'risk', title: 't' });
  assert.equal(a.code, 503, a.body);
  assert.match(a.body, /predates run notes/);
  f.hub.handler = () => {
    throw new Error('connection refused');
  };
  a = await f.call('note.add', { kind: 'risk', title: 't' });
  assert.equal(a.code, 503, a.body);
  assert.match(a.body, /did not answer/);
  f.hub.handler = () => ({ status: 403, body: '{"code":"AUTH-403","detail":"machine m1 does not hold the current session of wi_n4"}' });
  a = await f.call('note.add', { kind: 'risk', title: 't' });
  assert.equal(a.code, 403, a.body);
  assert.match(a.body, /does not hold the current session/);
});

test('note: outside a step is refused and unrecorded', T, async (t) => {
  const f = noteFixture('wi_n5');
  t.after(() => f.cleanup());
  const a = await f.call('note.add', { kind: 'risk', title: 't' }, null);
  assert.equal(a.code, 403, a.body);
  assert.equal((await f.ledger()).length, 0);
});
