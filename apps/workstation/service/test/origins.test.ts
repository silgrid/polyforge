// carries: apps/workstation/service/origins.ts apps/workstation/service/auth.ts apps/workstation/service/station.ts apps/workstation/service/config.ts apps/workstation/service/host-update.ts apps/workstation/service/host-aihub.ts apps/workstation/service/projects.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { request } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Adapter } from '../adapters/types.ts';
import { readConfig } from '../config.ts';
import { createOrigins, remoteRefusal, remoteRefused } from '../origins.ts';
import { createStation } from '../station.ts';

const password = 'origins-fixture';
const primary = 'http://127.0.0.1:30143';
const tailnet = 'polyforge.tail1234.ts.net';
const remote = `https://${tailnet}`;
const owner = 'owner@example.com';
const adapter: Adapter = { available: async () => true, async start() { throw new Error('No agent in these tests.'); } };

/** Only the headers the origin checks read. */
const incoming = (headers: Record<string, string | string[]>) => ({
  headersDistinct: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, [value].flat()])),
}) as unknown as IncomingMessage;

test('the remote origin is an https FQDN without port, path or IP, never the primary host; PF_STATION_TAILSCALE_SERVE=http makes it http', async t => {
  const origins = createOrigins(new URL(primary));
  assert.equal(origins.remoteOrigin(`${tailnet}.`).href, `${remote}/`);
  assert.equal(origins.remoteOrigin('PolyForge.Tail1234.TS.net').origin, remote);
  for (const name of ['polyforge', '100.64.0.1', '[fd7a:115c:a1e0::1]', 'fd7a::1', `${tailnet}:8443`, `${tailnet}/app`,
    `user@${tailnet}`, `${tailnet}?x`, '', '127.0.0.1:30143', '-bad.ts.net', 'a..b']) {
    assert.throws(() => origins.remoteOrigin(name), TypeError, name);
  }
  for (const origin of [`http://${tailnet}`, `${remote}:8443`, `${remote}/app`, `https://u:p@${tailnet}`, 'https://100.64.0.1']) {
    assert.throws(() => origins.setRemote({ origin: new URL(origin) }), TypeError, origin);
  }
  for (const login of ['', 'a\nb', 'x'.repeat(513), 7]) {
    assert.throws(() => origins.setRemote({ origin: new URL(remote), login: login as string }), TypeError);
  }
  assert.equal(origins.remote, undefined);
  // The primary's host is never a second origin.
  assert.throws(() => createOrigins(new URL('https://station.test')).remoteOrigin('station.test'), TypeError);

  const e2e = createOrigins(new URL(primary), { remoteHttp: true });
  assert.equal(e2e.remoteOrigin(`${tailnet}.`).origin, `http://${tailnet}`);
  assert.throws(() => e2e.setRemote({ origin: new URL(remote) }), TypeError);
  const dir = await mkdtemp(join(tmpdir(), 'pf-origins-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: primary, PF_STATION_STATE: join(dir, 'state'), PF_STATION_WORKSPACE: dir };
  assert.equal(readConfig(env).remoteHttp, false);
  assert.equal(readConfig({ ...env, PF_STATION_TAILSCALE_SERVE: 'http' }).remoteHttp, true);
  assert.equal(readConfig({ ...env, PF_STATION_TAILSCALE_SERVE: 'https' }).remoteHttp, false);
});

test('match: exact Host only, the remote one only while it is set; D2 lets only the host login through on the remote origin', () => {
  const origins = createOrigins(new URL(primary));
  assert.equal(origins.match(incoming({ host: '127.0.0.1:30143' }))?.origin.origin, primary);
  assert.equal(origins.match(incoming({ host: '127.0.0.1:30143' }))?.remote, undefined);
  for (const host of [tailnet, '127.0.0.1', 'localhost:30143', 'polyforge', '100.64.0.1']) assert.equal(origins.match(incoming({ host })), undefined, host);
  assert.equal(origins.match(incoming({ host: ['127.0.0.1:30143', '127.0.0.1:30143'] })), undefined);
  assert.equal(origins.match(incoming({})), undefined);

  origins.setRemote({ origin: origins.remoteOrigin(tailnet), login: owner });
  const matched = origins.match(incoming({ host: tailnet.toUpperCase() }));
  assert.equal(matched?.origin.origin, remote);
  assert.equal(matched?.remote?.origin.href, `${remote}/`);
  assert.equal(matched?.remote?.login, owner);
  assert.equal(matched?.remote?.allowAllMembers, undefined);
  for (const host of ['polyforge', `${tailnet}:443`, `${tailnet}.`, '100.64.0.1']) assert.equal(origins.match(incoming({ host })), undefined, host);

  const gate = (headers: Record<string, string | string[]>) => remoteRefusal(incoming(headers), origins.match(incoming({ host: tailnet, ...headers }))!);
  assert.equal(gate({ 'tailscale-user-login': owner }), undefined);
  assert.equal(gate({ 'tailscale-user-login': 'guest@example.com' }), remoteRefused);
  assert.equal(gate({ 'tailscale-user-login': owner.toUpperCase() }), remoteRefused);
  assert.equal(gate({}), remoteRefused);
  assert.equal(gate({ 'tailscale-user-login': [owner, owner] }), remoteRefused);
  // The primary origin never reads the header, forged or not.
  assert.equal(remoteRefusal(incoming({ 'tailscale-user-login': 'guest@example.com' }), origins.match(incoming({ host: '127.0.0.1:30143' }))!), undefined);

  origins.setRemote({ origin: origins.remoteOrigin(tailnet), login: owner, allowAllMembers: true });
  assert.equal(gate({ 'tailscale-user-login': 'guest@example.com' }), undefined);
  assert.equal(gate({}), undefined);
  // Without a login and without the widening, nobody passes.
  origins.setRemote({ origin: origins.remoteOrigin(tailnet) });
  assert.equal(gate({ 'tailscale-user-login': owner }), remoteRefused);

  // The refusal names the page as 设置 does since polyforge#314: no 常规 group (UI-COPY).
  assert.ok(remoteRefused.includes('「设置 › 主机 › 对外访问」') && !remoteRefused.includes('常规'), remoteRefused);

  origins.setRemote(undefined);
  assert.equal(origins.remote, undefined);
  assert.equal(origins.match(incoming({ host: tailnet })), undefined);
});

type Reply = { status: number; headers: IncomingMessage['headers']; body: Record<string, any> };

async function station(t: TestContext, env: Record<string, string> = {}, { address }: { address?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-origins-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work');
  await mkdir(workspace);
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: primary, PF_STATION_STATE: join(root, 'state'),
    PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'absent-pf'), ...env });
  // No Bundle bootstrap: the host update and the built-in AIHub answer 409 once their Origin check passed.
  config.bootstrap = join(root, 'absent-bundle.mjs');
  if (address) {
    // A Bundle host whose 对外访问 was connected at `address` (station.json) and whose launcher is restarting tailscaled.
    config.bootstrap = join(root, 'bundle.mjs');
    await writeFile(config.bootstrap, '// fake bootstrap\n');
    await mkdir(join(root, 'state', 'tailscale'), { recursive: true, mode: 0o700 });
    await mkdir(join(root, 'state', 'components'), { recursive: true, mode: 0o700 });
    await writeFile(join(root, 'state', 'tailscale', 'station.json'), JSON.stringify({ allowTailnet: false, login: owner, address }), { mode: 0o600 });
    const control = createSocketServer(socket => socket.once('data', chunk => {
      const asked = JSON.parse(String(chunk));
      socket.end(`${JSON.stringify(asked.command === 'tailscale' ? { value: { enabled: true, state: 'starting' } } : { error: 'invalid-command' })}\n`);
    }));
    control.listen(join(root, 'state', 'components', 'control.sock'));
    await once(control, 'listening');
    t.after(() => { control.close(); });
  }
  const served = createStation(config, { pi: adapter, claude: adapter });
  served.server.listen(0, '127.0.0.1');
  t.after(() => served.close());
  await once(served.server, 'listening');
  const { port } = served.server.address() as AddressInfo;
  const send = (method: string, path: string, headers: Record<string, string | string[]>, body?: unknown) => new Promise<Reply>((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port, method, path,
      headers: { ...(data !== undefined && { 'content-type': 'application/json' }), ...headers } }, res => {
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
  return { origins: served.origins, send };
}

const local = { host: '127.0.0.1:30143', origin: primary };
const phone = { host: tailnet, origin: remote, 'tailscale-user-login': owner };
const cookieOf = (reply: Reply) => String(reply.headers['set-cookie']).split(';', 1)[0];

test('a remote origin set at run time is answered beside the primary, each with its own cookie flags, and refused again once cleared', async t => {
  const { origins, send } = await station(t);
  assert.deepEqual((await send('GET', '/api/web-auth', phone)).body, { error: '请求的 Host 地址不属于此主机。' });

  origins.setRemote({ origin: origins.remoteOrigin(`${tailnet}.`), login: owner });
  const there = await send('POST', '/api/web-auth', phone, { password });
  assert.equal(there.status, 200);
  assert.match(String(there.headers['set-cookie']), /HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+; Secure$/);
  const here = await send('POST', '/api/web-auth', local, { password });
  assert.equal(here.status, 200);
  assert.match(String(here.headers['set-cookie']), /HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+$/);
  const remoteCookie = cookieOf(there);
  assert.deepEqual((await send('GET', '/api/web-auth', { ...phone, cookie: remoteCookie })).body, { enabled: true, authenticated: true });
  assert.equal((await send('GET', '/api/sessions', { ...phone, cookie: remoteCookie })).status, 200);
  assert.equal((await send('GET', '/api/sessions', { ...local, cookie: cookieOf(here) })).status, 200);
  const out = await send('DELETE', '/api/web-auth', { ...phone, cookie: remoteCookie });
  assert.match(String(out.headers['set-cookie']), /Max-Age=0; Secure$/);
  assert.equal((await send('GET', '/api/sessions', { ...phone, cookie: remoteCookie })).status, 401);

  const again = cookieOf(await send('POST', '/api/web-auth', phone, { password }));
  origins.setRemote(undefined);
  const gone = await send('GET', '/api/sessions', { ...phone, cookie: again });
  assert.equal(gone.status, 403);
  assert.equal(gone.body.error, '请求的 Host 地址不属于此主机。');
  assert.equal((await send('GET', '/api/sessions', { ...local, cookie: cookieOf(here) })).status, 200);
  // Another tailnet name replaces the first one.
  origins.setRemote({ origin: origins.remoteOrigin('polyforge-1.tail1234.ts.net'), login: owner });
  assert.equal((await send('GET', '/api/web-auth', phone)).status, 403);
  assert.equal((await send('GET', '/api/web-auth', { ...phone, host: 'polyforge-1.tail1234.ts.net', origin: 'https://polyforge-1.tail1234.ts.net' })).status, 200);
});

test('D2: on the remote origin only the host login passes, before any login; allowAllMembers widens it; the primary never reads the header', async t => {
  const { origins, send } = await station(t);
  origins.setRemote({ origin: origins.remoteOrigin(tailnet), login: owner });
  const cookie = cookieOf(await send('POST', '/api/web-auth', phone, { password }));
  const logins: Record<string, string | string[]>[] = [{ 'tailscale-user-login': 'guest@example.com' }, {},
    { 'tailscale-user-login': [owner, 'guest@example.com'] }];
  for (const login of logins) {
    const { 'tailscale-user-login': _, ...rest } = phone;
    for (const [method, path, body] of [['GET', '/api/web-auth'], ['POST', '/api/web-auth', { password }], ['GET', '/api/sessions'], ['GET', '/app/']] as const) {
      const reply = await send(method, path, { ...rest, ...login, cookie }, body);
      assert.equal(reply.status, 403, `${method} ${path} ${JSON.stringify(login)}`);
      assert.equal(reply.body.error, remoteRefused);
      assert.equal(reply.headers['set-cookie'], undefined);
    }
  }
  assert.equal((await send('GET', '/api/sessions', { ...phone, cookie })).status, 200);
  // A forged header on the primary origin changes nothing.
  assert.equal((await send('POST', '/api/web-auth', { ...local, 'tailscale-user-login': 'guest@example.com' }, { password })).status, 200);

  origins.setRemote({ origin: origins.remoteOrigin(tailnet), login: owner, allowAllMembers: true });
  assert.equal((await send('POST', '/api/web-auth', { ...phone, 'tailscale-user-login': 'guest@example.com' }, { password })).status, 200);
  origins.setRemote({ origin: origins.remoteOrigin(tailnet) });
  assert.equal((await send('GET', '/api/web-auth', phone)).body.error, remoteRefused);
});

test('login failures count per origin: guessing on the tailnet never locks the local page out', async t => {
  const { origins, send } = await station(t);
  origins.setRemote({ origin: origins.remoteOrigin(tailnet), login: owner });
  for (let i = 0; i < 8; i++) assert.equal((await send('POST', '/api/web-auth', phone, { password: `guess-${i}` })).status, 401);
  const locked = await send('POST', '/api/web-auth', phone, { password });
  assert.equal(locked.status, 429);
  const retry = Number(locked.headers['retry-after']);
  assert.ok(retry >= 1 && retry <= 60, String(retry));
  assert.equal((await send('POST', '/api/web-auth', local, { password: 'wrong' })).status, 401);
  assert.equal((await send('POST', '/api/web-auth', local, { password })).status, 200);
  assert.equal((await send('POST', '/api/web-auth', phone, { password })).status, 429);
  // The local page has its own window, which locks after its own 8 failures.
  for (let i = 0; i < 8; i++) await send('POST', '/api/web-auth', local, { password: `guess-${i}` });
  assert.equal((await send('POST', '/api/web-auth', local, { password })).status, 429);
});

test('every explicit Origin check compares with the origin the Host matched; cross pairings are refused', async t => {
  const { origins, send } = await station(t);
  origins.setRemote({ origin: origins.remoteOrigin(tailnet), login: owner });
  const cookie = cookieOf(await send('POST', '/api/web-auth', phone, { password }));
  const localCookie = cookieOf(await send('POST', '/api/web-auth', local, { password }));
  const writes: [string, unknown][] = [
    ['/api/workstation/maintenance', { action: 'enter' }],
    ['/api/host/update', { version: '0.3.0' }],
    ['/api/host/aihub', { action: 'start' }],
    ['/api/settings/projects', { action: 'create', profile: 'default', name: 'x' }],
    ['/api/settings/config', { kind: 'cell-remove', id: 'second' }],
  ];
  for (const [path, body] of writes) {
    // A ts.net page writing to 127.0.0.1, and a local page writing to the ts.net name.
    for (const headers of [{ ...local, origin: remote, cookie: localCookie }, { ...phone, origin: primary, cookie }]) {
      const crossed = await send('POST', path, headers, body);
      assert.equal(crossed.status, 403, path);
      assert.equal(crossed.body.error, '请求来源不被允许。', path);
    }
    // Without Origin (a native client) the route's explicit check refuses it.
    const { origin: _, ...bare } = phone;
    assert.equal((await send('POST', path, { ...bare, cookie }, body)).status, 403, path);
    const own = await send('POST', path, { ...phone, cookie }, body);
    assert.notEqual(own.status, 403, `${path}: ${JSON.stringify(own.body)}`);
    // The lease the remote page took would hold every later write at 409, before its route's own check.
    if (path === '/api/workstation/maintenance') {
      assert.deepEqual(own.body, { maintenance: true });
      assert.deepEqual((await send('POST', path, { ...phone, cookie }, { action: 'leave' })).body, { maintenance: false });
    }
  }
  assert.equal((await send('POST', '/api/host/update', { ...phone, cookie }, { version: '0.3.0' })).body.error, '此主机不由 Bundle 引导程序运行，不能在应用内更新。');
  assert.equal((await send('POST', '/api/host/aihub', { ...phone, cookie }, { action: 'start' })).body.code, 'not-supervised');
  // Reads: a cross-site fetch from either origin stays refused.
  assert.equal((await send('GET', '/api/sessions', { ...phone, cookie, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await send('GET', '/api/sessions', { ...phone, cookie, 'sec-fetch-site': 'same-origin' })).status, 200);
});

test('PF_STATION_TAILSCALE_SERVE=http: the e2e remote origin is plain http and its cookie has no Secure', async t => {
  const { origins, send } = await station(t, { PF_STATION_TAILSCALE_SERVE: 'http' });
  origins.setRemote({ origin: origins.remoteOrigin(`${tailnet}.`), login: owner });
  const reply = await send('POST', '/api/web-auth', { ...phone, origin: `http://${tailnet}` }, { password });
  assert.equal(reply.status, 200);
  assert.doesNotMatch(String(reply.headers['set-cookie']), /Secure/);
  assert.equal((await send('POST', '/api/web-auth', phone, { password })).status, 403);
});

// REL1 (B3, main-session decision): a phone reads 403 as 「account mismatch」 (D2), so while 对外访问 reconnects — tailscaled
// restarting with a Bundle switch, the new station not having read it yet — its last connected name gets 503 with
// Retry-After; any other Host and a real D2 mismatch stay 403.
test('the last connected tailnet name answers 503 with Retry-After while tailscaled is not ready; other Hosts stay 403', async t => {
  const { send } = await station(t, {}, { address: remote });
  for (const [method, body] of [['GET', undefined], ['POST', { password }]] as const) {
    const waiting = await send(method, '/api/web-auth', phone, body);
    assert.equal(waiting.status, 503, `${method} ${JSON.stringify(waiting.body)}`);
    assert.match(String(waiting.headers['retry-after']), /^[1-9]\d*$/);
    assert.equal(waiting.body.code, 'remote-reconnecting');
    assert.match(waiting.body.error, /Tailscale/);
    if (method === 'POST') assert.equal(waiting.body.outcome, 'refused', 'nothing was written');
  }
  const other = await send('GET', '/api/web-auth', { ...phone, host: 'other.tail1234.ts.net', origin: 'https://other.tail1234.ts.net' });
  assert.equal(other.status, 403);
  assert.equal(other.body.error, '请求的 Host 地址不属于此主机。');
  assert.equal((await send('GET', '/api/web-auth', local)).status, 200);
  // Once connected the name is matched and D2 decides as before (the D2 test above).
});
