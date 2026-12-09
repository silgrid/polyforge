// carries: packages/pf-core/src/aihub/client.ts, packages/pf-core/test/aihub-version.test.ts

// AIHub client, the AIHub's reported version: what version() makes of each
// answer GET /api/v1/version can get — the version an AIHub reports, the
// router's plain-text 404 of an AIHub without the route (unreported, not a
// failure), and a failing AIHub (an error, never "unreported").

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AihubClient, AihubError, type HubExchange, type HubTransport } from '../src/aihub/index.ts';

/** A transport that records each exchange and answers status with body. */
function answering(status: number, contentType: string, body: string): { transport: HubTransport; got: HubExchange[] } {
  const got: HubExchange[] = [];
  return {
    got,
    transport: {
      async send(x: HubExchange) {
        got.push(x);
        return { status, headers: { 'content-type': [contentType] }, body: Buffer.from(body) };
      },
    },
  };
}

test('aihub version: a reported version, an AIHub without the route, a failing AIHub', { timeout: 10_000 }, async () => {
  const ok = answering(200, 'application/json', '{"version":"v0.3.0-rc.4"}\n');
  assert.equal(await new AihubClient('http://hub.invalid', 'k', { transport: ok.transport }).version(), 'v0.3.0-rc.4');
  assert.equal(ok.got.length, 1);
  assert.equal(ok.got[0]!.method, 'GET');
  assert.equal(ok.got[0]!.requestURI, '/api/v1/version');

  // Go's ServeMux answers an unregistered path with http.NotFound's text.
  const old = answering(404, 'text/plain; charset=utf-8', '404 page not found\n');
  assert.equal(await new AihubClient('http://hub.invalid', 'k', { transport: old.transport }).version(), null);
  assert.equal(old.got[0]!.requestURI, '/api/v1/version');

  const failing = answering(500, 'text/plain; charset=utf-8', 'internal error\n');
  await assert.rejects(new AihubClient('http://hub.invalid', 'k', { transport: failing.transport }).version(),
    (e: unknown) => e instanceof AihubError && e.code === 'HTTP-500');

  // A 404 in the typed envelope is a route that exists refusing: an error.
  const refused = answering(404, 'application/json', '{"code":"CORE-404","detail":"not found"}\n');
  await assert.rejects(new AihubClient('http://hub.invalid', 'k', { transport: refused.transport }).version(),
    (e: unknown) => e instanceof AihubError && e.code === 'CORE-404');
});
