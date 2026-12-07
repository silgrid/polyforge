// The station's stamps of the work-item states (polyforge#346): the source of a create through the /aihub proxy
// (ai, signed), of a step's filing (ai, save an integrate step on a schedule's work item, which keeps the schedule),
// and the reserved attrs keys a step never writes — claim_for only from an integrate lane's step.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { capsule } from '@polyforge/pf-core';
import * as stepcall from '@polyforge/pf-engine/stepcall';
import { stampCreateSource } from '../../src/cells/proxy.ts';
import { stepFileSource, stepHubSink } from '../../src/step/index.ts';
import { FakeHub, Fixture, T } from './fixtures.ts';

test('a proxied create is stamped ai whatever it says; nothing else is touched', T, () => {
  const out = stampCreateSource('POST', '/api/v1/work-items', Buffer.from('{"project":"p","goal":"g","source":"human"}'));
  assert.deepEqual(JSON.parse(Buffer.from(out!).toString('utf8')), { goal: 'g', project: 'p', source: 'ai' });
  assert.equal(stampCreateSource('PATCH', '/api/v1/work-items', Buffer.from('{}')), null);
  assert.equal(stampCreateSource('POST', '/api/v1/work-items/wi_1/comments', Buffer.from('{}')), null);
  assert.equal(stampCreateSource('POST', '/api/v1/work-items', Buffer.from('[1]')), null);
});

test("a step's filing: ai, an integrate step on a schedule's work item keeps its schedule", T, async () => {
  const hub = new FakeHub();
  let source = 'schedule:integrate';
  hub.handler = (c) => (c.method === 'GET' ? JSON.stringify({ id: 'wi_batch', source }) : '{}');
  assert.equal(await stepFileSource(hub.client, 'wi_batch', 'integrate'), 'schedule:integrate');
  assert.equal(await stepFileSource(hub.client, 'wi_batch', 'develop'), 'ai', 'another lane never keeps it');
  source = 'schedule:tail-sweep';
  assert.equal(await stepFileSource(hub.client, 'wi_batch', 'integrate'), 'schedule:tail-sweep');
  source = 'human';
  assert.equal(await stepFileSource(hub.client, 'wi_batch', 'integrate'), 'ai');
  hub.handler = () => ({ status: 503, body: '{"code":"CORE-503","detail":"down"}' });
  assert.equal(await stepFileSource(hub.client, 'wi_batch', 'integrate'), 'ai', 'an unreadable work item is ai');

  // the sink files signed, carrying the stamp
  const posted: string[] = [];
  hub.handler = (c) => {
    if (c.method === 'GET') return '{"items":[]}';
    posted.push(c.body);
    return '{"id":"wi_fix","slug":"p#9"}';
  };
  hub.client.setMachineIdentity('m1', generateKeyPairSync('ed25519').privateKey);
  const sink = stepHubSink(hub.client, null, async () => 'schedule:integrate');
  assert.equal(await sink.file(null, { verb: stepcall.HubFile, lane: 'develop', key: 'k1', project: 'p', goal: 'fix', content: 'c' }), 'p#9');
  assert.equal(JSON.parse(posted[0]!).source, 'schedule:integrate');
});

test('the reserved attrs keys: never from a step; claim_for only from an integrate lane step whose hub.attrs lists it', T, async (t) => {
  const f = new Fixture('wi_w346');
  t.after(() => f.cleanup());
  f.writeExec({ collect: { status: capsule.StepInProgress, round: 1 } });
  f.as('collect', 1);
  f.cell.stepHubAllow = async () => stepcall.HubVerbs;
  f.cell.stepHubAttrs = async () => ['current_step', 'parked_seal', 'claim_for', 'integration'];
  const write = (name: string, value: unknown) => f.call('hub.attrs', { target: 'wi_fix', name, value });
  for (const key of ['current_step', 'parked_seal', 'claim_for']) {
    const a = await write(key, { x: 1 });
    assert.equal(a.code, 403, `${key}: ${a.body}`);
    assert.ok(a.body.includes('reserved attrs key'), a.body);
  }
  writeFileSync(join(f.capDir, capsule.CapsuleJSON), JSON.stringify({ work_item_id: 'wi_w346', bundle_name: 'integrate' }));
  assert.equal((await write('current_step', { x: 1 })).code, 403, 'current_step stays the daemon\'s on any lane');
  const a = await write('claim_for', { user: 'usr_1', reason: 'fixes:p#3' });
  assert.equal(a.code, 200, a.body);
  f.cell.stepHubAttrs = async () => ['integration'];
  const b = await write('claim_for', { user: 'usr_1', reason: 'fixes:p#3' });
  assert.equal(b.code, 403, 'the lane must list it too: ' + b.body);
});
