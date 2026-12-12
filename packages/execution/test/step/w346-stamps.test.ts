// The station's stamps of the work-item states: the source of a create through the /aihub proxy (ai, or butler when
// it says so; signed), of a step's filing (ai, save a step whose hub.attrs lists claim_for on the butler's work item,
// which keeps butler), and the reserved attrs keys a step never writes — claim_for only where the step's hub.attrs lists it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import * as capsule from '../../src/capsule/index.ts';
import * as stepcall from '@polyforge/pf-engine/stepcall';
import { stampCreateSource } from '../../../pf-station/src/cells/proxy.ts';
import { stepFileSource, stepHubSink } from '../../src/step/index.ts';
import { FakeHub, Fixture, T } from './fixtures.ts';

test('a proxied create is stamped ai unless it says butler; nothing else is touched', T, () => {
  for (const [said, want] of [['human', 'ai'], ['ai', 'ai'], ['schedule:integrate', 'ai'], ['Butler', 'ai'], ['butler', 'butler']]) {
    const out = stampCreateSource('POST', '/api/v1/work-items', Buffer.from(`{"project":"p","goal":"g","source":"${said}"}`));
    assert.deepEqual(JSON.parse(Buffer.from(out!).toString('utf8')), { goal: 'g', project: 'p', source: want }, said);
  }
  const bare = stampCreateSource('POST', '/api/v1/work-items', Buffer.from('{"project":"p","goal":"g"}'));
  assert.equal(JSON.parse(Buffer.from(bare!).toString('utf8')).source, 'ai');
  assert.equal(stampCreateSource('PATCH', '/api/v1/work-items', Buffer.from('{}')), null);
  assert.equal(stampCreateSource('POST', '/api/v1/work-items/wi_1/comments', Buffer.from('{}')), null);
  assert.equal(stampCreateSource('POST', '/api/v1/work-items', Buffer.from('[1]')), null);
});

test("a step's filing: ai, a step declaring claim_for on the butler's work item keeps butler", T, async () => {
  const hub = new FakeHub();
  let source = 'butler';
  hub.handler = (c) => (c.method === 'GET' ? JSON.stringify({ id: 'wi_batch', source }) : '{}');
  assert.equal(await stepFileSource(hub.client, 'wi_batch', true), 'butler');
  assert.equal(await stepFileSource(hub.client, 'wi_batch', false), 'ai', 'a step that does not declare it never keeps it');
  source = 'schedule:integrate';
  assert.equal(await stepFileSource(hub.client, 'wi_batch', true), 'ai', 'an older schedule row is no butler');
  source = 'human';
  assert.equal(await stepFileSource(hub.client, 'wi_batch', true), 'ai');
  hub.handler = () => ({ status: 503, body: '{"code":"CORE-503","detail":"down"}' });
  assert.equal(await stepFileSource(hub.client, 'wi_batch', true), 'ai', 'an unreadable work item is ai');

  // the sink files signed, carrying the stamp
  const posted: string[] = [];
  hub.handler = (c) => {
    if (c.method === 'GET') return '{"items":[]}';
    posted.push(c.body);
    return '{"id":"wi_fix","slug":"p#9"}';
  };
  hub.client.setMachineIdentity('m1', generateKeyPairSync('ed25519').privateKey);
  const asked: string[] = [];
  const sink = stepHubSink(hub.client, async (step) => (asked.push(step), 'butler'));
  assert.equal(await sink.file(null, { verb: stepcall.HubFile, lane: 'develop', key: 'k1', project: 'p', goal: 'fix', content: 'c' }, 'gate'), 'p#9');
  assert.equal(JSON.parse(posted[0]!).source, 'butler');
  assert.deepEqual(asked, ['gate'], 'the stamp is asked for the filing step');
});

test('the reserved attrs keys: never from a step; claim_for only from a step whose hub.attrs lists it', T, async (t) => {
  const f = new Fixture('wi_w346');
  t.after(() => f.cleanup());
  f.writeExec({ collect: { status: capsule.StepInProgress, round: 1 } });
  f.as('collect', 1);
  f.cell.stepHubAllow = async () => stepcall.HubVerbs;
  f.cell.stepHubAttrs = async () => ['current_step', 'parked_seal', 'claim_for', 'integration'];
  const write = (name: string, value: unknown) => f.call('hub.attrs', { target: 'wi_fix', name, value });
  for (const key of ['current_step', 'parked_seal']) {
    const a = await write(key, { x: 1 });
    assert.equal(a.code, 403, `${key}: ${a.body}`);
    assert.ok(a.body.includes('reserved attrs key'), a.body);
  }
  const a = await write('claim_for', { user: 'usr_1', reason: 'fixes:p#3' });
  assert.equal(a.code, 200, a.body);
  f.cell.stepHubAttrs = async () => ['integration'];
  const b = await write('claim_for', { user: 'usr_1', reason: 'fixes:p#3' });
  assert.equal(b.code, 403, 'the lane must list it too: ' + b.body);
});
