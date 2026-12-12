// lanebind: a bind of a work item to a lane writes no pin — the first claim pins the lane on the host that runs it.
// A create through the /aihub proxy on a lane this host's lane set declares `exclusive: true` gains "exclusive": true;
// anything else is forwarded as sent. A step's keyed filing carries no pin either. The station's lane reads (laneOf)
// read a pinned work item's lane from the installed lanes by name.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import * as stepcall from '@polyforge/pf-engine/stepcall';
import { laneBind } from '../../src/cells/index.ts';
import { laneOf } from '../../../pf-station/src/jobs/index.ts';
import { stepHubSink } from '../../../pf-station/src/step/index.ts';
import { FakeHub as StepFakeHub } from '../../../pf-station/test/step/fixtures.ts';
import { FakeHub, Plan, tempDir, testHubContext } from './harness.ts';

const T = { timeout: 30_000 };
const text = (b: Uint8Array) => Buffer.from(b).toString('utf8');

test('a create on an exclusive lane gains "exclusive": true and no lane_pin; anything else is forwarded as sent', T, async (t) => {
  const bound = testHubContext({ dataDir: tempDir(t), hub: new FakeHub('k') });
  bound.rt.exclusive = new Set(['proj solo']);
  const bind = async (method: string, path: string, body: string) => text(await laneBind(bound.core, method, path, Buffer.from(body)));
  const got = JSON.parse(await bind('POST', '/api/v1/work-items', '{"project":"proj","goal":"g","bundle_name":"solo"}')) as Record<string, unknown>;
  assert.equal(got['exclusive'], true);
  assert.equal(got['goal'], 'g');
  assert.equal(Object.hasOwn(got, 'lane_pin'), false);
  for (const [method, path, body] of [
    ['POST', '/api/v1/work-items', '{"project":"proj","goal":"g","bundle_name":"develop"}'], // not exclusive
    ['POST', '/api/v1/work-items', '{"project":"proj","goal":"g"}'],
    ['POST', '/api/v1/work-items', '{"project":"proj","bundle_name":"solo","exclusive":true}'],
    ['POST', '/api/v1/work-items?x=1', '{"project":"proj","bundle_name":"solo"}'],
    ['PATCH', '/api/v1/work-items/wi_x', '{"bundle_name":"solo"}'], // a re-bind: nothing added
    ['GET', '/api/v1/work-items', ''],
    ['POST', '/api/v1/work-items', '[1,2]'],
    ['POST', '/api/v1/work-items', '{"project":"proj","bundle_name":"solo"'],
  ] as const) {
    assert.equal(await bind(method, path, body), body, `${method} ${path} ${body}`);
  }
});

test("a step's keyed filing carries no lane_pin", T, async () => {
  const hub = new StepFakeHub();
  const created: Record<string, unknown>[] = [];
  hub.handler = (c) => {
    if (c.method === 'GET') return '{"items":[]}';
    created.push(JSON.parse(c.body) as Record<string, unknown>);
    return '{"id":"wi_fix","slug":"p#101"}';
  };
  await stepHubSink(hub.client).file(null, { verb: stepcall.HubFile, lane: 'micro', key: 'k1', project: 'p', goal: 'fix it', content: 'c' }, 'collect');
  assert.equal(created[0]!['bundle_name'], 'micro');
  assert.equal(Object.hasOwn(created[0]!, 'lane_pin'), false);
});

test("the station's lane read by pin: any pin but a workspace one reads the installed lane of its name", T, () => {
  const installed = fileURLToPath(new URL('../../../../workflows', import.meta.url));
  const hub = { workflowsDir: installed, plan: () => Plan.build([]) };
  const other = 'sha256:' + 'ab'.repeat(32);
  assert.equal(laneOf(hub, 'proj', 'micro', { source: 'installed', name: 'micro', hash: other })?.name, 'micro', 'another hash: the lane as it is here');
  assert.equal(laneOf(hub, 'proj', 'micro', { source: 'builtin', name: 'micro' })?.name, 'micro', "an earlier release's built-in pin");
  assert.equal(laneOf(hub, 'proj', 'micro', { source: 'public', name: 'micro', version: 3, hash: other })?.name, 'micro', "an earlier release's public pin");
  assert.equal(laneOf(hub, 'proj', 'ghost', { source: 'installed', name: 'ghost', hash: other }), null);
  assert.equal(laneOf(hub, 'proj', 'micro', { source: 'elsewhere', name: 'micro' }), null, 'an unknown source');
  assert.equal(laneOf(hub, 'proj', 'micro', { source: 'workspace', name: 'micro', hash: other }), null, 'no workspace mapped');
});
