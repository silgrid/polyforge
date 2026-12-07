// carries: apps/workstation/service/devices.ts apps/workstation/service/auth.ts apps/workstation/service/station.ts apps/workstation/service/static.ts apps/workstation/service/app-worker.ts
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Adapter } from '../adapters/types.ts';
import { readConfig } from '../config.ts';
import { createStation } from '../station.ts';

// A phone browser pairs as a device of its own (platform "web", the PWA lane, dev.27): the pairing QR opened in Safari or
// Chrome claims the ticket and signs the browser in with a 30-day sliding device session, as an HttpOnly cookie only (the
// page never sees a credential). Same tickets, limits and revocation as the phone apps; refused over cleartext HTTP
// outside loopback and the tailnet. The host also serves the page's service worker at /app/sw.js.

const password = 'devices-web-fixture';
const tailnet = 'polyforge.tail1234.ts.net';
const remote = `https://${tailnet}`;
const owner = 'owner@example.com';
const day = 24 * 3600_000;
const webAge = 30 * 24 * 3600;
const adapter: Adapter = { available: async () => true, async start() { throw new Error('No agent in these tests.'); } };
const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';

type Reply = { status: number; headers: IncomingMessage['headers']; body: Record<string, any>; text: string };
type Headers = Record<string, string>;

async function stateDir(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-devices-web-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'work'));
  return root;
}

async function station(t: TestContext, root: string, { origin = 'http://127.0.0.1:30280', web }: { origin?: string; web?: string } = {}) {
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_STATE: join(root, 'state'),
    PF_STATION_WORKSPACE: join(root, 'work'), PF_STATION_PF: join(root, 'absent-pf'), ...(web && { PF_STATION_WEB: web }) });
  config.bootstrap = join(root, 'absent-bundle.mjs');
  const served = createStation(config, { pi: adapter, claude: adapter });
  served.server.listen(0, '127.0.0.1');
  await once(served.server, 'listening');
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await served.close(); } };
  t.after(close);
  const { port } = served.server.address() as AddressInfo;
  const host = new URL(origin).host;
  const send = (method: string, path: string, headers: Headers = {}, body?: unknown) => new Promise<Reply>((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port, method, path,
      headers: { host, ...(data !== undefined && { 'content-type': 'application/json' }), ...headers } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let parsed: Record<string, any> = {};
        try { parsed = text ? JSON.parse(text) : {}; } catch { /* not JSON: the worker script */ }
        resolve({ status: res.statusCode!, headers: res.headers, body: parsed, text });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
  const stream = (headers: Headers) => new Promise<{ status: number; ended: Promise<void> }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: 'GET', path: '/api/stream', headers: { host, ...headers } }, res => {
      res.resume();
      resolve({ status: res.statusCode!, ended: new Promise(done => { res.on('end', done); res.on('close', done); }) });
    });
    req.on('error', reject);
    req.end();
  });
  return { origins: served.origins, send, stream, close };
}

const cookieOf = (reply: Reply) => String(reply.headers['set-cookie']).split(';', 1)[0];
/** The page in a browser of `origin`: Origin and Fetch Metadata on every write. */
const page = (origin: string, cookie?: string, extra: Headers = {}): Headers =>
  ({ origin, 'sec-fetch-site': 'same-origin', 'user-agent': iphone, ...(cookie && { cookie }), ...extra });
const ticketOf = (url: string) => /#v1\.([A-Za-z0-9_-]{43})$/.exec(url)![1];
type Send = Awaited<ReturnType<typeof station>>['send'];

async function hostLogin(send: Send, origin: string, extra: Headers = {}) {
  const reply = await send('POST', '/api/web-auth', page(origin, undefined, extra), { password });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  return cookieOf(reply);
}
async function ticket(send: Send, cookie: string, origin: string, extra: Headers = {}) {
  const reply = await send('POST', '/api/devices/pairing', page(origin, cookie, extra), {});
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  return ticketOf(reply.body.url);
}
/** The pairing page in the phone's browser claims for itself. */
const browserClaim = (send: Send, secret: string, origin: string, extra: Headers = {}, name = 'iPhone · Safari') =>
  send('POST', '/api/devices/claim', page(origin, undefined, extra), { ticket: secret, name, platform: 'web' });

test('a phone browser claims a ts.net ticket as a "web" device: a 30-day Secure HttpOnly cookie, no credential, listed by its user agent summary', async t => {
  const root = await stateDir(t);
  const first = await station(t, root);
  first.origins.setRemote({ origin: first.origins.remoteOrigin(tailnet), login: owner });
  const ts = { host: tailnet, 'tailscale-user-login': owner };
  const host = await hostLogin(first.send, remote, ts);
  const secret = await ticket(first.send, host, remote, ts);
  const before = Date.now();
  const claimed = await browserClaim(first.send, secret, remote, ts);
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  assert.equal(claimed.headers['cache-control'], 'no-store');
  // The cookie is the browser's only secret: the page gets no device credential to keep.
  assert.deepEqual(Object.keys(claimed.body).sort(), ['deviceId', 'expiresAt', 'name']);
  assert.equal(claimed.body.name, 'iPhone · Safari');
  assert.ok(claimed.body.expiresAt >= before + 30 * day && claimed.body.expiresAt <= Date.now() + 30 * day);
  assert.match(String(claimed.headers['set-cookie']),
    new RegExp(`^pi_web_session=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${webAge}; Secure$`));
  const browser = cookieOf(claimed);
  assert.deepEqual((await first.send('GET', '/api/web-auth', { cookie: browser, ...ts })).body,
    { enabled: true, authenticated: true, device: { id: claimed.body.deviceId, name: 'iPhone · Safari' } });
  assert.equal((await first.send('GET', '/api/sessions', { cookie: browser, ...ts })).status, 200);
  const rows = (await first.send('GET', '/api/devices', { cookie: host, ...ts })).body.devices as Record<string, unknown>[];
  assert.deepEqual(rows.map(row => [row.name, row.platform, row.origin]), [['iPhone · Safari', 'web', remote]]);
  // Single use, as for the apps; and a browser session never pairs another device (A4).
  assert.equal((await browserClaim(first.send, secret, remote, ts)).body.code, 'pairing-invalid');
  assert.equal((await first.send('POST', '/api/devices/pairing', page(remote, browser, ts), {})).body.code, 'pairing-needs-host-key');
  // No credential exists to log in with: a guessed one is refused like any other.
  assert.equal((await first.send('POST', '/api/devices/login', ts, { deviceId: claimed.body.deviceId, credential: randomBytes(32).toString('base64url') })).body.code, 'device-invalid');

  // The session outlives a restart (session file v2 keeps its 30-day expiry).
  await first.close();
  const second = await station(t, root);
  second.origins.setRemote({ origin: second.origins.remoteOrigin(tailnet), login: owner });
  assert.equal((await second.send('GET', '/api/sessions', { cookie: browser, ...ts })).status, 200);
  const sessions = JSON.parse(await readFile(join(root, 'state', 'auth-sessions.json'), 'utf8'));
  const stored = sessions.sessions.find((row: Record<string, unknown>) => row.device === claimed.body.deviceId);
  assert.ok(stored.expiresAt > Date.now() + 29 * day);
});

test('a web device session slides: the page\'s GET /api/web-auth renews it to 30 days (at most once a day, same cookie); unused for 30 days it ends', async t => {
  const root = await stateDir(t);
  const { send } = await station(t, root);
  const host = await hostLogin(send, 'http://127.0.0.1:30280');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const claimed = await browserClaim(send, await ticket(send, host, 'http://127.0.0.1:30280'), 'http://127.0.0.1:30280');
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  const browser = cookieOf(claimed);
  // Within a day nothing is rewritten.
  t.mock.timers.tick(day / 2);
  const early = await send('GET', '/api/web-auth', { cookie: browser });
  assert.equal(early.body.authenticated, true);
  assert.equal(early.headers['set-cookie'], undefined);
  // After 20 days the page's check renews it: the same value, a fresh Max-Age.
  t.mock.timers.tick(20 * day);
  const renewed = await send('GET', '/api/web-auth', { cookie: browser });
  assert.equal(renewed.body.authenticated, true);
  assert.equal(String(renewed.headers['set-cookie']), `${browser}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${webAge}`);
  // The renewal is the browser's 最近登录 in the list.
  const [row] = (await send('GET', '/api/devices', { cookie: browser })).body.devices;
  assert.ok(row.lastSeenAt >= row.createdAt + 20 * day, JSON.stringify(row));
  t.mock.timers.tick(25 * day);
  assert.equal((await send('GET', '/api/sessions', { cookie: browser })).status, 200);
  // A host-key session and an app's device session are never extended this way.
  const hostCheck = await send('GET', '/api/web-auth', { cookie: await hostLogin(send, 'http://127.0.0.1:30280') });
  assert.equal(hostCheck.headers['set-cookie'], undefined);
  // 30 days without opening the page: signed out.
  t.mock.timers.tick(30 * day + 1000);
  assert.deepEqual((await send('GET', '/api/web-auth', { cookie: browser })).body, { enabled: true, authenticated: false });
  assert.equal((await send('GET', '/api/sessions', { cookie: browser })).status, 401);
});

test('removing a browser device ends its session and stream at once; a browser removing itself has its cookie cleared', async t => {
  const root = await stateDir(t);
  const origin = 'http://127.0.0.1:30280';
  const { send, stream } = await station(t, root);
  const host = await hostLogin(send, origin);
  const a = await browserClaim(send, await ticket(send, host, origin), origin, {}, 'Android · Chrome');
  const b = await browserClaim(send, await ticket(send, host, origin), origin);
  const open = await stream({ cookie: cookieOf(a) });
  assert.equal(open.status, 200);
  assert.equal((await send('DELETE', `/api/devices/${a.body.deviceId}`, page(origin, host))).status, 200);
  await open.ended;
  assert.equal((await send('GET', '/api/sessions', { cookie: cookieOf(a) })).status, 401);
  assert.equal((await send('GET', '/api/sessions', { cookie: cookieOf(b) })).status, 200);
  const self = await send('DELETE', `/api/devices/${b.body.deviceId}`, page(origin, cookieOf(b)));
  assert.equal(self.status, 200);
  assert.equal(self.headers['set-cookie']?.[0], 'pi_web_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  assert.deepEqual((await send('GET', '/api/devices', { cookie: host })).body.devices, []);
});

test('a browser claim over cleartext HTTP is refused (pairing-needs-https) and keeps the ticket; loopback and tailnet addresses are allowed', async t => {
  const lan = 'http://192.168.1.20:30280';
  const root = await stateDir(t);
  const { send } = await station(t, root, { origin: lan });
  const host = await hostLogin(send, lan);
  const secret = await ticket(send, host, lan);
  const refused = await browserClaim(send, secret, lan);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, 'pairing-needs-https');
  assert.equal(refused.body.outcome, 'refused');
  assert.match(refused.body.error, /https/);
  assert.equal(refused.headers['set-cookie'], undefined);
  // Not a guess: nine refusals in a row never reach the failure limit, and the ticket still works for the app.
  for (let i = 0; i < 8; i++) assert.equal((await browserClaim(send, secret, lan)).body.code, 'pairing-needs-https');
  const app = await send('POST', '/api/devices/claim', {}, { ticket: secret, name: 'Pixel 7', platform: 'android' });
  assert.equal(app.status, 200, JSON.stringify(app.body));

  for (const origin of ['http://127.0.0.1:30281', 'http://100.101.102.103:30282']) {
    const other = await stateDir(t);
    const { send: at } = await station(t, other, { origin });
    const claimed = await browserClaim(at, await ticket(at, await hostLogin(at, origin), origin), origin);
    assert.equal(claimed.status, 200, `${origin} ${JSON.stringify(claimed.body)}`);
    assert.match(String(claimed.headers['set-cookie']), new RegExp(`; Max-Age=${webAge}$`));
  }
});

test('browser devices share the apps\' limits: the 32 devices and the per-origin failure window', async t => {
  const origin = 'http://127.0.0.1:30280';
  const root = await stateDir(t);
  const { send } = await station(t, root);
  const host = await hostLogin(send, origin);
  for (let i = 0; i < 32; i++) assert.equal((await browserClaim(send, await ticket(send, host, origin), origin, {}, `browser ${i}`)).status, 200);
  assert.equal((await browserClaim(send, await ticket(send, host, origin), origin)).body.code, 'devices-full');
  for (let i = 0; i < 8; i++) assert.equal((await browserClaim(send, randomBytes(32).toString('base64url'), origin)).status, 401);
  const limited = await browserClaim(send, randomBytes(32).toString('base64url'), origin);
  assert.equal(limited.status, 429);
  assert.equal(limited.body.code, 'rate-limited');
});

test('the host serves the page\'s service worker at /app/sw.js: script type, no-cache, scope /app/, versioned by the page it serves', async t => {
  const root = await stateDir(t);
  const web = join(root, 'web');
  await mkdir(join(web, 'assets'), { recursive: true });
  await writeFile(join(web, 'index.html'), '<!doctype html><script type="module" src="/app/assets/index-abc.js"></script><link rel="stylesheet" href="/app/assets/index-abc.css">');
  await writeFile(join(web, 'assets', 'index-abc.js'), 'console.log(1)');
  await writeFile(join(web, 'assets', 'manifest-abc.json'), '{"name":"Polyforge"}');
  const { send } = await station(t, root, { web });
  const worker = await send('GET', '/app/sw.js');
  assert.equal(worker.status, 200);
  assert.equal(worker.headers['content-type'], 'text/javascript; charset=utf-8');
  // Revalidated every time (static.ts, WEBPERF): its ETag answers 304 while the page is unchanged.
  assert.equal(worker.headers['cache-control'], 'no-cache');
  assert.ok(worker.headers.etag);
  assert.equal(worker.headers['service-worker-allowed'], undefined, 'served inside /app/: its default scope is /app/');
  const version = /const version = '([a-f0-9]{16})';/.exec(worker.text)?.[1];
  assert.ok(version, worker.text.slice(0, 200));
  // Only the app's own GETs under /app/ are handled; /api, SSE and logins always reach the host.
  assert.match(worker.text, /startsWith\(scope\)/);
  assert.doesNotMatch(worker.text, /['"`]\/api/);
  assert.equal((await send('HEAD', '/app/sw.js')).status, 200);
  assert.equal((await send('POST', '/app/sw.js')).status, 405);
  // A new page (a new Bundle) is a new worker, which replaces the old caches.
  await writeFile(join(web, 'index.html'), '<!doctype html><script type="module" src="/app/assets/index-def.js"></script>');
  const next = /const version = '([a-f0-9]{16})';/.exec((await send('GET', '/app/sw.js')).text)?.[1];
  assert.ok(next);
  assert.notEqual(next, version);
  // The manifest ships as a content-hashed asset like the rest.
  const manifest = await send('GET', '/app/assets/manifest-abc.json');
  assert.equal(manifest.status, 200);
  assert.equal(manifest.headers['cache-control'], 'public, max-age=31536000, immutable');
});

test('a paired phone never gets a 环境变量 value: its page only says to edit them on a computer (polyforge#326)', async t => {
  const root = await stateDir(t);
  // The list also reads Claude's ~/.claude/settings.json: a HOME of the test's own.
  const home = process.env.HOME;
  process.env.HOME = join(root, 'home');
  t.after(() => { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; });
  const origin = 'http://127.0.0.1:30280';
  const { send } = await station(t, root);
  const host = await hostLogin(send, origin);
  const claimed = await browserClaim(send, await ticket(send, host, origin), origin);
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  const phone = cookieOf(claimed);
  const value = 'synthetic-phone-hidden-326';
  const saved = await send('POST', '/api/settings/harness-env', page(origin, host),
    { action: 'set', harness: 'pi', name: 'OWN_KEY', value, version: 'missing' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const reveal = { action: 'reveal', harness: 'pi', name: 'OWN_KEY' };
  const refused = await send('POST', '/api/settings/harness-env', page(origin, phone), reveal);
  assert.equal(refused.status, 403);
  assert.doesNotMatch(refused.text, /synthetic-phone-hidden/);
  assert.deepEqual((await send('POST', '/api/settings/harness-env', page(origin, host), reveal)).body, { value });
});

test('a paired phone neither reads nor writes a Harness\'s AGENTS.md: its page only says to edit it on a computer (polyforge#334)', async t => {
  const root = await stateDir(t);
  const home = process.env.HOME;
  process.env.HOME = join(root, 'home');
  t.after(() => { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; });
  const origin = 'http://127.0.0.1:30280';
  const { send } = await station(t, root);
  const host = await hostLogin(send, origin);
  const claimed = await browserClaim(send, await ticket(send, host, origin), origin);
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  const phone = cookieOf(claimed);
  const path = '/api/settings/harness-instructions';
  const read = await send('GET', path, page(origin, host));
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal((await send('GET', path, page(origin, phone))).status, 403);
  const save = { harness: 'claude', content: 'from a phone', version: (read.body as { claude: { version: string } }).claude.version };
  const refused = await send('POST', path, page(origin, phone), save);
  assert.equal(refused.status, 403);
  assert.match(refused.text, /AGENTS\.md 请在电脑上编辑。/);
  assert.equal((await send('GET', path, page(origin, host))).body.claude.exists, false);
});
