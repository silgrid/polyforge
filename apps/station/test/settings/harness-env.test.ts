// carries: packages/settings/src/harness-env.ts, apps/station/src/station.ts, apps/station/src/faces/settings.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readConfig } from '@polyforge/settings/host';
import { createStation } from '../../src/station.ts';
import { idleAdapter } from './settings-requests.ts';

const secretValue = 'synthetic-secret-value-326';
const blind = (value: unknown) => assert.doesNotMatch(JSON.stringify(value), /synthetic-(?:gateway-token|own-value|secret-value)-326/);

test('the station route needs the host login, takes no query, and only a reveal answers a value', { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-harness-env-'));
  const home = process.env.HOME;
  process.env.HOME = join(root, 'home');
  t.after(async () => {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  });
  const fx = { state: join(root, 'state'), workspace: join(root, 'workspace') };
  await Promise.all([mkdir(fx.state), mkdir(fx.workspace)]);
  const password = 'synthetic workstation password';
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: fx.state, PF_STATION_WORKSPACE: fx.workspace });
  const station = createStation({ config, adapters: { pi: idleAdapter, claude: idleAdapter } });
  station.server.listen(0, '127.0.0.1');
  t.after(() => station.close());
  await once(station.server, 'listening');
  const bound = station.server.address();
  assert.ok(bound && typeof bound === 'object');
  config.origin.port = String(bound.port);
  const url = new URL('/api/settings/harness-env', config.origin);
  const post = (body: object, session?: string, target = url) => fetch(target, { method: 'POST',
    headers: { 'content-type': 'application/json', ...(session ? { cookie: session } : {}) }, body: JSON.stringify(body) });
  const login = await post({ password }, undefined, new URL('/api/web-auth', config.origin));
  assert.equal(login.status, 200);
  const session = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(session);

  assert.equal((await fetch(url)).status, 401);
  const set = { action: 'set', harness: 'pi', name: 'OWN_KEY', value: secretValue, version: 'missing' };
  assert.equal((await post(set)).status, 401);
  const saved = await post(set, session);
  assert.equal(saved.status, 200);
  const body = await saved.json() as { pi: { rows: unknown[] } };
  blind(body);
  assert.deepEqual(body.pi.rows, [{ name: 'OWN_KEY' }]);
  const read = await fetch(url, { headers: { cookie: session } });
  assert.equal(read.status, 200);
  blind(await read.json());
  assert.equal((await fetch(new URL('?harness=pi', url), { headers: { cookie: session } })).status, 400);
  assert.equal((await fetch(url, { method: 'DELETE', headers: { cookie: session } })).status, 405);
  const reveal = await post({ action: 'reveal', harness: 'pi', name: 'OWN_KEY' }, session);
  assert.equal(reveal.status, 200);
  assert.deepEqual(await reveal.json(), { value: secretValue });
  const refused = await post({ ...set, name: 'PATH' }, session);
  assert.equal(refused.status, 400);
  blind(await refused.json());
  assert.equal((await post({ ...set, value: 'x'.repeat(20 * 1024) }, session)).status, 413);
});
