// carries: packages/host/src/host-resources.ts packages/host/src/host-resource-history.ts apps/station/src/station.ts packages/contract/src/resources.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { hostResourcesVersion } from '@polyforge/contract';
import type { HostResources } from '@polyforge/contract';
import { readConfig } from '../../../../packages/settings/index.ts';
import { createStation } from '../../src/station.ts';
import { offlinePf } from '@polyforge/contract/host';
async function scratch(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'host-resources-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('only the host login reads it, with GET and no query, from its own origin', { timeout: 30_000 }, async t => {
  const root = await scratch(t);
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const password = 'host-resources-fixture';
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: join(root, 'state'), PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'absent-pf') });
  config.pfCalls = offlinePf();
  const unused = async () => { throw new Error('no harness in this test'); };
  const station = createStation(config, { pi: { available: async () => false, catalog: async () => null, start: unused },
    claude: { available: async () => false, catalog: async () => null, start: unused } } as never, undefined, undefined,
    { proc: join(root, 'proc'), cgroup: join(root, 'cgroup') });
  await new Promise<void>(resolve => station.server.listen(0, '127.0.0.1', resolve));
  const address = station.server.address();
  assert.ok(address && typeof address === 'object');
  config.origin.port = String(address.port);
  const origin = config.origin.origin;
  t.after(() => station.close());
  const get = (path: string, cookie = '', headers: Record<string, string> = {}) =>
    fetch(origin + path, { headers: { ...(cookie && { cookie }), ...headers } });
  // A step agent holds no host login: 401, like any request without one.
  assert.equal((await get('/api/workstation/resources')).status, 401);
  const login = await fetch(`${origin}/api/web-auth`, { method: 'POST', headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ password }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0];
  assert.equal((await fetch(`${origin}/api/workstation/resources`, { method: 'POST', headers: { cookie, origin } })).status, 405);
  for (const query of ['?x=1', '?stream=1', '?', '?window=2h', '?window=', '?window=5m&x=1', '?window=5m&window=1h']) {
    assert.equal((await get(`/api/workstation/resources${query}`, cookie)).status, query === '?' ? 200 : 400, query);
  }
  // A window adds the sampler's history (from the service's start); without one the answer has none.
  assert.equal('history' in (await (await get('/api/workstation/resources', cookie)).json() as HostResources), false);
  for (const window of ['5m', '10m', '15m', '1h', '6h', '24h']) {
    const answer = await get(`/api/workstation/resources?window=${window}`, cookie);
    assert.equal(answer.status, 200, window);
    const { history, now } = await answer.json() as HostResources;
    assert.ok(history && history.span === window && Array.isArray(history.points), window);
    assert.ok(history.since <= now && history.since > now - 60_000, window);
  }
  assert.equal((await get('/api/workstation/resources', cookie, { origin: 'http://elsewhere.test' })).status, 403);
  assert.equal((await get('/api/workstation/resources', cookie, { 'sec-fetch-site': 'cross-site' })).status, 403);
  const answer = await get('/api/workstation/resources', cookie, { origin, 'sec-fetch-site': 'same-origin' });
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get('cache-control'), 'no-store');
  const body = await answer.json() as HostResources;
  // Whatever this machine has: the shape, not the values.
  assert.equal(body.version, hostResourcesVersion);
  assert.ok(typeof body.now === 'number' && Array.isArray(body.disks) && 'cpu' in body && 'memory' in body);
});
