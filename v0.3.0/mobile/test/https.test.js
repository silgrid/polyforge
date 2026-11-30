import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { listenMockHttps } from '../mock/https.mjs';
import { createPiMock, mockPassword } from '../mock/pi-web.mjs';
import { createConnection } from '../src/connection.js';
import { createPiWebApi } from '../src/pi-web.js';
import { createNativeTransport } from '../src/platform.js';

// Exercise the Capacitor JS transport against a real loopback HTTPS endpoint.
// This stand-in for Swift keeps the HTTP Cookie and requests scoped to one open connection.
function bridge(ca) {
  let connection;
  let bytes;
  const tasks = new Map();
  const endpoints = {
    auth: '/api/web-auth', signIn: '/api/web-auth', sessions: '/api/sessions?summary=1',
  };
  return {
    async addListener(name, fn) {
      assert.equal(name, 'streamBytes');
      bytes = fn;
      return { remove: async () => { bytes = undefined; } };
    },
    async open({ connectionId, origin }) {
      if (connection) await this.close({ connectionId: connection.id });
      connection = { id: connectionId, origin };
    },
    async close({ connectionId }) {
      if (connection?.id !== connectionId) return;
      for (const req of tasks.values()) req.destroy();
      connection = undefined;
    },
    async cancel({ connectionId, requestId }) {
      if (connection?.id === connectionId) tasks.get(requestId)?.destroy();
    },
    async perform({ connectionId, requestId, operation, password, sessionId }) {
      const owner = connection;
      assert.equal(owner.id, connectionId);
      const streaming = operation === 'events';
      const path = sessionId ? `/api/agent/${sessionId}/${operation}` : endpoints[operation];
      const method = operation === 'signIn' || operation === 'lease' ? 'POST' : 'GET';
      const headers = { Accept: streaming ? 'text/event-stream' : 'application/json' };
      if (owner.cookie) headers.Cookie = owner.cookie;
      if (operation === 'signIn') headers['Content-Type'] = 'application/json';
      return new Promise((resolve, reject) => {
        const req = request(new URL(path, owner.origin), { ca, headers, method }, (res) => {
          const setCookie = res.headers['set-cookie']?.[0];
          if (setCookie) owner.cookie = setCookie.split(';')[0];
          const chunks = [];
          res.on('error', reject);
          res.on('data', (chunk) => {
            if (streaming && res.statusCode === 200) {
              bytes({ requestId, bytes: chunk.toString('base64') });
            } else {
              chunks.push(chunk);
            }
          });
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        });
        tasks.set(requestId, req);
        req.once('close', () => {
          tasks.delete(requestId);
          reject(new Error('HTTPS request closed'));
        });
        req.once('error', reject);
        req.end(operation === 'signIn' ? JSON.stringify({ password }) : undefined);
      });
    },
  };
}

let directory;
let key;
let cert;
before(() => {
  directory = mkdtempSync(fileURLToPath(new URL('./.tls-', import.meta.url)));
  const config = join(directory, 'openssl.cnf');
  writeFileSync(config, '[req]\ndistinguished_name = dn\nx509_extensions = v3\nprompt = no\n[dn]\nCN = 127.0.0.1\n[v3]\nsubjectAltName = IP:127.0.0.1\n');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', config,
    '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem')], { stdio: 'ignore' });
  key = readFileSync(join(directory, 'key.pem'));
  cert = readFileSync(join(directory, 'cert.pem'));
});
after(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
});

async function lab(t, options = {}) {
  const fixture = createPiMock({ heartbeatMs: 50 });
  const server = await listenMockHttps({ key, cert, port: 0, fixture });
  const origin = `https://127.0.0.1:${server.address().port}`;
  const transport = await createNativeTransport(bridge(cert));
  const connection = createConnection(createPiWebApi(transport), {
    retryMs: [10, 25], idleMs: 250, readyMs: 1000, resyncMs: 500, ...options,
  });
  t.after(async () => {
    await connection.disconnect();
    await transport.dispose();
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
  });
  connection.connect(origin);
  await until(() => connection.snapshot().phase === 'sign-in', 'sign-in prompt');
  return { connection, fixture, origin };
}

async function until(predicate, description) {
  const deadline = performance.now() + 3000;
  do {
    if (predicate()) return;
    await pause(10);
  } while (performance.now() < deadline);
  assert.fail(`Timed out waiting for ${description}`);
}

async function signIn(connection) {
  connection.signIn(mockPassword);
  await until(() => connection.snapshot().phase === 'ready', 'authenticated session list');
}

const streamRequests = (fixture, id) => fixture.requests.filter(({ path }) => path === `/api/agent/${id}/events`).length;
const leaseRequests = (fixture, id) => fixture.requests.filter(({ path }) => path === `/api/agent/${id}/lease`);

test('HTTPS authentication, live sync, foreground refresh and explicit stream cancellation', async (t) => {
  const { connection, fixture, origin } = await lab(t, { leaseMs: 40 });
  connection.signIn('incorrect');
  await until(() => connection.snapshot().notice === 'Pi Web rejected the password', 'rejected password');
  await signIn(connection);
  assert.equal(connection.snapshot().sessions.length, 3);
  connection.select('demo');
  await until(() => connection.snapshot().subscription === 'live', 'connected SSE frame');
  await until(() => leaseRequests(fixture, 'demo').length >= 2, 'foreground lease renewals');
  assert.ok(leaseRequests(fixture, 'demo').every(({ method, authenticated }) => method === 'POST' && authenticated));
  fixture.setRunning(['demo']);
  await until(() => connection.snapshot().sessions.find(({ id }) => id === 'demo')?.running, 'agent event refresh');

  connection.setActive(false);
  await until(() => fixture.streams.size === 0, 'server-side cancellation on pause');
  assert.equal(connection.snapshot().subscription, 'paused');
  fixture.setRunning([]);
  fixture.remove('gone');
  const requestsBeforeResume = fixture.requests.length;
  await pause(80);
  assert.equal(fixture.requests.length, requestsBeforeResume);
  const leasesBeforeResume = leaseRequests(fixture, 'demo').length;
  connection.setActive(true);
  await until(() => connection.snapshot().subscription === 'live', 'foreground stream');
  await until(() => leaseRequests(fixture, 'demo').length > leasesBeforeResume, 'lease resumed');
  assert.deepEqual(fixture.requests.slice(requestsBeforeResume, requestsBeforeResume + 3).map(({ path }) => path),
    ['/api/web-auth', '/api/sessions?summary=1', '/api/agent/demo/events']);
  assert.equal(connection.snapshot().sessions.length, 2);
  assert.equal(connection.snapshot().sessions.find(({ id }) => id === 'demo').running, false);

  const count = streamRequests(fixture, 'demo');
  connection.cancelSubscription();
  await until(() => fixture.streams.size === 0 && connection.snapshot().phase === 'ready', 'unsubscribe and sync');
  connection.setActive(false);
  connection.setActive(true);
  await until(() => connection.snapshot().phase === 'ready', 'list-only sync');
  assert.equal(connection.snapshot().selectedId, null);
  assert.equal(connection.snapshot().subscription, 'off');
  assert.equal(streamRequests(fixture, 'demo'), count);

  await connection.disconnect();
  connection.connect(origin);
  await until(() => connection.snapshot().phase === 'sign-in', 'fresh cookie jar');
  assert.equal(fixture.requests.at(-1).authenticated, false);
});

test('stream EOF reconnects after a list refresh, 404 and 410 stop the subscription', async (t) => {
  const { connection, fixture } = await lab(t);
  await signIn(connection);
  connection.select('drop-once');
  await until(() => streamRequests(fixture, 'drop-once') === 2 && connection.snapshot().subscription === 'live', 'reopened stream');
  assert.deepEqual(fixture.requests.filter(({ path }) => !path.endsWith('/lease')).slice(-3).map(({ path }) => path),
    ['/api/web-auth', '/api/sessions?summary=1', '/api/agent/drop-once/events']);

  fixture.rejectStream('demo', 404);
  for (const id of ['demo', 'gone']) {
    connection.select(id);
    await until(() => connection.snapshot().phase === 'ready' && connection.snapshot().subscription === 'expired', `${id} expired`);
    assert.equal(connection.snapshot().selectedId, null);
    assert.equal(streamRequests(fixture, id), 1);
    assert.equal(fixture.requests.at(-1).path, '/api/sessions?summary=1');
  }
});

test('credential expiry clears the foreground stream and requires manual authentication', async (t) => {
  const { connection, fixture } = await lab(t, { resyncMs: 120 });
  await signIn(connection);
  connection.select('demo');
  await until(() => connection.snapshot().subscription === 'live', 'live selected session');
  fixture.expireAuth();
  await until(() => fixture.streams.size === 0 && connection.snapshot().phase === 'sign-in', 'expired authentication');
  assert.deepEqual(connection.snapshot().sessions, []);
  assert.equal(fixture.requests.filter(({ method, path }) => method === 'POST' && path === '/api/web-auth').length, 1);
  await signIn(connection);
  await until(() => connection.snapshot().subscription === 'live', 're-authenticated stream');
  connection.setActive(false);
  fixture.remove('demo');
  connection.setActive(true);
  await until(() => connection.snapshot().phase === 'ready' && connection.snapshot().subscription === 'expired', 'missing session on resume');
  assert.equal(connection.snapshot().selectedId, null);
  assert.equal(streamRequests(fixture, 'demo'), 2);
});
