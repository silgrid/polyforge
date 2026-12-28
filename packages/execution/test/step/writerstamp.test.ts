// The routing, the decoded-path match and the forwarding are the /aihub proxy's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PfError } from '@polyforge/kernel';
import { stampSessionWriter } from '../../src/step/index.ts';

const T = { timeout: 10_000 };
const stamp = (method: string, path: string, profile: string, body: string) =>
  stampSessionWriter(profile === 'alpha' ? 'm-alpha' : 'm-def', method, path, profile, Buffer.from(body));
const stamped = (profile: string, body: string) => JSON.parse(Buffer.from(stamp('POST', '/api/v1/memories', profile, body)!).toString());

test('the stamp overrides a forged writer and relays every other field, nested ones included', T, () => {
  const forged =
    '{"project":"proj","type":"experience.debug","content":"c","tags":["x"],' +
    '"attrs":{"a":[1,{"b":null}]},"writer_kind":"step",' +
    '"writer_details":{"work_item":"wi_fake","step":"build","attempt":9,"model":"fake"}}';
  assert.deepEqual(stamped('alpha', forged), {
    project: 'proj', type: 'experience.debug', content: 'c', tags: ['x'], attrs: { a: [1, { b: null }] },
    writer_kind: 'session', writer_details: { machine: 'm-alpha', cell: 'alpha' },
  });
  assert.deepEqual(stamped('default', '{"project":"proj","type":"fact.note","content":"c2"}'),
    { project: 'proj', type: 'fact.note', content: 'c2', writer_kind: 'session', writer_details: { machine: 'm-def', cell: 'default' } });
  for (const [method, path] of [['POST', '/api/v1/work-items'], ['GET', '/api/v1/memories'], ['POST', '/api/v1/memories/mem_x/redact']]) {
    assert.equal(stamp(method!, path!, 'alpha', '{"writer_kind":"step"}'), null, `${method} ${path}`);
  }
  for (const body of ['nope{', '[1,2]', 'null', '']) {
    assert.throws(() => stamp('POST', '/api/v1/memories', 'alpha', body), (e: unknown) => e instanceof PfError && e.code === 'DAEMON-400' && /complete JSON object/.test(e.detail), body);
  }
});
