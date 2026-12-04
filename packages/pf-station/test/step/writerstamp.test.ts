// writerstamp (polyforge#286 dev.29 E1; Go: internal/polyforge/daemon/proxy_test.go TestW107SessionWriterStamp, the
// stamp's own half — the routing, the decoded-path match and the forwarding are the /aihub proxy's, E5): a session
// memory create is stamped writer_kind "session" with the routed Cell's machine and profile over any forged
// writer, every other field relayed byte for byte (a number beyond float64 kept); nothing else is stamped; a body
// that is no complete JSON object is refused DAEMON-400.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PfError } from '@polyforge/pf-core/errors';
import { stampSessionWriter } from '../../src/step/index.ts';

const T = { timeout: 10_000 };
const txt = (b: Uint8Array | null) => (b === null ? null : Buffer.from(b).toString('utf8'));
const stamp = (method: string, path: string, profile: string, body: string) => txt(stampSessionWriter(profile === 'alpha' ? 'm-alpha' : 'm-def', method, path, profile, Buffer.from(body)));

test('TestW107SessionWriterStamp: the stamp overrides a forged writer and relays every other field byte for byte', T, () => {
  const forged =
    '{"project":"proj","type":"experience.debug","content":"c","tags":["x"],' +
    '"n":12345678901234567890,"writer_kind":"step",' +
    '"writer_details":{"work_item":"wi_fake","step":"build","attempt":9,"model":"fake"}}';
  assert.equal(
    stamp('POST', '/api/v1/memories', 'alpha', forged),
    '{"content":"c","n":12345678901234567890,"project":"proj","tags":["x"],"type":"experience.debug","writer_details":{"cell":"alpha","machine":"m-alpha"},"writer_kind":"session"}',
  );
  assert.equal(
    stamp('POST', '/api/v1/memories', 'default', '{"project":"proj","type":"fact.note","content":"c2"}'),
    '{"content":"c2","project":"proj","type":"fact.note","writer_details":{"cell":"default","machine":"m-def"},"writer_kind":"session"}',
  );
  // nothing else is stamped: another path, another method, the redact subpath
  for (const [method, path] of [['POST', '/api/v1/work-items'], ['GET', '/api/v1/memories'], ['POST', '/api/v1/memories/mem_x/redact']]) {
    assert.equal(stamp(method!, path!, 'alpha', '{"writer_kind":"step"}'), null, `${method} ${path}`);
  }
  // Q6: no complete JSON object, no forwarding
  for (const body of ['nope{', '[1,2]', 'null', '']) {
    assert.throws(() => stamp('POST', '/api/v1/memories', 'alpha', body), (e: unknown) => e instanceof PfError && e.code === 'DAEMON-400' && /complete JSON object/.test(e.detail), body);
  }
});
