// hub: the hub writes' station side — the sink files a ticket once per key on its named
// lane and treats its own repeated attrs write as no failure; an empty batch is a recorded no-op; an attrs write on
// the owner's word carries that owner message verbatim, which the executor sends to AIHub with the write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { GoRawJSON } from '@polyforge/kernel';
import * as stepcall from '../../src/step/ops.ts';
import { stepHubSink } from '../../src/step/index.ts';
import { ticketKeyLine } from '../../src/step/keyedfile.ts';
import { FakeHub, Fixture, T } from './fixtures.ts';

test('keyed filing on done signs the named bundle without a lane pin, even after a lost response', T, async t => {
  const f = new Fixture('wi_parent');
  t.after(() => f.cleanup());
  f.hub.client.setMachineIdentity('m_test', generateKeyPairSync('ed25519').privateKey);
  let posted: Record<string, unknown> | undefined;
  f.hub.handler = ({method, path, body}) => {
    if (method === 'GET') {
      const params = new URL(path, 'http://fixture.invalid').searchParams;
      assert.equal(params.get('bundle'), 'builder');
      assert.equal(params.get('project'), 'proj');
      return JSON.stringify({items: posted ? [{ ...posted, id: 'wi_child', slug: 'proj#2' }] : []});
    }
    assert.equal(method, 'POST');
    posted = JSON.parse(body);
    throw new Error('lost acknowledgement');
  };
  const file = { lane: 'builder', key: 'parent/child', goal: 'fix', content: 'details' };
  const issued = await Promise.all([f.call('hub.file', file), f.call('hub.file', file)]);
  assert.deepEqual(issued.map(x => x.code), [200, 200]);
  assert.equal(f.pending().length, 1);
  assert.equal(f.hub.calls.length, 0);
  const finish = () => f.call('handoff', {status:'done', body:'complete'});
  assert.equal((await finish()).code, 500);
  assert.equal(posted?.bundle_name, 'builder');
  assert.equal(Object.hasOwn(posted!, 'lane_pin'), false);
  assert.equal(posted?.source, 'ai');
  assert.ok(f.hub.calls.find(c => c.method === 'POST')?.signed);
  assert.match(String(posted?.content), /integration-ticket-key: parent\/child/);
  assert.equal((await finish()).code, 200);
  assert.equal(f.hub.calls.filter(c => c.method === 'POST').length, 1);
});

test('a replayed file answers the ticket filed under its key, never a second', T, async () => {
  const hub = new FakeHub();
  const posted: string[] = [];
  hub.handler = (c) => {
    if (c.method === 'GET') {
      return JSON.stringify({ items: [
        { id: 'wi_other', slug: 'p#100', content: 'another ticket\n' },
        { id: 'wi_f', slug: 'p#101', content: 'the fix\n\n' + ticketKeyLine('wi_batch/full-gate/s1/fix_tickets/0') + '\n' },
      ] });
    }
    posted.push(JSON.parse(c.body).content);
    return '{"id":"wi_new","slug":"p#102"}';
  };
  const sink = stepHubSink(hub.client);
  let ref = await sink.file(null, { verb: stepcall.HubFile, lane: 'develop', key: 'wi_batch/full-gate/s1/fix_tickets/0', project: 'p', goal: 'fix it', content: 'the fix' }, 'collect');
  assert.equal(ref, 'p#101');
  assert.equal(posted.length, 0);
  ref = await sink.file(null, { verb: stepcall.HubFile, lane: 'develop', key: 'wi_batch/full-gate/s1/fix_tickets/1', project: 'p', goal: 'fix that', content: 'the other fix' }, 'collect');
  assert.equal(ref, 'p#102');
  assert.equal(posted.length, 1);
  assert.ok(posted[0]!.includes(ticketKeyLine('wi_batch/full-gate/s1/fix_tickets/1')));
});

test('a fence refusal whose key holds the value written is no failure', T, async () => {
  const hub = new FakeHub();
  let rec: Record<string, unknown> = { state: 'landed', repos: ['app'] };
  let writes = 0;
  hub.handler = (c) => {
    if (c.method === 'PATCH' && c.path === '/api/v1/work-items/p%237/attrs') {
      const u = JSON.parse(c.body);
      if (u.key !== 'integration') return { status: 400, body: '{"code":"CORE-400","detail":"bad key"}' };
      const want = u.if?.['integration.state'];
      if (want !== undefined && want !== rec.state) return { status: 409, body: JSON.stringify({ code: 'CORE-409', detail: 'attrs.integration.state is not ' + JSON.stringify(want) }) };
      writes++;
      rec = u.value;
      return JSON.stringify({ id: 'wi_s', slug: 'p#7', attrs: { integration: rec } });
    }
    if (c.method === 'GET' && c.path === '/api/v1/work-items/p%237') return JSON.stringify({ id: 'wi_s', slug: 'p#7', attrs: { integration: rec } });
    return { status: 404, body: '' };
  };
  hub.client.setMachineIdentity('m_test', generateKeyPairSync('ed25519').privateKey);
  const sink = stepHubSink(hub.client);
  const op = (value: string): stepcall.Op => ({ verb: stepcall.HubAttrs, target: 'p#7', name: 'integration', value: new GoRawJSON(value), if: { 'integration.state': 'landed' } });
  const merged = '{"state":"merged","repos":["app"],"batch":"p#50"}';
  await sink.attrs(null, op(merged));
  assert.equal(writes, 1);
  await sink.attrs(null, op(merged));
  assert.equal(writes, 1, 'the repeated write is no failure and writes nothing again');
  await assert.rejects(sink.attrs(null, op('{"state":"reverted","repos":["app"]}')), /CORE-409/);
  await assert.rejects(sink.attrs(null, { ...op(merged), name: 'other' }), /CORE-400/);
});

test('the ticket is looked up and filed on its own lane', T, async () => {
  const hub = new FakeHub();
  const listed: string[] = [];
  const created: string[] = [];
  hub.handler = (c) => {
    if (c.method === 'GET') {
      const bundle = new URL('http://h' + c.path).searchParams.get('bundle');
      if (bundle) listed.push(bundle);
      return '{"items":[]}';
    }
    created.push(JSON.parse(c.body).bundle_name);
    return '{"id":"wi_fix","slug":"p#101"}';
  };
  await stepHubSink(hub.client).file(null, { verb: stepcall.HubFile, lane: 'builder', key: 'k1', project: 'p', goal: 'fix it', content: 'c' }, 'collect');
  assert.deepEqual([listed, created], [['builder'], ['builder']]);
  assert.match(stepcall.checkOp({ verb: stepcall.HubFile, key: 'k2', goal: 'fix it', content: 'c' })?.message ?? '', /--lane is required/);
});

test('a ticket whose key starts with this key is another ticket', T, async () => {
  const hub = new FakeHub();
  let posts = 0;
  hub.handler = (c) => {
    if (c.method === 'GET') return JSON.stringify({ items: [{ id: 'wi_ten', slug: 'p#10', content: 'fix ten\n\nintegration-ticket-key: fix-10\n' }] });
    posts++;
    return '{"id":"wi_one","slug":"p#11"}';
  };
  const file = (key: string) => stepHubSink(hub.client).file(null, { verb: stepcall.HubFile, lane: 'develop', key, project: 'p', goal: 'fix it', content: 'c' }, 'collect');
  assert.deepEqual([await file('fix-1'), await file('fix-10'), posts], ['p#11', 'p#10', 1]);
});

test('a filed ticket\'s relations ride its create; a ticket filed before is answered as it is', T, async () => {
  const hub = new FakeHub();
  const bodies: Record<string, unknown>[] = [];
  hub.handler = (c) => {
    if (c.method === 'GET') return '{"items":[]}';
    bodies.push(JSON.parse(c.body));
    return '{"id":"wi_fix","slug":"p#101"}';
  };
  const sink = stepHubSink(hub.client);
  const rels = [{ kind: 'fixes', from: 'wi_culprit' }, { kind: 'follows_up', from: 'p#9' }];
  await sink.file(null, { verb: stepcall.HubFile, lane: 'develop', key: 'k1', project: 'p', goal: 'fix it', content: 'c', relations: rels }, 'full-gate');
  await sink.file(null, { verb: stepcall.HubFile, lane: 'develop', key: 'k2', project: 'p', goal: 'fix that', content: 'c' }, 'full-gate');
  assert.deepEqual(bodies.map((b) => b.relations), [rels, undefined], 'no relations: none sent');
});

test('a batch file\'s relations are recorded; one naming a key no file before it filed is refused', T, async (t) => {
  const f = new Fixture('wi_rel');
  t.after(() => f.cleanup());
  f.as('full-gate', 1);
  const file = (key: string, relations: stepcall.Op['relations']) => ({ verb: 'file', key, lane: 'develop', goal: 'fix ' + key, content: 'c', relations });
  let a = await f.call('hub.batch', { ops: [file('A', [{ kind: 'fixes', from: 'wi_culprit' }]), file('B', [{ kind: 'follows_up', from: 'key:A' }])] });
  assert.equal(a.code, 200, a.body);
  const pending = (await f.ledger()).find((l) => l.kind === 'result')?.pending ?? [];
  assert.deepEqual(pending.map((o) => o.relations), [[{ kind: 'fixes', from: 'wi_culprit' }], [{ kind: 'follows_up', from: 'key:A' }]]);
  a = await f.call('hub.batch', { ops: [file('C', [{ kind: 'follows_up', from: 'key:Z' }])] });
  assert.equal(a.code, 400, a.body);
  assert.match(a.body, /key:Z names no file of this step round/);
  a = await f.call('hub.batch', { ops: [file('D', [{ kind: 'duplicates', from: 'wi_x' }])] });
  assert.equal(a.code, 400, a.body);
});

test('an empty batch is an ok result recording nothing; after the hand-off it is refused', T, async (t) => {
  const f = new Fixture('wi_c4r4');
  t.after(() => f.cleanup());
  f.as('build', 1);
  let a = await f.call('hub.batch', { ops: [] });
  assert.equal(a.code, 200, a.body);
  assert.ok(a.body.includes('"pending":[]') && a.body.includes('no-op'), a.body);
  const lines = await f.ledger();
  assert.deepEqual(lines.map((l) => `${l.kind}:${l.verb}:${l.outcome ?? ''}:${l.pending?.length ?? 0}`), ['call:hub.batch::0', 'result:hub.batch:ok:0']);
  assert.equal(f.hub.calls.length, 0);
  a = await f.call('handoff', { status: 'done', body: 'complete' });
  assert.equal(a.code, 200, a.body);
  assert.equal((await f.call('hub.batch', { ops: [] })).code, 403);
});

test("an attrs write on the owner's word carries that message to AIHub", T, async (t) => {
  const f = new Fixture('wi_c4r5');
  t.after(() => f.cleanup());
  await f.ownerSays('collect', '2026-11-11T08:00:00Z', '上一轮的话');
  await f.ownerSays('close', '2099-11-11T09:10:00Z', '给 close 的话');
  f.ownerSays('collect', '2099-11-11T09:30:00Z', '清掉 wi_s。\n  原样照抄。', 'u_alice');
  await f.ownerSays('collect', '2099-11-11T09:40:00Z', 'wi_t 也清掉');
  f.as('collect', 3);
  f.attrs = ['integration'];
  const write = (key: string, perOwner: string): Record<string, unknown> => ({
    target: 'wi_s', name: key, value: { state: 'merged' }, if: { 'integration.state': 'landed' }, per_owner: perOwner,
    owner_message: { words: 'forged', by: 'forged', at: 'forged' },
  });
  const cases: Array<[string, string, number, string]> = [
    ['integration', '2026-11-11T08:00:00Z', 400, 'names no owner message'],
    ['integration', '2099-11-11T09:10:00Z', 400, 'names no owner message'],
    ['integration', '2099-11-11T09:20:00Z', 400, 'names no owner message'],
    ['integration_batch', '', 403, `may not write attrs key \\"integration_batch\\" (the step's hub.attrs: [integration])`],
    ['Bad', '', 400, 'not of the shape'],
  ];
  for (const [key, perOwner, code, want] of cases) {
    const a = await f.call('hub.attrs', write(key, perOwner));
    assert.equal(a.code, code, `${key} ${perOwner}: ${a.body}`);
    assert.ok(a.body.includes(want), `${key} ${perOwner}: ${a.body}`);
  }
  assert.equal(f.pending().length, 0);
  let a = await f.call('hub.attrs', write('integration', '2099-11-11T09:30:00Z'));
  assert.equal(a.code, 200, a.body);
  const plain = write('integration', '');
  delete plain.per_owner;
  a = await f.call('hub.batch', { ops: [
    { verb: 'attrs', target: 'wi_t', name: 'integration', value: { state: 'merged' }, per_owner: '2099-11-11T09:40:00Z' },
    { verb: 'attrs', ...plain, target: 'wi_u' },
  ] });
  assert.equal(a.code, 200, a.body);
  const ops = f.pending();
  assert.equal(ops.length, 3);
  assert.deepEqual(ops[0]!.owner_message, { words: '清掉 wi_s。\n  原样照抄。', by: 'u_alice', at: '2099-11-11T09:30:00Z' });
  assert.equal(ops[0]!.per_owner, '2099-11-11T09:30:00Z');
  assert.deepEqual(ops[1]!.owner_message, { words: 'wi_t 也清掉', by: 'owner', at: '2099-11-11T09:40:00Z' });
  assert.equal(ops[2]!.owner_message ?? null, null, 'a write naming no message carries none, whatever the caller sent');
  // the executor sends the message with the write to AIHub's attrs route
  const hub = f.hub;
  const got: Array<Record<string, unknown>> = [];
  const paths: string[] = [];
  hub.handler = (c) => {
    got.push(JSON.parse(c.body));
    paths.push(c.method + ' ' + c.path);
    return '{"id":"x"}';
  };
  hub.client.setMachineIdentity('m_test', generateKeyPairSync('ed25519').privateKey);
  const result = await f.call('handoff', {status:'done', body:'write'});
  assert.equal(result.code, 200, result.body);
  assert.equal(got.length, 3);
  assert.equal(paths[0], 'PATCH /api/v1/work-items/wi_s/attrs');
  assert.equal(got[0]!.key, 'integration');
  assert.deepEqual(got[0]!.value, { state: 'merged' });
  assert.deepEqual(got[0]!.if, { 'integration.state': 'landed' });
  assert.deepEqual(got[0]!.owner_message, { words: '清掉 wi_s。\n  原样照抄。', by: 'u_alice', at: '2099-11-11T09:30:00Z' });
  assert.equal(got[2]!.owner_message, undefined);
});


test('per-owner carries only a formal owner message for the current project, dispatch and round', async (t) => {
  const f = new Fixture('wi_owner');
  t.after(() => f.cleanup());
  await f.call('hub.get', { wi: 'wi_other' });
  const base = { from: 'owner', text: 'go', by: 'alice', at: '2099-11-11T09:30:00Z',
    ref: { wi: f.wi, step: 'build' }, source: 'user', project: 'proj', workItem: f.wi, step: 'build',
    dispatch: { step: 'build', round: 1, session: 's' } };
  f.messages.set('ok', base);
  f.attrs = ['integration'];
  const write = (id: string) => ({ target: 'wi_s', name: 'integration', value: { state: 'merged' }, per_owner: id });
  assert.equal((await f.call('hub.attrs', write('ok'))).code, 200);
  const bad: Record<string, typeof base> = {
    human: { ...base, from: 'user:owner@localhost' },
    agent: { ...base, source: 'agent' },
    project: { ...base, project: 'other' },
    round: { ...base, dispatch: { step: 'build', round: 2, session: 's' } },
    session: { ...base, dispatch: { step: 'build', round: 1, session: 'other' } },
    step: { ...base, step: 'other' },
  };
  for (const [id, message] of Object.entries(bad)) {
    f.messages.set(id, message);
    assert.equal((await f.call('hub.attrs', write(id))).code, 400, id);
  }
});
