// carries: packages/settings/src/config.ts apps/station/src/station.ts apps/station/src/src.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { Agent, get } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { IncomingMessage } from 'node:http';
import { ensureHostCert } from '@polyforge/host';
import type { Adapter } from '@polyforge/session/host';
import { readConfig } from '@polyforge/settings/host';
import { createStation, hostTlsProbe } from '../src/station.ts';
import { jsonApi } from './faces/http-station.ts';

const key = 'fixture-only-host-key';
const version = '0.3.0-tls';
const address = '203.0.113.7';
const adapter: Adapter = { available: async () => true, async start() { throw new Error('No agent in these tests.'); } };

async function consecutivePorts(): Promise<number> {
  for (let port = 30210; port < 30290; port += 2) {
    const first = createServer();
    first.listen(port, '127.0.0.1');
    try {
      await once(first, 'listening');
      const second = createServer();
      second.listen(port + 1, '127.0.0.1');
      try {
        await once(second, 'listening');
        return port;
      } catch {} finally { second.close(); }
    } catch {} finally { first.close(); }
  }
  throw new Error('no consecutive free loopback ports available');
}

async function native(t: TestContext, withPair: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'pf-station-tls-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const release = join(root, 'install/releases', version);
  for (const path of ['web', 'bin']) await mkdir(join(release, path), { recursive: true });
  await writeFile(join(release, '.release.json'), JSON.stringify({ version, minClient: version }));
  const state = join(root, 'state/host');
  await mkdir(state, { recursive: true });
  await writeFile(join(state, 'host-key'), `${key}\n`, { mode: 0o600 });
  if (withPair) await ensureHostCert(join(root, 'state'), { address: `${address}:30143` });
  return { root, release, state: join(root, 'state') };
}

async function serveBoth(t: TestContext) {
  const { release, state } = await native(t, true);
  const port = await consecutivePorts();
  const config = readConfig({ PF_STATION_STATE: state, PF_STATION_ORIGIN: `https://${address}:${port}`,
    PF_STATION_PORT: String(port) }, release, hostTlsProbe);
  assert.equal(config.host, '0.0.0.0');
  assert.deepEqual(config.native?.tls, { cert: join(state, 'host/tls/server.crt'), key: join(state, 'host/tls/server.key') });
  const served = createStation({ config, adapters: { pi: adapter, claude: adapter } });
  served.server.listen(port, '0.0.0.0');
  await once(served.server, 'listening');
  served.previewServer!.listen(port + 1, '0.0.0.0');
  await once(served.previewServer!, 'listening');
  t.after(() => served.close());
  return port;
}

test('a release with a pair serves https on both listeners, all interfaces, with Secure cookies', { timeout: 60_000 }, async t => {
  const port = await serveBoth(t);
  const login = await jsonApi(port, undefined, true)('POST', '/api/web-auth', {}, { password: key });
  assert.equal(login.status, 200);
  assert.equal(login.cookies.length, 1);
  assert.match(login.cookies[0], /^pi_web_session=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=43200; Secure$/);
  const page = await jsonApi(port, `${address}:${port}`, true)('GET', '/api/version');
  assert.equal(page.status, 200);
  assert.deepEqual(page.body, { version, minClient: version });
  const frame = await jsonApi(port + 1, undefined, true)('GET', '/frame/');
  assert.equal(frame.status, 401);
});

test('both listeners keep a quiet connection for 30 s', { timeout: 60_000 }, async t => {
  const port = await serveBoth(t), agent = new Agent({ keepAlive: true, rejectUnauthorized: false });
  t.after(() => agent.destroy());
  for (const listener of [port, port + 1]) {
    const reply = await new Promise<IncomingMessage>((resolve, reject) => {
      get({ host: '127.0.0.1', port: listener, path: '/', agent }, resolve).on('error', reject);
    });
    reply.resume();
    assert.equal(reply.headers['keep-alive'], 'timeout=30');
  }
});

test('one file of the pair fails the read', async t => {
  const { state } = await native(t, true);
  await unlink(join(state, 'host/tls/server.key'));
  assert.equal(hostTlsProbe(state).found, 1);
});

test('a release without a pair stays a loopback http station, exactly as before', async t => {
  const { state } = await native(t, false);
  assert.equal(hostTlsProbe(state).found, 0);
});
