// lanebind: a bind of a work item to a lane writes no pin — the first claim pins the lane on the host that runs it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { laneBind } from '../../src/cells/index.ts';
import { FakeHub, tempDir, testHubContext } from './harness.ts';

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
