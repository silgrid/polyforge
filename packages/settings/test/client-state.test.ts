// carries: packages/settings/src/client-state.ts, packages/settings/src/state-file.ts, apps/workstation/service/station.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Adapter } from '../../../apps/workstation/service/adapters/types.ts';
import { readConfig } from '../src/config.ts';
import { createStation } from '../../../apps/workstation/service/station.ts';

const password = 'fixture only';
const path = '/api/client-state';
const idle: Adapter = { available: async () => false, start: async () => { throw new Error('No runtime in this test.'); } };
type Reply = { status: number; body: Record<string, any> };

async function directories(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-client-state-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work');
  const state = join(root, 'state');
  await mkdir(workspace);
  return { workspace, state, file: join(state, 'client-state.json') };
}

async function serve(t: TestContext, { workspace, state }: { workspace: string; state: string }, origin = 'https://station.test') {
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_STATE: state, PF_STATION_WORKSPACE: workspace });
  const station = createStation(config, { pi: idle, claude: idle });
  station.server.listen(0, '127.0.0.1');
  await once(station.server, 'listening');
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await station.close(); } };
  t.after(close);
  const port = (station.server.address() as AddressInfo).port;
  const host = new URL(origin).host;
  let cookie = '';
  const send = (target: string, { method = 'GET', body, headers = {} }: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    new Promise<Reply>((resolve, reject) => {
      const text = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
      const req = request({ hostname: '127.0.0.1', port, path: target, method, headers: {
        host, origin, 'sec-fetch-site': 'same-origin', ...(cookie ? { cookie } : {}),
        ...(text === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) }), ...headers,
      } }, res => {
        let data = '';
        cookie = res.headers['set-cookie']?.[0].split(';')[0] ?? cookie;
        res.setEncoding('utf8').on('data', chunk => { data += chunk; });
        res.on('error', reject);
        res.on('end', () => {
          try { resolve({ status: res.statusCode!, body: JSON.parse(data) }); }
          catch (error) { reject(error); }
        });
      });
      req.on('error', reject);
      req.end(text);
    });
  const login = async () => assert.equal((await send('/api/web-auth', { method: 'POST', body: { password } })).status, 200);
  const patch = (body: unknown, headers?: Record<string, string>) => send(path, { method: 'PATCH', body, headers });
  return { send, login, patch, close };
}

const deep = (levels: number): unknown => levels ? [deep(levels - 1)] : 'leaf';

test('client state requires login, merges by key, and survives a service restart', async t => {
  const dirs = await directories(t);
  const first = await serve(t, dirs);
  assert.equal((await first.send(path)).status, 401);
  assert.equal((await first.patch({ theme: 'dark' })).status, 401);
  await first.login();
  assert.deepEqual(await first.send(path), { status: 200, body: { state: {} } });

  const layout = { tree: { kind: 'pane', id: 0, tabs: ['a', 'b'], active: 'b' }, selected: 0, nextId: 1 };
  assert.deepEqual(await first.patch({ theme: 'dark', paneLayout: layout }), { status: 200, body: { state: { theme: 'dark', paneLayout: layout } } });
  // Another window changes other keys; the keys it does not send stay as saved.
  assert.deepEqual((await first.patch({ chatFontSize: '18', theme: 'light' })).body.state, { theme: 'light', paneLayout: layout, chatFontSize: '18' });
  assert.deepEqual((await first.patch({ theme: null, compact: true })).body.state, { paneLayout: layout, chatFontSize: '18', compact: true });
  // Windows writing at the same time each keep their own keys; the last write of one key wins.
  const writes = await Promise.all(Array.from({ length: 24 }, (_, index) => first.patch({ [`window${index % 12}`]: index })));
  assert.ok(writes.every(reply => reply.status === 200));
  const saved = (await first.send(path)).body.state;
  assert.deepEqual(Object.keys(saved).sort(), ['chatFontSize', 'compact', 'paneLayout', ...Array.from({ length: 12 }, (_, i) => `window${i}`)].sort());
  for (let index = 0; index < 12; index++) assert.equal(saved[`window${index}`], index + 12);

  assert.deepEqual(JSON.parse(await readFile(dirs.file, 'utf8')), saved);
  assert.equal((await stat(dirs.file)).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(dirs.state)).filter(name => name.includes('client-state')), ['client-state.json']);

  await first.close();
  const second = await serve(t, dirs);
  await second.login();
  assert.deepEqual((await second.send(path)).body.state, saved);
});

test('client state writes go through same-origin and write admission checks', async t => {
  const dirs = await directories(t);
  const maintenanceOrigin = 'http://127.0.0.1:30143';
  const app = await serve(t, dirs, maintenanceOrigin);
  await app.login();
  assert.equal((await app.patch({ theme: 'dark' })).status, 200);
  assert.equal((await app.patch({ theme: 'light' }, { origin: 'https://elsewhere.test' })).status, 403);
  assert.equal((await app.patch({ theme: 'light' }, { 'sec-fetch-site': 'cross-site' })).status, 403);
  const entered = await app.send('/api/workstation/maintenance', { method: 'POST', body: { action: 'enter' } });
  assert.deepEqual(entered, { status: 200, body: { maintenance: true } });
  const refused = await app.patch({ theme: 'light' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.accepted, false);
  assert.deepEqual((await app.send(path)).body.state, { theme: 'dark' });
  await app.send('/api/workstation/maintenance', { method: 'POST', body: { action: 'leave' } });
  assert.equal((await app.patch({ theme: 'light' })).status, 200);
});

test('client state rejects invalid keys, values and sizes without touching the file', async t => {
  const dirs = await directories(t);
  const app = await serve(t, dirs);
  await app.login();
  assert.equal((await app.patch({ theme: 'dark' })).status, 200);
  const before = await readFile(dirs.file, 'utf8');
  for (const [body, status] of [
    [{}, 400],
    [[], 400],
    ['"theme"', 400],
    ['{"__proto__":1}', 400],
    [{ '1theme': 'dark' }, 400],
    [{ 'two words': 1 }, 400],
    [{ [`k${'x'.repeat(64)}`]: 1 }, 400],
    [{ theme: 'light', layout: deep(17) }, 400],
    [{ theme: 'light', big: 'x'.repeat(64 * 1024) }, 413],
    [{ theme: 'light', huge: 'x'.repeat(130 * 1024) }, 413],
    [Object.fromEntries(Array.from({ length: 64 }, (_, index) => [`key${index}`, index])), 413],
  ] as const) {
    const reply = await app.patch(body);
    assert.equal(reply.status, status, JSON.stringify(body).slice(0, 80));
    assert.equal(typeof reply.body.error, 'string');
  }
  assert.equal((await app.patch({ theme: 'light', layout: deep(16) })).status, 200);
  assert.equal((await app.patch({ theme: 'dark', layout: null })).status, 200);
  assert.equal(await readFile(dirs.file, 'utf8'), before);
  assert.equal((await app.send(`${path}?all=1`)).status, 400);
  for (const method of ['POST', 'PUT', 'DELETE']) assert.equal((await app.send(path, { method, body: { theme: 'dark' } })).status, 405);
  assert.equal((await app.send(path, { method: 'PATCH', body: { theme: 'dark' }, headers: { 'content-type': 'text/plain' } })).status, 415);
});

test('a damaged file is read entry by entry and moved aside, not overwritten, by the next write', async t => {
  const dirs = await directories(t);
  const app = await serve(t, dirs);
  await app.login();
  const damaged = async () => (await readdir(dirs.state)).filter(name => name.startsWith('client-state.json.damaged-')).sort();

  await writeFile(dirs.file, '{"theme":"dark",');
  assert.deepEqual(await app.send(path), { status: 200, body: { state: {} } });
  assert.equal(await readFile(dirs.file, 'utf8'), '{"theme":"dark",');
  assert.deepEqual(await damaged(), []);
  assert.deepEqual((await app.patch({ compact: true })).body.state, { compact: true });
  const [unreadable] = await damaged();
  assert.equal(await readFile(join(dirs.state, unreadable), 'utf8'), '{"theme":"dark",');
  assert.deepEqual(JSON.parse(await readFile(dirs.file, 'utf8')), { compact: true });

  // Valid entries survive; the invalid ones stay only in the moved-aside copy.
  const partly = JSON.stringify({ theme: 'dark', 'bad key': 1, chatFontSize: '18', layout: deep(17) });
  await writeFile(dirs.file, partly);
  assert.deepEqual((await app.send(path)).body.state, { theme: 'dark', chatFontSize: '18' });
  assert.deepEqual((await app.patch({ compact: false })).body.state, { theme: 'dark', chatFontSize: '18', compact: false });
  const copies = await damaged();
  assert.equal(copies.length, 2);
  const kept = await Promise.all(copies.map(name => readFile(join(dirs.state, name), 'utf8')));
  assert.ok(kept.includes(partly));

  await writeFile(dirs.file, JSON.stringify({ theme: 'x'.repeat(300 * 1024) }));
  assert.deepEqual((await app.send(path)).body.state, {});
  assert.equal((await app.patch({ theme: 'light' })).status, 200);
  assert.equal((await damaged()).length, 3);

  // Something that is not a regular file is left alone and reported.
  await rm(dirs.file);
  await mkdir(dirs.file);
  assert.equal((await app.send(path)).status, 503);
  assert.equal((await app.patch({ theme: 'dark' })).status, 503);
  assert.ok((await stat(dirs.file)).isDirectory());
});

test('a failed write leaves the previous file whole and no temporary file behind', async t => {
  const dirs = await directories(t);
  const app = await serve(t, dirs);
  await app.login();
  assert.equal((await app.patch({ theme: 'dark', compact: true })).status, 200);
  const before = await readFile(dirs.file, 'utf8');
  const targets: string[] = [];
  const rename = fs.renameSync;
  const intercept = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === dirs.file) {
      targets.push(String(from));
      throw Object.assign(new Error('injected rename failure'), { code: 'EIO' });
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    const failed = await app.patch({ theme: 'light' });
    assert.equal(failed.status, 503);
  } finally {
    intercept.mock.restore();
    syncBuiltinESMExports();
  }
  // The new content was written to a separate file in the state directory, never into the target.
  assert.equal(targets.length, 1);
  assert.match(targets[0], /\/\.client-state\.json\.[0-9a-f-]{36}$/);
  assert.equal(await readFile(dirs.file, 'utf8'), before);
  assert.deepEqual((await readdir(dirs.state)).filter(name => name.includes('client-state')), ['client-state.json']);
  assert.deepEqual((await app.send(path)).body.state, { theme: 'dark', compact: true });
});
