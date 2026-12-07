// lanebind (polyforge#286 dev.31 REG-HOST; workflow-design §5.3 rule 1): the station pins a work item's lane when it
// binds one — a create through the /aihub proxy, a re-bind (PATCH naming bundle_name, its project read from the
// Hub), a step's keyed filing — with the pin the Cell resolves (CellPorts.lanePin); a body naming its own pin, no
// lane, or a lane the host cannot resolve is forwarded as sent. The station's lane reads (laneOf) see the project's
// installed public workflows as the lane set's third source.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { api } from '@polyforge/pf-core/contract';
import { encodeWorkflowArchive, workflowArchiveHash } from '@polyforge/pf-core/aihub';
import { LaneCache, installedLanes, type InstalledLane } from '@polyforge/pf-core/workflow';
import * as stepcall from '@polyforge/pf-engine/stepcall';
import { laneBind } from '../../src/cells/index.ts';
import { laneOf } from '../../src/jobs/index.ts';
import { stepHubSink } from '../../src/step/index.ts';
import { FakeHub as StepFakeHub } from '../step/fixtures.ts';
import { FakeHub, Plan, tempDir, testCell } from './harness.ts';

const T = { timeout: 30_000 };
const pub: api.LanePin = { source: 'public', name: 'pub-lane', version: 3, hash: 'sha256:' + 'ab'.repeat(32) };

function cellWithPins(t: Parameters<typeof tempDir>[0]) {
  const hub = new FakeHub('k');
  const tc = testCell({ dataDir: tempDir(t), hub });
  tc.rt.pins = new Map([['proj pub-lane', pub], ['proj develop', { source: 'builtin', name: 'develop' }]]);
  return { core: tc.core, hub };
}

const text = (b: Uint8Array) => Buffer.from(b).toString('utf8');

test('a create on a lane the Cell resolves is forwarded with its lane_pin; anything else as sent', T, async (t) => {
  const { core } = cellWithPins(t);
  const bind = async (method: string, path: string, body: string) => text(await laneBind(core, method, path, Buffer.from(body)));
  const got = JSON.parse(await bind('POST', '/api/v1/work-items', '{"project":"proj","goal":"g","bundle_name":"pub-lane"}')) as Record<string, unknown>;
  assert.deepEqual(got['lane_pin'], pub);
  assert.equal(got['goal'], 'g');
  assert.deepEqual((JSON.parse(await bind('POST', '/api/v1/work-items', '{"project":"proj","bundle_name":"develop"}')) as Record<string, unknown>)['lane_pin'], { source: 'builtin', name: 'develop' });
  for (const [method, path, body] of [
    ['POST', '/api/v1/work-items', '{"project":"proj","goal":"g","bundle_name":"ghost"}'], // not resolvable here: no pin, forwarded
    ['POST', '/api/v1/work-items', '{"project":"proj","goal":"g"}'], // a registration ticket
    ['POST', '/api/v1/work-items', '{"project":"proj","bundle_name":null}'],
    ['POST', '/api/v1/work-items', '{"project":"proj","bundle_name":"pub-lane","lane_pin":null}'], // the caller's own pin
    ['POST', '/api/v1/work-items?x=1', '{"project":"proj","bundle_name":"pub-lane"}'],
    ['POST', '/api/v1/work-items/wi_a/cancel', '{"project":"proj","bundle_name":"pub-lane"}'],
    ['GET', '/api/v1/work-items', ''],
    ['POST', '/api/v1/work-items', '[1,2]'],
    ['POST', '/api/v1/work-items', '{"project":"proj","bundle_name":"pub-lane"'],
  ] as const) {
    assert.equal(await bind(method, path, body), body, `${method} ${path} ${body}`);
  }
});

test('a re-bind (PATCH naming bundle_name) pins over the project the Hub answers; an unbind or an unreadable work item is forwarded as sent', T, async (t) => {
  const { core, hub } = cellWithPins(t);
  hub.forwardAnswer = async (method, pathQuery) => {
    if (method === 'GET' && pathQuery === '/api/v1/work-items/wi_x') return { status: 200, contentType: 'application/json', body: Buffer.from('{"id":"wi_x","project":"proj"}') };
    return { status: 404, contentType: 'text/plain', body: Buffer.from('404 page not found') };
  };
  const out = JSON.parse(text(await laneBind(core, 'PATCH', '/api/v1/work-items/wi_x', Buffer.from('{"bundle_name":"pub-lane"}')))) as Record<string, unknown>;
  assert.deepEqual(out['lane_pin'], pub);
  for (const [path, body] of [
    ['/api/v1/work-items/wi_x', '{"bundle_name":""}'],
    ['/api/v1/work-items/wi_x', '{"goal":"g"}'],
    ['/api/v1/work-items/wi_gone', '{"bundle_name":"pub-lane"}'],
    ['/api/v1/work-items/wi_x/attrs', '{"bundle_name":"pub-lane"}'],
  ] as const) {
    assert.equal(text(await laneBind(core, 'PATCH', path, Buffer.from(body))), body, `${path} ${body}`);
  }
});

test("a step's keyed filing carries the pin the Cell resolves for its lane (none: no lane_pin)", T, async () => {
  const hub = new StepFakeHub();
  const created: Record<string, unknown>[] = [];
  hub.handler = (c) => {
    if (c.method === 'GET') return '{"items":[]}';
    created.push(JSON.parse(c.body) as Record<string, unknown>);
    return '{"id":"wi_fix","slug":"p#101"}';
  };
  const pins = async (project: string, lane: string) => (project === 'p' && lane === 'pub-lane' ? pub : null);
  const sink = stepHubSink(hub.client, pins);
  await sink.file(null, { verb: stepcall.HubFile, lane: 'pub-lane', key: 'k1', project: 'p', goal: 'fix it', content: 'c' }, 'collect');
  await sink.file(null, { verb: stepcall.HubFile, lane: 'other', key: 'k2', project: 'p', goal: 'fix it', content: 'c' }, 'collect');
  assert.deepEqual(created[0]!['lane_pin'], pub);
  assert.equal(Object.hasOwn(created[1]!, 'lane_pin'), false);
});

test("the station's lane read sees the project's installed public workflows (the lane set's third source)", T, async (t) => {
  const builtin = fileURLToPath(new URL('../../../../workflows', import.meta.url));
  const src = join(builtin, 'micro');
  const files = [];
  for (const e of fs.readdirSync(src, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const rel = join(e.parentPath, e.name).slice(src.length + 1);
    let bytes: Uint8Array = fs.readFileSync(join(src, rel));
    if (rel === 'workflow.yaml') bytes = Buffer.from(Buffer.from(bytes).toString('utf8').replace(/^name: micro$/m, 'name: pub-lane'));
    files.push({ path: rel, bytes });
  }
  const archive = encodeWorkflowArchive(files);
  const hash = workflowArchiveHash(archive);
  const cache = new LaneCache(join(tempDir(t), 'lanes'));
  await cache.ensure(hash, 'pub-lane', async () => archive);
  const installed: InstalledLane[] = installedLanes([{ name: 'pub-lane', version: 1, content_hash: hash, status: 'active' }], cache.root);
  const cell = { workflowsDir: builtin, plan: () => Plan.build([]), installedLanes: (p: string) => (p === 'proj' ? installed : []) };
  assert.equal(laneOf(cell, 'proj', 'pub-lane')?.name, 'pub-lane');
  assert.equal(laneOf(cell, 'other', 'pub-lane'), null, 'another project installs none');
  assert.equal(laneOf({ workflowsDir: builtin, plan: () => null }, 'proj', 'pub-lane'), null, 'no installs: two sources');
});

test('a create on an installed public lane declaring exclusive: true gains "exclusive": true with its pin (review R3); a re-bind does not', T, async (t) => {
  const bound = testCell({ dataDir: tempDir(t), hub: new FakeHub('k') });
  bound.rt.pins = new Map([['proj pub-lane', pub]]);
  bound.rt.exclusive = new Set(['proj pub-lane']);
  const got = JSON.parse(text(await laneBind(bound.core, 'POST', '/api/v1/work-items', Buffer.from('{"project":"proj","goal":"g","bundle_name":"pub-lane"}')))) as Record<string, unknown>;
  assert.equal(got['exclusive'], true);
  assert.deepEqual(got['lane_pin'], pub);
  const already = '{"project":"proj","goal":"g","bundle_name":"pub-lane","exclusive":true,"lane_pin":null}';
  assert.equal(text(await laneBind(bound.core, 'POST', '/api/v1/work-items', Buffer.from(already))), already, 'its own pin and exclusive stand');
  bound.hub.forwardAnswer = async () => ({ status: 200, contentType: 'application/json', body: Buffer.from('{"id":"wi_x","project":"proj"}') });
  const patched = JSON.parse(text(await laneBind(bound.core, 'PATCH', '/api/v1/work-items/wi_x', Buffer.from('{"bundle_name":"pub-lane"}')))) as Record<string, unknown>;
  assert.equal(Object.hasOwn(patched, 'exclusive'), false, 'exclusive rides a create only');
  assert.deepEqual(patched['lane_pin'], pub);
});

test("the station's lane read by pin: a work item pinned to v1 reads v1 while the project installs v2; uncached, unknown and fetched (review S2)", T, async (t) => {
  const builtin = fileURLToPath(new URL('../../../../workflows', import.meta.url));
  const files = (extra: string) => {
    const src = join(builtin, 'micro');
    const out = [];
    for (const e of fs.readdirSync(src, { withFileTypes: true, recursive: true })) {
      if (!e.isFile()) continue;
      const rel = join(e.parentPath, e.name).slice(src.length + 1);
      let bytes: Uint8Array = fs.readFileSync(join(src, rel));
      if (rel === 'workflow.yaml') bytes = Buffer.from(Buffer.from(bytes).toString('utf8').replace(/^name: micro$/m, 'name: pub') + extra);
      out.push({ path: rel, bytes });
    }
    return out;
  };
  const v1 = encodeWorkflowArchive(files('acceptance: none\n'));
  const v2 = encodeWorkflowArchive(files(''));
  const cache = new LaneCache(join(tempDir(t), 'lanes'));
  await cache.ensure(workflowArchiveHash(v2), 'pub', async () => v2);
  const asked: string[] = [];
  let cached1 = false;
  const cell = {
    workflowsDir: builtin,
    plan: () => Plan.build([]),
    installedLanes: (p: string) => (p === 'proj' ? installedLanes([{ name: 'pub', version: 2, content_hash: workflowArchiveHash(v2), status: 'active' }], cache.root) : []),
    publicLaneDir: (name: string, hash: string) => {
      asked.push(hash);
      return cached1 || hash === workflowArchiveHash(v2) ? cache.dir(hash, name) : null;
    },
  };
  const pin1 = { source: 'public', name: 'pub', version: 1, hash: workflowArchiveHash(v1) };
  assert.equal(laneOf(cell, 'proj', 'pub')?.requiresAcceptance(), true, 'by name: the installed v2');
  assert.equal(laneOf(cell, 'proj', 'pub', pin1), null, 'v1 not cached yet: unknown (its fetch started)');
  assert.deepEqual(asked, [pin1.hash]);
  await cache.ensure(workflowArchiveHash(v1), 'pub', async () => v1);
  cached1 = true;
  assert.equal(laneOf(cell, 'proj', 'pub', pin1)?.requiresAcceptance(), false, 'by pin: v1, no acceptance');
});
