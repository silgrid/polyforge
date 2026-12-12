// `pf step followup` through the step call: only the lane's wrap step reports, on the Cell's machine key, for the
// dispatch's own work item (args naming a work item, a step or a project refused before AIHub); an item seen a second
// time files one work item to encode it as a check — source ai, following up the reporting work item, claiming the
// item in the same create — and a repeated report whose item another work item already claimed files none; an AIHub
// without the routes is said as such.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import * as capsule from '@polyforge/pf-core/capsule';
import { Fixture, T, writeLane } from './fixtures.ts';

const item = (over: Record<string, unknown> = {}) => ({
  id: 'fu_1', project: 'proj', fp: 'x', title: 'retry budget is not logged', severity: 'unrated', state: 'unclaimed', occurrences: 1,
  sources: [{ work_item_id: 'wi_f1', slug: 'proj#1', created_at: 't' }], created_by: 'u', created_at: 't', updated_at: 't', ...over,
});

function wrapFixture(wi: string, step = 'wrap'): Fixture {
  const f = new Fixture(wi);
  writeLane(join(f.capDir, capsule.DirWorkflows), 'develop', 'steps:\n  - id: build\n  - id: wrap\n    wrap: true\n');
  f.hub.client.setMachineIdentity('m1', generateKeyPairSync('ed25519').privateKey);
  f.writeExec({ build: { status: capsule.StepDone, round: 1 }, wrap: { status: capsule.StepInProgress, round: 1 } });
  f.as(step, 1);
  return f;
}

test('followup.add: the wrap step reports its own work item on the machine key; another step is refused', T, async (t) => {
  const f = wrapFixture('wi_f1');
  t.after(() => f.cleanup());
  f.hub.handler = () => JSON.stringify({ followup: item(), created: true, linked: true });
  const a = await f.call('followup.add', { title: '  retry budget is not logged ', area: 'core', note: 'win_1' });
  assert.equal(a.code, 200, a.body);
  const c = f.hub.calls.at(-1)!;
  assert.deepEqual([c.method, c.path], ['POST', '/api/v1/work-items/wi_f1/followups']);
  const sent = JSON.parse(c.body);
  assert.deepEqual([sent.title, sent.area, sent.note_id, sent.step], ['retry budget is not logged', 'core', 'win_1', 'wrap']);
  assert.ok(sent.nonce, 'a signed report carries a nonce');
  assert.equal(JSON.parse(a.body).encode_check, undefined);

  for (const [args, want] of [
    [{ title: 't', wi: 'wi_other' }, /\\"wi\\" is not yours to give/],
    [{ title: 't', step: 'build' }, /\\"step\\" is not yours to give/],
    [{ title: 'a\nb' }, /one non-empty line/],
  ] as const) {
    const r = await f.call('followup.add', args);
    assert.equal(r.code, 400, r.body);
    assert.match(r.body, want);
  }

  const other = wrapFixture('wi_f2', 'build');
  t.after(() => other.cleanup());
  const r = await other.call('followup.add', { title: 't' });
  assert.equal(r.code, 403, r.body);
  assert.match(r.body, /not its lane's wrap step/);
  assert.equal(other.hub.calls.length, 0);
});

test('an item seen twice files one work item to encode it as a check; a repeat finds the claim and files none', T, async (t) => {
  const f = wrapFixture('wi_f1');
  t.after(() => f.cleanup());
  const twice = item({ occurrences: 2, sources: [{ work_item_id: 'wi_a', slug: 'proj#4', created_at: 't' }, { work_item_id: 'wi_f1', slug: 'proj#1', created_at: 't' }] });
  let created = 0;
  f.hub.handler = (c) => {
    if (c.path === '/api/v1/work-items/wi_f1/followups') return JSON.stringify({ followup: twice, created: false, linked: true });
    if (c.method === 'POST' && c.path === '/api/v1/work-items') {
      created++;
      if (created > 1) return { status: 409, body: JSON.stringify({ code: 'CORE-409', detail: 'follow-up fu_1 is claimed by work item wi_9', extra: { reason: 'FOLLOWUP_CLAIMED' } }) };
      return { status: 201, body: JSON.stringify({ id: 'wi_9', slug: 'proj#9' }) };
    }
    if (c.method === 'GET' && c.path.startsWith('/api/v1/followups?')) return JSON.stringify({ followups: [item({ state: 'claimed', claim_wi: 'wi_9', claim_slug: 'proj#9' })], total: 1 });
    throw new Error(`unexpected ${c.method} ${c.path}`);
  };
  let a = await f.call('followup.add', { title: 'retry budget is not logged' });
  assert.equal(a.code, 200, a.body);
  assert.equal(JSON.parse(a.body).encode_check, 'proj#9');
  const create = f.hub.calls.find((c) => c.method === 'POST' && c.path === '/api/v1/work-items')!;
  const body = JSON.parse(create.body);
  assert.equal(body.source, 'ai');
  assert.deepEqual(body.claims_followups, ['fu_1']);
  assert.deepEqual(body.relations, [{ kind: 'follows_up', from: 'wi_f1' }]);
  assert.match(body.goal, /^编码成检查：retry budget is not logged$/);
  a = await f.call('followup.add', { title: 'retry budget is not logged' });
  assert.equal(a.code, 200, a.body);
  assert.equal(JSON.parse(a.body).encode_check, 'proj#9', 'the work item already filed is answered');
  assert.equal(created, 2);
});

test('followup.list: the project, mine narrows to the own work item; an AIHub without the ledger is said as such', T, async (t) => {
  const f = wrapFixture('wi_f1');
  t.after(() => f.cleanup());
  f.hub.handler = () => JSON.stringify({ followups: [item()], total: 1 });
  const a = await f.call('followup.list', { mine: true, state: 'unclaimed' });
  assert.equal(a.code, 200, a.body);
  assert.equal(f.hub.calls.at(-1)!.path, '/api/v1/followups?project=proj&source=wi_f1&state=unclaimed');
  f.hub.handler = () => ({ status: 404, body: '404 page not found\n' });
  const r = await f.call('followup.add', { title: 't' });
  assert.equal(r.code, 503, r.body);
  assert.match(r.body, /predates the follow-up ledger/);
});
