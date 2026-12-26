// carries: packages/identity/src/origins.ts packages/identity/src/auth.ts apps/station/src/station.ts packages/settings/src/config.ts packages/hub/src/projects.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Adapter } from '@polyforge/session/service';
import { readConfig } from '@polyforge/settings/service';
import { createOrigins } from '../../src/faces/accounts.ts';
import { createStation } from '../../src/station.ts';
import { layoutBlock, LayoutClose, LayoutOpen, ManagedClose, ManagedOpen } from '@polyforge/workspace';
import { registeredFolders } from '../fixtures/workspaces.ts';

const password = 'origins-fixture';
const tailnet = 'polyforge.tail1234.ts.net';
const primary = `https://${tailnet}`;
const loopback = 'http://127.0.0.1:30143';
const adapter: Adapter = { available: async () => true, async start() { throw new Error('No agent in these tests.'); } };

/** Only the headers the origin checks read. */
const incoming = (headers: Record<string, string | string[]>) => ({
  headersDistinct: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, [value].flat()])),
}) as unknown as IncomingMessage;

test('match: exact Host only; a native station answers its loopback address beside the primary', () => {
  const source = createOrigins(new URL(loopback));
  assert.equal(source.match(incoming({ host: '127.0.0.1:30143' }))?.origin.origin, loopback);
  for (const host of [tailnet, '127.0.0.1', 'localhost:30143', 'polyforge', '100.64.0.1']) assert.equal(source.match(incoming({ host })), undefined, host);
  assert.equal(source.match(incoming({ host: ['127.0.0.1:30143', '127.0.0.1:30143'] })), undefined);
  assert.equal(source.match(incoming({})), undefined);

  const native = createOrigins(new URL(primary), { native: { local: new URL(loopback), localPreview: new URL('http://127.0.0.1:30144') } });
  assert.equal(native.match(incoming({ host: tailnet.toUpperCase() }))?.origin.origin, primary);
  assert.equal(native.match(incoming({ host: '127.0.0.1:30143' }))?.origin.origin, loopback);
  assert.equal(native.match(incoming({ host: '127.0.0.1:30144' }))?.previewOf?.origin, loopback);
  for (const host of ['polyforge', `${tailnet}:443`, `${tailnet}.`, '100.64.0.1', 'localhost:30143']) assert.equal(native.match(incoming({ host })), undefined, host);
});

type Reply = { status: number; headers: IncomingMessage['headers']; body: Record<string, any> };

async function station(t: TestContext, registered: string[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'pf-origins-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work');
  await mkdir(workspace);
  // A native station's two host origins: the ts.net name and its own loopback address.
  const config = { ...readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: primary, PF_STATION_STATE: join(root, 'state'),
    PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'absent-pf') }),
  ...(registered.length ? { pfCalls: await registeredFolders(root, registered) } : {}),
  native: { local: new URL(loopback), localPreview: new URL('http://127.0.0.1:30144'), installRoot: join(root, 'install'),
    release: { version: '0.3.0', minClient: '0.3.0' } } };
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
  return { send };
}

const local = { host: '127.0.0.1:30143', origin: loopback };
const phone = { host: tailnet, origin: primary };
const cookieOf = (reply: Reply) => String(reply.headers['set-cookie']).split(';', 1)[0];

test('each host origin logs in by itself, with its own cookie flags: Secure on the https ts.net name only', async t => {
  const { send } = await station(t);
  const there = await send('POST', '/api/web-auth', phone, { password });
  assert.equal(there.status, 200);
  assert.match(String(there.headers['set-cookie']), /HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+; Secure$/);
  const here = await send('POST', '/api/web-auth', local, { password });
  assert.equal(here.status, 200);
  assert.match(String(here.headers['set-cookie']), /HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+$/);
  const phoneCookie = cookieOf(there);
  assert.deepEqual((await send('GET', '/api/web-auth', { ...phone, cookie: phoneCookie })).body, { enabled: true, authenticated: true });
  assert.equal((await send('GET', '/api/sessions', { ...phone, cookie: phoneCookie })).status, 200);
  assert.equal((await send('GET', '/api/sessions', { ...local, cookie: cookieOf(here) })).status, 200);
  const out = await send('DELETE', '/api/web-auth', { ...phone, cookie: phoneCookie });
  assert.match(String(out.headers['set-cookie']), /Max-Age=0; Secure$/);
  assert.equal((await send('GET', '/api/sessions', { ...phone, cookie: phoneCookie })).status, 401);
  assert.equal((await send('GET', '/api/sessions', { ...local, cookie: cookieOf(here) })).status, 200);
  const other = await send('GET', '/api/web-auth', { host: 'polyforge-1.tail1234.ts.net', origin: 'https://polyforge-1.tail1234.ts.net' });
  assert.equal(other.status, 403);
  assert.equal(other.body.error, '请求的 Host 地址不属于此主机。');
});

test('login failures count per origin: guessing on the tailnet never locks the local page out', async t => {
  const { send } = await station(t);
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
  const { send } = await station(t);
  const cookie = cookieOf(await send('POST', '/api/web-auth', phone, { password }));
  const localCookie = cookieOf(await send('POST', '/api/web-auth', local, { password }));
  const writes: [string, unknown][] = [
    ['/api/settings/projects', { action: 'create', profile: 'default', name: 'x' }],
    ['/api/settings/config', { kind: 'cell-remove', id: 'second' }],
  ];
  for (const [path, body] of writes) {
    // A ts.net page writing to 127.0.0.1, and a local page writing to the ts.net name.
    for (const headers of [{ ...local, origin: primary, cookie: localCookie }, { ...phone, origin: loopback, cookie }]) {
      const crossed = await send('POST', path, headers, body);
      assert.equal(crossed.status, 403, path);
      assert.equal(crossed.body.error, '请求来源不被允许。', path);
    }
    // Without Origin (a native client) the route's explicit check refuses it.
    const { origin: _, ...bare } = phone;
    assert.equal((await send('POST', path, { ...bare, cookie }, body)).status, 403, path);
    const own = await send('POST', path, { ...phone, cookie }, body);
    assert.notEqual(own.status, 403, `${path}: ${JSON.stringify(own.body)}`);
  }
  // Reads: a cross-site fetch from either origin stays refused.
  assert.equal((await send('GET', '/api/sessions', { ...phone, cookie, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await send('GET', '/api/sessions', { ...phone, cookie, 'sec-fetch-site': 'same-origin' })).status, 200);
});

test('a start refreshes the notes of every registered workspace', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-notes-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const warned = t.mock.method(console, 'warn', () => {});
  const notes = (section: string) => `${ManagedOpen}\n${section}${ManagedClose}\n\nmine\n`;
  const outdated = notes(`${LayoutOpen}\nold\n${LayoutClose}\n`);
  const broken = `${ManagedOpen}\n${LayoutOpen}\nno end\n`;
  const folders = { broken, first: outdated, second: outdated };
  for (const [name, text] of Object.entries(folders)) {
    await mkdir(join(root, name));
    await writeFile(join(root, name, 'AGENTS.md'), text);
  }
  const { send } = await station(t, Object.keys(folders).map(name => join(root, name)));
  const read = (name: string) => readFile(join(root, name, 'AGENTS.md'), 'utf8');
  assert.deepEqual([await read('broken'), await read('first'), await read('second')], [broken, notes(layoutBlock()), notes(layoutBlock())]);
  assert.deepEqual(warned.mock.calls.map(call => String(call.arguments[0])).filter(line => line.includes(root)).map(line => line.includes(join(root, 'broken'))), [true]);
  assert.equal((await send('GET', '/', { host: tailnet })).status < 500, true);
});
