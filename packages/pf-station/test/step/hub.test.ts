// hub (polyforge#286 dev.29 E1; Go: internal/polyforge/daemon/w404_keyedfile_test.go, w432_integration_lane_test.go,
// c4_integrate_bridge_test.go): the hub writes' station side — the sink files a ticket once per key on its named
// lane and treats its own repeated attrs write as no failure; an empty batch is a recorded no-op; an attrs write on
// the owner's word carries that owner message verbatim, which the executor sends to AIHub with the write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { capsule } from '@polyforge/pf-core';
import { GoRawJSON } from '@polyforge/pf-core/contract';
import * as pendingwrites from '@polyforge/pf-engine/pendingwrites';
import * as stepcall from '@polyforge/pf-engine/stepcall';
import { stepHubSink, ticketKeyLine } from '../../src/step/index.ts';
import { FakeHub, Fixture, T, c4Body } from './fixtures.ts';

test('TestW404AFiledTicketIsFoundUnderItsKey: a replayed file answers the ticket filed under its key, never a second', T, async () => {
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

test('TestW404ARepeatedAttrsWriteIsNoFailure: a fence refusal whose key holds the value written is no failure', T, async () => {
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

test('TestW432HubListsAndFilesOnTheNamedLanes: the ticket is looked up and filed on its own lane', T, async () => {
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

test('TestW404AFileCarriesItsRelations: a filed ticket\'s relations ride its create; a ticket filed before is answered as it is', T, async () => {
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

test('TestW404AFileRelationsAreRecorded: a batch file\'s relations are recorded; one naming a key no file before it filed is refused', T, async (t) => {
  const f = new Fixture('wi_rel');
  t.after(() => f.cleanup());
  f.as('full-gate', 1);
  f.cell.stepHubAllow = async () => stepcall.HubVerbs;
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

test('TestC4EmptyBatchIsARecordedNoOp: an empty batch is an ok result recording nothing; after the hand-off it is refused', T, async (t) => {
  const f = new Fixture('wi_c4r4');
  t.after(() => f.cleanup());
  f.as('build', 1);
  f.cell.stepHubAllow = async () => stepcall.HubVerbs;
  let a = await f.call('hub.batch', { ops: [] });
  assert.equal(a.code, 200, a.body);
  assert.ok(a.body.includes('"pending":[]') && a.body.includes('no-op'), a.body);
  const lines = await f.ledger();
  assert.deepEqual(lines.map((l) => `${l.kind}:${l.verb}:${l.outcome ?? ''}:${l.pending?.length ?? 0}`), ['call:hub.batch::0', 'result:hub.batch:ok:0']);
  assert.equal(f.hub.calls.length, 0);
  a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 200, a.body);
  assert.equal((await f.call('hub.batch', { ops: [] })).code, 409);
});

test("TestC4AttrsPerOwnerCarriesTheOwnersMessage: an attrs write on the owner's word carries that message to AIHub", T, async (t) => {
  const f = new Fixture('wi_c4r5');
  t.after(() => f.cleanup());
  f.writeExec({
    collect: { status: capsule.StepInProgress, round: 2, attempts: [{ cause: 'gate_fail_rewind', archived_at: '2026-11-11T09:00:00Z' }] },
    close: { status: capsule.StepInProgress, round: 1 },
  });
  await f.ownerSays('collect', '2026-11-11T08:00:00Z', '上一轮的话');
  await f.ownerSays('close', '2026-11-11T09:10:00Z', '给 close 的话');
  await capsule.appendAsk(f.capDir, { at: '2026-11-11T09:20:00Z', step: 'collect', spawn: 1, kind: capsule.AskKindAsk, text: '清还是修？' });
  await capsule.appendAsk(f.capDir, { at: '2026-11-11T09:30:00Z', step: 'collect', spawn: 1, kind: capsule.AskKindMessage, text: '清掉 wi_s。\n  原样照抄。', by: 'u_alice' });
  await f.ownerSays('collect', '2026-11-11T09:40:00Z', 'wi_t 也清掉');
  f.as('collect', 3);
  f.cell.stepHubAllow = async () => stepcall.HubVerbs;
  f.cell.stepHubAttrs = async () => ['integration'];
  const write = (key: string, perOwner: string): Record<string, unknown> => ({
    target: 'wi_s', name: key, value: { state: 'merged' }, if: { 'integration.state': 'landed' }, per_owner: perOwner,
    owner_message: { words: 'forged', by: 'forged', at: 'forged' },
  });
  const cases: Array<[string, string, number, string]> = [
    ['integration', '2026-11-11T08:00:00Z', 400, 'names no owner message'],
    ['integration', '2026-11-11T09:10:00Z', 400, 'names no owner message'],
    ['integration', '2026-11-11T09:20:00Z', 400, 'names no owner message'],
    ['integration_batch', '', 403, `may not write attrs key \\"integration_batch\\" (the step's hub.attrs: [integration])`],
    ['Bad', '', 400, 'not of the shape'],
  ];
  for (const [key, perOwner, code, want] of cases) {
    const a = await f.call('hub.attrs', write(key, perOwner));
    assert.equal(a.code, code, `${key} ${perOwner}: ${a.body}`);
    assert.ok(a.body.includes(want), `${key} ${perOwner}: ${a.body}`);
  }
  assert.equal(stepcall.pendingOps(await f.ledger(), 'collect', 2).length, 0);
  let a = await f.call('hub.attrs', write('integration', '2026-11-11T09:30:00Z'));
  assert.equal(a.code, 200, a.body);
  const plain = write('integration', '');
  delete plain.per_owner;
  a = await f.call('hub.batch', { ops: [
    { verb: 'attrs', target: 'wi_t', name: 'integration', value: { state: 'merged' }, per_owner: '2026-11-11T09:40:00Z' },
    { verb: 'attrs', ...plain, target: 'wi_u' },
  ] });
  assert.equal(a.code, 200, a.body);
  const ops = stepcall.pendingOps(await f.ledger(), 'collect', 2);
  assert.equal(ops.length, 3);
  assert.deepEqual(ops[0]!.owner_message, { words: '清掉 wi_s。\n  原样照抄。', by: 'u_alice', at: '2026-11-11T09:30:00Z' });
  assert.equal(ops[0]!.per_owner, '2026-11-11T09:30:00Z');
  assert.deepEqual(ops[1]!.owner_message, { words: 'wi_t 也清掉', by: 'owner', at: '2026-11-11T09:40:00Z' });
  assert.equal(ops[2]!.owner_message ?? null, null, 'a write naming no message carries none, whatever the caller sent');
  // the executor sends the message with the write to AIHub's attrs route
  const hub = new FakeHub();
  const got: Array<Record<string, unknown>> = [];
  const paths: string[] = [];
  hub.handler = (c) => {
    got.push(JSON.parse(c.body));
    paths.push(c.method + ' ' + c.path);
    return '{"id":"x"}';
  };
  hub.client.setMachineIdentity('m_test', generateKeyPairSync('ed25519').privateKey);
  await pendingwrites.execute(null, f.capDir, 'collect', 2, stepHubSink(hub.client));
  assert.equal(got.length, 3);
  assert.equal(paths[0], 'PATCH /api/v1/work-items/wi_s/attrs');
  assert.equal(got[0]!.key, 'integration');
  assert.deepEqual(got[0]!.value, { state: 'merged' });
  assert.deepEqual(got[0]!.if, { 'integration.state': 'landed' });
  assert.deepEqual(got[0]!.owner_message, { words: '清掉 wi_s。\n  原样照抄。', by: 'u_alice', at: '2026-11-11T09:30:00Z' });
  assert.equal(got[2]!.owner_message, undefined);
});
