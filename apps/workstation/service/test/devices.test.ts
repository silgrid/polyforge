// carries: apps/workstation/service/devices.ts apps/workstation/service/auth.ts apps/workstation/service/station.ts apps/workstation/service/origins.ts apps/workstation/service/host-ca.ts apps/workstation/service/config.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, scryptSync, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Adapter } from '../adapters/types.ts';
import { readConfig } from '../config.ts';
import { createStation } from '../station.ts';

// Phone pairing (plan-android §3, S1): a one-time ticket from a host-key session, a device credential the host keeps as
// sha256 only, a 12 h cookie per device login, per-device revocation, and the transition to session file v2.

const password = 'devices-fixture';
const primary = 'http://127.0.0.1:30180';
const tailnet = 'polyforge.tail1234.ts.net';
const remote = `https://${tailnet}`;
const owner = 'owner@example.com';
const adapter: Adapter = { available: async () => true, async start() { throw new Error('No agent in these tests.'); } };

type Reply = { status: number; headers: IncomingMessage['headers']; body: Record<string, any> };
type Headers = Record<string, string>;

async function stateDir(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-devices-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'work'));
  return root;
}

async function station(t: TestContext, root: string, { origin = primary, key = password, env = {} as Record<string, string> } = {}) {
  const config = readConfig({ PF_STATION_PASSWORD: key, PF_STATION_ORIGIN: origin, PF_STATION_STATE: join(root, 'state'),
    PF_STATION_WORKSPACE: join(root, 'work'), PF_STATION_PF: join(root, 'absent-pf'), ...env });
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
        resolve({ status: res.statusCode!, headers: res.headers, body: text ? JSON.parse(text) : {} });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
  /** An open page event stream: resolves once the host ends it. */
  const stream = (cookie: string) => new Promise<{ status: number; ended: Promise<void> }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: 'GET', path: '/api/stream', headers: { host, cookie } }, res => {
      res.resume();
      resolve({ status: res.statusCode!, ended: new Promise(done => { res.on('end', done); res.on('close', done); }) });
    });
    req.on('error', reject);
    req.end();
  });
  return { origins: served.origins, send, stream, close, port };
}

const cookieOf = (reply: Reply) => String(reply.headers['set-cookie']).split(';', 1)[0];
/** A browser page of `origin`, as the settings page sends its writes. */
const page = (origin: string, cookie?: string): Headers => ({ origin, 'sec-fetch-site': 'same-origin', ...(cookie && { cookie }) });
const ticketOf = (url: string) => {
  const match = /#v1\.([A-Za-z0-9_-]{43})$/.exec(url);
  assert.ok(match, url);
  return match[1];
};

async function hostLogin(send: Awaited<ReturnType<typeof station>>['send'], origin = primary, extra: Headers = {}) {
  const reply = await send('POST', '/api/web-auth', { ...page(origin), ...extra }, { password });
  assert.equal(reply.status, 200);
  return cookieOf(reply);
}

async function pair(send: Awaited<ReturnType<typeof station>>['send'], cookie: string, origin = primary, extra: Headers = {}) {
  const reply = await send('POST', '/api/devices/pairing', { ...page(origin, cookie), ...extra }, {});
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  return reply;
}

/** The phone: no Origin, no Fetch Metadata, as OkHttp sends. */
const claim = (send: Awaited<ReturnType<typeof station>>['send'], ticket: string, extra: Headers = {}, name = 'Pixel 7', platform = 'android') =>
  send('POST', '/api/devices/claim', extra, { ticket, name, platform });
const deviceLogin = (send: Awaited<ReturnType<typeof station>>['send'], deviceId: string, credential: string, extra: Headers = {}) =>
  send('POST', '/api/devices/login', extra, { deviceId, credential });

test('a host-key session pairs a phone: one-time ticket in a QR link, claim gives a credential and a device cookie, login renews it', async t => {
  const root = await stateDir(t);
  const { send } = await station(t, root);
  const host = await hostLogin(send);
  const before = Date.now();
  const ticket = await pair(send, host);
  assert.equal(ticket.headers['cache-control'], 'no-store');
  assert.equal(ticket.body.origin, primary);
  assert.equal(ticket.body.cleartext, true);
  assert.equal(ticket.body.expiresIn, 300);
  assert.ok(ticket.body.expiresAt >= before + 300_000 && ticket.body.expiresAt <= Date.now() + 300_000);
  assert.match(ticket.body.url, /^http:\/\/127\.0\.0\.1:30180\/app\/pair#v1\.[A-Za-z0-9_-]{43}$/);
  const secret = ticketOf(ticket.body.url);

  const claimed = await claim(send, secret);
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  assert.equal(claimed.headers['cache-control'], 'no-store');
  assert.match(claimed.body.deviceId, /^[a-f0-9]{16}$/);
  assert.match(claimed.body.credential, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(claimed.body.name, 'Pixel 7');
  assert.ok(claimed.body.expiresAt > Date.now() + 11 * 3600_000);
  // A plain HTTP origin: no Secure, host-only (no Domain), the whole site.
  assert.match(String(claimed.headers['set-cookie']), /^pi_web_session=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=43200$/);
  const phone = cookieOf(claimed);
  assert.deepEqual((await send('GET', '/api/web-auth', { cookie: phone })).body,
    { enabled: true, authenticated: true, device: { id: claimed.body.deviceId, name: 'Pixel 7' } });
  assert.deepEqual((await send('GET', '/api/web-auth', { cookie: host })).body, { enabled: true, authenticated: true });
  assert.equal((await send('GET', '/api/sessions', { cookie: phone })).status, 200);

  // Single use: a second claim of the same ticket is refused.
  const again = await claim(send, secret);
  assert.equal(again.status, 401);
  assert.equal(again.body.code, 'pairing-invalid');

  // The device list, with the asking session's own device marked.
  const listed = await send('GET', '/api/devices', { cookie: phone });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.max, 32);
  assert.equal(listed.body.canPair, false);
  assert.equal(listed.body.devices.length, 1);
  const [row] = listed.body.devices;
  assert.deepEqual(Object.keys(row).sort(), ['createdAt', 'current', 'id', 'lastSeenAt', 'name', 'origin', 'platform']);
  assert.deepEqual({ ...row, createdAt: 0, lastSeenAt: 0 },
    { id: claimed.body.deviceId, name: 'Pixel 7', platform: 'android', origin: primary, current: true, createdAt: 0, lastSeenAt: 0 });
  const fromHost = await send('GET', '/api/devices', { cookie: host });
  assert.equal(fromHost.body.canPair, true);
  assert.equal(fromHost.body.devices[0].current, false);

  // The device logs in again with its credential: a new cookie, and its previous session ends (one per device).
  const renewed = await deviceLogin(send, claimed.body.deviceId, claimed.body.credential);
  assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
  assert.deepEqual({ ...renewed.body, expiresAt: 0 }, { ok: true, device: { id: claimed.body.deviceId, name: 'Pixel 7' }, expiresAt: 0 });
  const second = cookieOf(renewed);
  assert.notEqual(second, phone);
  assert.equal((await send('GET', '/api/sessions', { cookie: second })).status, 200);
  assert.equal((await send('GET', '/api/sessions', { cookie: phone })).status, 401);
  // A wrong credential, an unknown device and a malformed body.
  assert.equal((await deviceLogin(send, claimed.body.deviceId, randomBytes(32).toString('base64url'))).body.code, 'device-invalid');
  assert.equal((await deviceLogin(send, '0123456789abcdef', claimed.body.credential)).status, 401);
  assert.equal((await send('POST', '/api/devices/login', {}, { deviceId: 7 })).status, 400);
  assert.equal((await send('POST', '/api/devices/claim', {}, { ticket: secret, name: '', platform: 'android' })).body.code, 'invalid-request');
  for (const platform of ['windows', 'iOS', 'Android', '', 7, null]) {
    assert.equal((await send('POST', '/api/devices/claim', {}, { ticket: secret, name: 'x', platform })).body.code, 'invalid-request', String(platform));
  }
  // The refusal names every platform a client may send (the apps', and the pairing page's "web").
  assert.match((await send('POST', '/api/devices/claim', {}, { ticket: secret, name: 'x', platform: 'windows' })).body.error, /"android"、"ios" 或 "web"/);

  // devices.json: 0600, the credential as sha256 only, never the ticket.
  const file = join(root, 'state', 'devices.json');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const saved = await readFile(file, 'utf8');
  assert.ok(!saved.includes(claimed.body.credential));
  assert.ok(!saved.includes(secret));
  assert.ok(!saved.includes(password));
  const doc = JSON.parse(saved);
  assert.equal(doc.version, 1);
  assert.equal(doc.devices[0].credential, createHash('sha256').update(claimed.body.credential).digest('hex'));
  // The session file is version 2 and names the device of a device session.
  const sessions = JSON.parse(await readFile(join(root, 'state', 'auth-sessions.json'), 'utf8'));
  assert.equal(sessions.version, 2);
  assert.deepEqual(sessions.sessions.map((row: Record<string, unknown>) => row.device ?? null).sort(), [claimed.body.deviceId, null]);
});

test('an iPhone pairs as an Android phone does (platform "ios"): listed as ios, logs in, survives a restart, removed alone, same limits', async t => {
  const root = await stateDir(t);
  const first = await station(t, root);
  const host = await hostLogin(first.send);
  const iphone = await claim(first.send, ticketOf((await pair(first.send, host)).body.url), {}, 'iPhone 16', 'ios');
  assert.equal(iphone.status, 200, JSON.stringify(iphone.body));
  assert.equal(iphone.body.name, 'iPhone 16');
  assert.match(String(iphone.headers['set-cookie']), /^pi_web_session=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=43200$/);
  const android = await claim(first.send, ticketOf((await pair(first.send, host)).body.url), {}, 'Pixel 7');
  assert.equal(android.status, 200);
  const rows = (await first.send('GET', '/api/devices', { cookie: cookieOf(iphone) })).body.devices as Record<string, unknown>[];
  assert.deepEqual(rows.map(row => [row.name, row.platform, row.current]), [['iPhone 16', 'ios', true], ['Pixel 7', 'android', false]]);
  assert.deepEqual(JSON.parse(await readFile(join(root, 'state', 'devices.json'), 'utf8')).devices.map((row: Record<string, unknown>) => row.platform),
    ['ios', 'android']);
  await first.close();

  // devices.json keeps the iPhone across a restart; its credential logs in again.
  const second = await station(t, root);
  const relogin = await deviceLogin(second.send, iphone.body.deviceId, iphone.body.credential);
  assert.equal(relogin.status, 200, JSON.stringify(relogin.body));
  assert.deepEqual(relogin.body.device, { id: iphone.body.deviceId, name: 'iPhone 16' });
  const host2 = await hostLogin(second.send);
  assert.deepEqual((await second.send('GET', '/api/devices', { cookie: host2 })).body.devices.map((row: Record<string, unknown>) => row.platform),
    ['ios', 'android']);
  // A device pairs no other device (A4), an iPhone neither.
  assert.equal((await second.send('POST', '/api/devices/pairing', page(primary, cookieOf(relogin)), {})).body.code, 'pairing-needs-host-key');
  // Removed alone: its credential stops working, the Android phone keeps its own.
  assert.equal((await second.send('DELETE', `/api/devices/${iphone.body.deviceId}`, page(primary, host2))).status, 200);
  assert.equal((await deviceLogin(second.send, iphone.body.deviceId, iphone.body.credential)).body.code, 'device-invalid');
  assert.equal((await deviceLogin(second.send, android.body.deviceId, android.body.credential)).status, 200);
});

test('a devices.json row with an unknown platform is dropped on load; android and ios rows stay', async t => {
  const root = await stateDir(t);
  const first = await station(t, root);
  const host = await hostLogin(first.send);
  const a = await claim(first.send, ticketOf((await pair(first.send, host)).body.url), {}, 'iPhone', 'ios');
  const b = await claim(first.send, ticketOf((await pair(first.send, host)).body.url), {}, 'Pixel');
  const c = await claim(first.send, ticketOf((await pair(first.send, host)).body.url), {}, 'Other');
  await first.close();
  const file = join(root, 'state', 'devices.json');
  const doc = JSON.parse(await readFile(file, 'utf8'));
  doc.devices[2].platform = 'windows';
  await writeFile(file, JSON.stringify(doc));
  const second = await station(t, root);
  assert.equal((await deviceLogin(second.send, a.body.deviceId, a.body.credential)).status, 200);
  assert.equal((await deviceLogin(second.send, b.body.deviceId, b.body.credential)).status, 200);
  assert.equal((await deviceLogin(second.send, c.body.deviceId, c.body.credential)).status, 401);
});

test('iPhones and Android phones share the 32-device limit and the per-origin failure limit', async t => {
  const root = await stateDir(t);
  const { send } = await station(t, root);
  const host = await hostLogin(send);
  for (let i = 0; i < 32; i++) {
    assert.equal((await claim(send, ticketOf((await pair(send, host)).body.url), {}, `phone ${i}`, i % 2 ? 'ios' : 'android')).status, 200);
  }
  const full = await claim(send, ticketOf((await pair(send, host)).body.url), {}, 'iPhone 33', 'ios');
  assert.equal(full.status, 409);
  assert.equal(full.body.code, 'devices-full');
  for (let i = 0; i < 8; i++) assert.equal((await claim(send, randomBytes(32).toString('base64url'), {}, 'iPhone', 'ios')).status, 401);
  const limited = await claim(send, randomBytes(32).toString('base64url'), {}, 'iPhone', 'ios');
  assert.equal(limited.status, 429);
  assert.equal(limited.body.code, 'rate-limited');
});

test('only a host-key session creates a ticket (A4); a new ticket replaces the session\'s last one; at most 4 live; cancel drops it', async t => {
  const root = await stateDir(t);
  const { send } = await station(t, root);
  const host = await hostLogin(send);
  const first = ticketOf((await pair(send, host)).body.url);
  const claimed = await claim(send, first);
  const phone = cookieOf(claimed);
  const refused = await send('POST', '/api/devices/pairing', page(primary, phone), {});
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, 'pairing-needs-host-key');
  assert.equal(refused.body.outcome, 'refused');
  assert.equal((await send('POST', '/api/devices/pairing', page(primary), {})).status, 401);
  // A cross-site page cannot ask for one.
  assert.equal((await send('POST', '/api/devices/pairing', { origin: 'http://evil.test', 'sec-fetch-site': 'cross-site', cookie: host }, {})).status, 403);

  // 重新生成: the same session's previous ticket stops working.
  const old = ticketOf((await pair(send, host)).body.url);
  const fresh = ticketOf((await pair(send, host)).body.url);
  assert.equal((await claim(send, old)).body.code, 'pairing-invalid');
  // 取消.
  assert.deepEqual((await send('DELETE', '/api/devices/pairing', page(primary, host))).body, { ok: true });
  assert.equal((await claim(send, fresh)).body.code, 'pairing-invalid');

  // Five host sessions each with a ticket: the oldest is dropped.
  const tickets: string[] = [];
  for (let i = 0; i < 5; i++) tickets.push(ticketOf((await pair(send, await hostLogin(send))).body.url));
  assert.equal((await claim(send, tickets[0])).body.code, 'pairing-invalid');
  for (const ticket of tickets.slice(1)) assert.equal((await claim(send, ticket, {}, `phone ${ticket.slice(0, 4)}`)).status, 200);
});

test('a ticket expires after 5 minutes', async t => {
  const root = await stateDir(t);
  const { send } = await station(t, root);
  const host = await hostLogin(send);
  const ticket = ticketOf((await pair(send, host)).body.url);
  const late = ticketOf((await pair(send, await hostLogin(send))).body.url);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(299_000);
  assert.equal((await claim(send, ticket)).status, 200);
  t.mock.timers.tick(1_001);
  const expired = await claim(send, late);
  assert.equal(expired.status, 401);
  assert.equal(expired.body.code, 'pairing-invalid');
});

test('a ticket is bound to its origin: the ts.net origin is preferred, a claim on another origin is refused and keeps the ticket; D2 comes first', async t => {
  const root = await stateDir(t);
  const { send, origins } = await station(t, root);
  origins.setRemote({ origin: origins.remoteOrigin(tailnet), login: owner });
  const host = await hostLogin(send);
  const ticket = await pair(send, host);
  assert.equal(ticket.body.origin, remote);
  assert.equal(ticket.body.cleartext, false);
  assert.match(ticket.body.url, /^https:\/\/polyforge\.tail1234\.ts\.net\/app\/pair#v1\./);
  const secret = ticketOf(ticket.body.url);

  const elsewhere = await claim(send, secret);
  assert.equal(elsewhere.status, 403);
  assert.equal(elsewhere.body.code, 'pairing-origin-mismatch');
  // D2: another Tailscale login never reaches the ticket check.
  const stranger = await claim(send, secret, { host: tailnet, 'tailscale-user-login': 'guest@example.com' });
  assert.equal(stranger.status, 403);
  assert.equal(stranger.body.code, undefined);
  const phone = await claim(send, secret, { host: tailnet, 'tailscale-user-login': owner });
  assert.equal(phone.status, 200, JSON.stringify(phone.body));
  assert.match(String(phone.headers['set-cookie']), /; Path=\/; Max-Age=43200; Secure$/);
  assert.equal((await send('GET', '/api/devices', { cookie: cookieOf(phone), host: tailnet, 'tailscale-user-login': owner })).body.devices[0].origin, remote);

  // Without 对外访问 the ticket names the page's own origin, plain HTTP included.
  origins.setRemote(undefined);
  const local = await pair(send, host);
  assert.equal(local.body.origin, primary);
  assert.equal(local.body.cleartext, true);
});

test('removing a device ends its sessions and streams at once, its credential stops working, and another device keeps its own', async t => {
  const root = await stateDir(t);
  const { send, stream } = await station(t, root);
  const host = await hostLogin(send);
  const a = await claim(send, ticketOf((await pair(send, host)).body.url), {}, 'Pixel A');
  const b = await claim(send, ticketOf((await pair(send, host)).body.url), {}, 'Pixel B');
  const open = await stream(cookieOf(a));
  assert.equal(open.status, 200);

  const removed = await send('DELETE', `/api/devices/${a.body.deviceId}`, page(primary, host));
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body, { ok: true });
  await open.ended;
  assert.equal((await send('GET', '/api/sessions', { cookie: cookieOf(a) })).status, 401);
  const login = await deviceLogin(send, a.body.deviceId, a.body.credential);
  assert.equal(login.status, 401);
  assert.equal(login.body.code, 'device-invalid');
  assert.equal((await send('GET', '/api/sessions', { cookie: cookieOf(b) })).status, 200);
  assert.equal((await send('DELETE', `/api/devices/${a.body.deviceId}`, page(primary, host))).body.code, 'device-unknown');
  assert.equal((await send('DELETE', '/api/devices/not-an-id', page(primary, host))).status, 404);

  // A phone removes itself (「移除此主机」): its cookie is cleared in the same answer.
  const self = await send('DELETE', `/api/devices/${b.body.deviceId}`, page(primary, cookieOf(b)));
  assert.equal(self.status, 200);
  assert.equal(self.headers['set-cookie']?.[0], 'pi_web_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  assert.deepEqual((await send('GET', '/api/devices', { cookie: host })).body.devices, []);
  // A host-key session is unaffected.
  assert.equal((await send('GET', '/api/sessions', { cookie: host })).status, 200);
});

test('rotating the host key revokes every device (A3), also if the old key returns', async t => {
  const root = await stateDir(t);
  const first = await station(t, root);
  const host = await hostLogin(first.send);
  const phone = await claim(first.send, ticketOf((await pair(first.send, host)).body.url));
  await first.close();

  // A restart with the same key keeps the device.
  const second = await station(t, root);
  assert.equal((await second.send('GET', '/api/sessions', { cookie: cookieOf(phone) })).status, 200);
  assert.equal((await deviceLogin(second.send, phone.body.deviceId, phone.body.credential)).status, 200);
  await second.close();

  const rotated = await station(t, root, { key: 'a rotated key' });
  assert.equal((await deviceLogin(rotated.send, phone.body.deviceId, phone.body.credential)).status, 401);
  assert.equal(JSON.parse(await readFile(join(root, 'state', 'devices.json'), 'utf8')).devices.length, 0);
  await rotated.close();
  const back = await station(t, root);
  assert.equal((await deviceLogin(back.send, phone.body.deviceId, phone.body.credential)).status, 401);
});

test('claims and device logins share the per-origin failure limit with the host-key login: 8 in 60 s, then 429 with Retry-After', async t => {
  const root = await stateDir(t);
  const { send, origins } = await station(t, root);
  origins.setRemote({ origin: origins.remoteOrigin(tailnet), login: owner });
  const host = await hostLogin(send);
  origins.setRemote(undefined);
  const ticket = ticketOf((await pair(send, host)).body.url);
  origins.setRemote({ origin: origins.remoteOrigin(tailnet), login: owner });
  for (let i = 0; i < 4; i++) assert.equal((await claim(send, randomBytes(32).toString('base64url'))).status, 401);
  for (let i = 0; i < 4; i++) assert.equal((await deviceLogin(send, '0123456789abcdef', randomBytes(32).toString('base64url'))).status, 401);
  const limited = await claim(send, ticket);
  assert.equal(limited.status, 429);
  assert.equal(limited.body.code, 'rate-limited');
  assert.match(String(limited.headers['retry-after']), /^\d+$/);
  assert.equal((await deviceLogin(send, '0123456789abcdef', 'x'.repeat(43))).status, 429);
  assert.equal((await send('POST', '/api/web-auth', page(primary), { password })).status, 429);
  // Another origin may still try; the limited ticket was not used up.
  const tailnetHost = await hostLogin(send, remote, { host: tailnet, 'tailscale-user-login': owner });
  assert.ok(tailnetHost);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(60_001);
  assert.equal((await claim(send, ticket)).status, 200);
});

test('cookies are per host: a device of one station on the same IP but another port is unknown to the other', async t => {
  const [one, two] = await Promise.all([stateDir(t), stateDir(t)]);
  const a = await station(t, one, { origin: 'http://127.0.0.1:30180' });
  const b = await station(t, two, { origin: 'http://127.0.0.1:30190' });
  const hostA = await hostLogin(a.send, 'http://127.0.0.1:30180');
  const ticket = await pair(a.send, hostA, 'http://127.0.0.1:30180');
  assert.match(ticket.body.url, /^http:\/\/127\.0\.0\.1:30180\/app\/pair#/);
  const secret = ticketOf(ticket.body.url);
  // The ticket is A's alone.
  assert.equal((await claim(b.send, secret)).body.code, 'pairing-invalid');
  // A request naming A's host (port) on B's listener is refused before anything else.
  assert.equal((await claim(b.send, secret, { host: '127.0.0.1:30180' })).status, 403);
  const phone = await claim(a.send, secret);
  assert.equal(phone.status, 200);
  assert.doesNotMatch(String(phone.headers['set-cookie']), /Domain=|Port=/i);
  // The browser or WebView shares a cookie between ports: B does not take A's.
  assert.equal((await b.send('GET', '/api/sessions', { cookie: cookieOf(phone) })).status, 401);
  assert.equal((await deviceLogin(b.send, phone.body.deviceId, phone.body.credential)).status, 401);
  assert.equal((await a.send('GET', '/api/sessions', { cookie: cookieOf(phone) })).status, 200);
});

test('at most 32 devices: a 33rd claim is refused and keeps its ticket', async t => {
  const root = await stateDir(t);
  const { send } = await station(t, root);
  const host = await hostLogin(send);
  for (let i = 0; i < 32; i++) assert.equal((await claim(send, ticketOf((await pair(send, host)).body.url), {}, `phone ${i}`)).status, 200);
  const ticket = ticketOf((await pair(send, host)).body.url);
  const full = await claim(send, ticket, {}, 'one too many');
  assert.equal(full.status, 409);
  assert.equal(full.body.code, 'devices-full');
  const listed = (await send('GET', '/api/devices', { cookie: host })).body.devices;
  assert.equal(listed.length, 32);
  assert.equal((await send('DELETE', `/api/devices/${listed[0].id}`, page(primary, host))).status, 200);
  assert.equal((await claim(send, ticket, {}, 'one too many')).status, 200);
});

test('session file v2: a version 1 file is dropped once (every login ends), then logins persist with their device', async t => {
  const root = await stateDir(t);
  const state = join(root, 'state');
  await mkdir(state, { recursive: true });
  const salt = randomBytes(16);
  const token = randomBytes(32).toString('base64url');
  // A login as dev.25's auth.ts wrote it: bound to this very key, not expired.
  await writeFile(join(state, 'auth-sessions.json'), JSON.stringify({ version: 1, salt: salt.toString('base64'),
    password: scryptSync(password, salt, 32).toString('base64'),
    sessions: [{ token: createHash('sha256').update(token).digest('hex'), expiresAt: Date.now() + 3600_000 }] }), { mode: 0o600 });
  const { send } = await station(t, root);
  assert.equal((await send('GET', '/api/sessions', { cookie: `pi_web_session=${token}` })).status, 401);
  const doc = JSON.parse(await readFile(join(state, 'auth-sessions.json'), 'utf8'));
  assert.equal(doc.version, 2);
  assert.deepEqual(doc.sessions, []);
});

// ---- A host signing its HTTPS itself (dev.31 HTTPS-PHONE): Caddy's internal CA, which no phone trusts. The station reads
// Caddy's root certificate from PF_STATION_HTTPS_CA_URL (Caddy's in-network listener, Caddyfile.linux); the pairing QR
// code carries its SHA-256, and GET /api/devices/ca hands it to the phone app before the ticket leaves the phone.

/** A CA certificate as Caddy's root is (EC P-256, CA:TRUE), and a server certificate (no CA), made with openssl. */
async function certificates(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-devices-ca-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const openssl = (...args: string[]) => execFileSync('openssl', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const make = async (name: string, ext: string) => {
    await writeFile(join(dir, `${name}.ext`), ext);
    openssl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', join(dir, `${name}.key`));
    openssl('req', '-new', '-x509', '-key', join(dir, `${name}.key`), '-subj', `/CN=${name}`, '-days', '30', '-extensions', 'v3',
      '-config', join(dir, `${name}.ext`), '-out', join(dir, `${name}.crt`));
    return readFile(join(dir, `${name}.crt`), 'utf8');
  };
  const ca = await make('ca', '[req]\ndistinguished_name=dn\n[dn]\n[v3]\nbasicConstraints=critical,CA:TRUE,pathlen:1\nkeyUsage=critical,keyCertSign,cRLSign\n');
  const server = await make('server', '[req]\ndistinguished_name=dn\n[dn]\n[v3]\nbasicConstraints=critical,CA:FALSE\nsubjectAltName=IP:203.0.113.10\n');
  return { ca, server };
}

/** Caddy's in-network listener: answers `body` to every path. */
async function caddy(t: TestContext, body: () => string) {
  const server = createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/x-pem-file' }).end(body()); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(done => server.close(() => done())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

const direct = 'https://203.0.113.10:8443';
const pinOf = (pem: string) => createHash('sha256').update(new X509Certificate(pem).raw).digest('base64url');

test('a host signing its HTTPS itself: the QR code carries its CA\'s SHA-256, GET /api/devices/ca hands the CA out without a login', async t => {
  const { ca, server } = await certificates(t);
  let served = ca;
  const root = await stateDir(t);
  const { send, origins } = await station(t, root, { origin: direct, env: { PF_STATION_HTTPS_CA_URL: await caddy(t, () => served) } });
  const host = await hostLogin(send, direct, { host: '203.0.113.10:8443' });
  const reply = await pair(send, host, direct, { host: '203.0.113.10:8443' });
  const match = /^https:\/\/203\.0\.113\.10:8443\/app\/pair#v1\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/.exec(reply.body.url);
  assert.ok(match, reply.body.url);
  assert.equal(match[2], pinOf(ca));
  assert.equal(reply.body.caFingerprint, new X509Certificate(ca).fingerprint256);
  assert.equal(reply.body.caMissing, undefined);

  // The phone: no Origin, no cookie, before it has paired.
  const phone = await send('GET', '/api/devices/ca', { host: '203.0.113.10:8443' });
  assert.equal(phone.status, 200, JSON.stringify(phone.body));
  assert.equal(phone.headers['cache-control'], 'no-store');
  assert.equal(phone.body.ca, ca);
  assert.equal(phone.body.fingerprint, new X509Certificate(ca).fingerprint256);
  // The ticket is claimed as before (the phone sends only the ticket).
  const claimed = await claim(send, match[1], { host: '203.0.113.10:8443' });
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  assert.equal((await send('POST', '/api/devices/ca', { host: '203.0.113.10:8443' })).status, 405);

  // Caddy hands out something that is no CA: nothing pinned, the page says why; the route says so too.
  served = server;
  const broken = await pair(send, host, direct, { host: '203.0.113.10:8443' });
  assert.match(broken.body.url, /#v1\.[A-Za-z0-9_-]{43}$/);
  assert.equal(broken.body.caMissing, true);
  const unavailable = await send('GET', '/api/devices/ca', { host: '203.0.113.10:8443' });
  assert.equal(unavailable.status, 502);
  assert.equal(unavailable.body.code, 'host-ca-unavailable');

  // While 对外访问 is connected the QR code names the ts.net address: a public certificate, no pin, nothing missing.
  served = ca;
  origins.setRemote({ origin: origins.remoteOrigin(tailnet), login: owner });
  const remoteTicket = await pair(send, host, direct, { host: '203.0.113.10:8443' });
  assert.match(remoteTicket.body.url, /^https:\/\/polyforge\.tail1234\.ts\.net\/app\/pair#v1\.[A-Za-z0-9_-]{43}$/);
  assert.equal(remoteTicket.body.caFingerprint, undefined);
  assert.equal(remoteTicket.body.caMissing, undefined);
});

test('no CA of its own: an https host without PF_STATION_HTTPS_CA_URL says so; a plain HTTP host pins nothing and misses nothing', async t => {
  const root = await stateDir(t);
  const https = await station(t, root, { origin: direct });
  const host = await hostLogin(https.send, direct, { host: '203.0.113.10:8443' });
  const reply = await pair(https.send, host, direct, { host: '203.0.113.10:8443' });
  assert.match(reply.body.url, /#v1\.[A-Za-z0-9_-]{43}$/);
  assert.equal(reply.body.caMissing, true);
  const none = await https.send('GET', '/api/devices/ca', { host: '203.0.113.10:8443' });
  assert.equal(none.status, 404);
  assert.equal(none.body.code, 'no-host-ca');
  await https.close();

  const plain = await station(t, await stateDir(t), { env: { PF_STATION_HTTPS_CA_URL: 'http://127.0.0.1:9/' } });
  const local = await pair(plain.send, await hostLogin(plain.send));
  assert.match(local.body.url, /#v1\.[A-Za-z0-9_-]{43}$/);
  assert.equal(local.body.caFingerprint, undefined);
  assert.equal(local.body.caMissing, undefined);
});

test('PF_STATION_HTTPS_CA_URL must be an http(s) URL', async t => {
  const root = await stateDir(t);
  const base = { PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: direct, PF_STATION_WORKSPACE: join(root, 'work'), PF_STATION_STATE: join(root, 'state') };
  assert.throws(() => readConfig({ ...base, PF_STATION_HTTPS_CA_URL: 'file:///data/caddy/pki/authorities/local/root.crt' }), /PF_STATION_HTTPS_CA_URL/);
  assert.equal(readConfig({ ...base, PF_STATION_HTTPS_CA_URL: 'http://caddy:8079/' }).httpsCa?.href, 'http://caddy:8079/');
  assert.equal(readConfig(base).httpsCa, undefined);
});
