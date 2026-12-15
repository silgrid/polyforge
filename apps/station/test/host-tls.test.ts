// carries: packages/settings/src/config.ts apps/station/src/station.ts apps/station/src/src.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ensureHostCert } from '@polyforge/host';
import type { Adapter } from '@polyforge/session/service';
import { readConfig } from '@polyforge/settings/service';
import { createStation, hostTlsProbe } from '../src/station.ts';

// A native release with a certificate pair under <state>/host/tls serves https on both listeners and binds all
// interfaces, so the loopback origins are https too and the login cookie carries Secure; one file of the pair
// fails the boot instead of guessing a mode; none keeps the http loopback listener exactly as before.

const key = 'fixture-only-host-key';
const version = '0.3.0-tls';
const address = '203.0.113.7';
const adapter: Adapter = { available: async () => true, async start() { throw new Error('No agent in these tests.'); } };

/** The first free pair of consecutive loopback ports the two listeners below can bind. */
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
      } catch { /* the next port's pair */ } finally { second.close(); }
    } catch { /* the next port's pair */ } finally { first.close(); }
  }
  throw new Error('no consecutive free loopback ports available');
}

/** A release tree readConfig accepts, whose state holds a host key and the given certificate pair. */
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

/** One https request over the self-signed pair; a self-signed leaf is what the pair is, so the test does not verify it. */
function send(port: number, host: string, method: string, path: string, body?: Record<string, unknown>) {
  return new Promise<{ status: number; cookies: string[]; text: string }>((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port, rejectUnauthorized: false, method, path,
      headers: { host, ...(data !== undefined && { 'content-type': 'application/json' }) } },
    (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode!, cookies: res.headers['set-cookie'] ?? [],
        text: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('a release with a pair serves https on both listeners, all interfaces, with Secure cookies', { timeout: 60_000 }, async t => {
  const { release, state } = await native(t, true);
  const port = await consecutivePorts();
  const config = readConfig({ PF_STATION_STATE: state, PF_STATION_ORIGIN: `https://${address}:${port}`,
    PF_STATION_PORT: String(port) }, release, hostTlsProbe);
  assert.equal(config.host, '0.0.0.0');
  assert.deepEqual(config.native?.tls, { cert: join(state, 'host/tls/server.crt'), key: join(state, 'host/tls/server.key') });
  const served = createStation(config, { pi: adapter, claude: adapter });
  served.server.listen(port, '0.0.0.0');
  await once(served.server, 'listening');
  served.previewServer!.listen(port + 1, '0.0.0.0');
  await once(served.previewServer!, 'listening');
  t.after(() => served.close());
  // The loopback origins are https: the login cookie carries Secure, byte for byte as the https login of a tailnet host.
  const login = await send(port, `127.0.0.1:${port}`, 'POST', '/api/web-auth', { password: key });
  assert.equal(login.status, 200);
  assert.equal(login.cookies.length, 1);
  assert.match(login.cookies[0], /^pi_web_session=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=43200; Secure$/);
  // The published origin opens: its Host header names the address PF_STATION_ORIGIN holds.
  const page = await send(port, `${address}:${port}`, 'GET', '/api/version');
  assert.equal(page.status, 200);
  assert.deepEqual(JSON.parse(page.text), { version, minClient: version });
  // The preview port is an https listener too, answering the frame page's login refusal.
  const frame = await send(port + 1, `127.0.0.1:${port + 1}`, 'GET', '/frame/');
  assert.equal(frame.status, 401);
});

test('one file of the pair fails the read', async t => {
  const { release, state } = await native(t, true);
  await unlink(join(state, 'host/tls/server.key'));
  assert.throws(() => readConfig({ PF_STATION_STATE: state, PF_STATION_ORIGIN: `https://${address}:30143`,
    PF_STATION_PORT: '30143' }, release, hostTlsProbe), { message: 'host/tls must hold both server.crt and server.key.' });
});

test('a release without a pair stays a loopback http station, exactly as before', async t => {
  const { release, state } = await native(t, false);
  const config = readConfig({ PF_STATION_STATE: state, PF_STATION_ORIGIN: `https://${address}:30143`,
    PF_STATION_PORT: '30143' }, release, hostTlsProbe);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.native!.local.protocol, 'http:');
  assert.equal(config.native?.tls, undefined);
});
