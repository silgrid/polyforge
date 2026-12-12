// carries: packages/files/src/files.ts apps/workstation/service/station.ts
// GET/HEAD /api/sessions/<id>/file-download?path=<relative>: the files panel's 「下载」 (files.ts sendSessionFile). One
// regular file under the session's working directory, streamed with its UTF-8 name, length, validators and single
// byte ranges; behind the host login, never a directory, a symlink, a special file or a path outside the directory.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { Agent, request } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Adapter } from '../../../apps/workstation/service/adapters/types.ts';
import { readConfig } from '../../../apps/workstation/service/config.ts';
import { createStation } from '../../../apps/workstation/service/station.ts';

const password = 'fixture only';
const origin = 'https://station.test';
const linux = { timeout: 30_000, skip: process.platform !== 'linux' };
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** No session in these tests runs: the adapter only has to exist. */
const idle: Adapter = { available: async () => true, start: async () => { throw new Error('No runtime in the download tests.'); } };

type Reply = { status: number; headers: IncomingHttpHeaders; body: Buffer };
/** Header sets a test sends one at a time: each set may name different headers. */
const headerSets = (...sets: Record<string, string>[]) => sets;

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-file-download-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work');
  const state = join(root, 'state');
  const cwd = join(workspace, 'project');
  await mkdir(cwd, { recursive: true });
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_STATE: state,
    PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'absent-pf') });
  await writeFile(join(state, 'workspaces.json'), JSON.stringify({ version: 1,
    workspaces: [{ path: cwd, name: 'project', addedAt: '2026-12-03T00:00:00.000Z' }] }), { mode: 0o600 });
  const station = createStation(config, { pi: idle, claude: idle });
  station.server.listen(0, '127.0.0.1');
  t.after(() => station.close());
  await once(station.server, 'listening');
  const port = (station.server.address() as AddressInfo).port;
  /** One request on its own connection, Host the station's; the reply's head once it comes. */
  const send = (path: string, { method = 'GET', headers = {}, body, agent = false }:
    { method?: string; headers?: Record<string, string>; body?: string; agent?: Agent | false } = {}) =>
    new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method, agent, headers: { host: 'station.test', ...headers } }, resolve);
      req.on('error', reject);
      req.end(body);
    });
  const fetchAll = async (path: string, options?: Parameters<typeof send>[1]): Promise<Reply> => {
    const res = await send(path, options);
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk);
    return { status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) };
  };
  const login = await fetchAll('/api/web-auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
  assert.equal(login.status, 200);
  const cookie = String(login.headers['set-cookie']).split(';', 1)[0];
  const created = await fetchAll('/api/agent/new', { method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'ensure_session', harness: 'pi', cwd }) });
  assert.equal(created.status, 200, created.body.toString());
  const id = JSON.parse(created.body.toString()).sessionId as string;
  const url = (path: string, session = id) => `/api/sessions/${session}/file-download?path=${encodeURIComponent(path)}`;
  const download = (path: string, headers: Record<string, string> = {}, method = 'GET') => fetchAll(url(path), { method, headers: { cookie, ...headers } });
  return { root, workspace, cwd, cookie, id, url, send, fetchAll, download };
}

test('a download streams the file with its UTF-8 name, length and validators; HEAD sends the same head without the body', linux, async t => {
  const { cwd, download } = await setup(t);
  const folder = '迁移 包';
  const name = '数据包 v0.2 (1) #1 %2e.tar.gz';
  const bytes = randomBytes(3 * 1024 * 1024 + 17);
  await mkdir(join(cwd, folder));
  await writeFile(join(cwd, folder, name), bytes);
  await writeFile(join(cwd, 'empty.txt'), '');

  const full = await download(`${folder}/${name}`, { origin, 'sec-fetch-site': 'same-origin' });
  assert.equal(full.status, 200, full.body.toString().slice(0, 200));
  assert.equal(sha(full.body), sha(bytes));
  assert.equal(full.headers['content-length'], String(bytes.length));
  assert.equal(full.headers['content-type'], 'application/octet-stream');
  assert.equal(full.headers['accept-ranges'], 'bytes');
  assert.equal(full.headers['cache-control'], 'no-store');
  assert.equal(full.headers['x-content-type-options'], 'nosniff');
  assert.equal(full.headers['content-disposition'],
    `attachment; filename="___ v0.2 (1) #1 _2e.tar.gz"; filename*=UTF-8''${encodeURIComponent(name).replace(/[()]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`);
  assert.match(String(full.headers.etag), /^"[0-9a-f]{32}"$/);
  assert.ok(full.headers['last-modified'] && !Number.isNaN(Date.parse(full.headers['last-modified'])));
  // A browser's navigation to the link (no Origin, Sec-Fetch-Site same-origin) is a read like any other.
  assert.equal((await download(`${folder}/${name}`, { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate' })).status, 200);

  const head = await download(`${folder}/${name}`, {}, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  for (const header of ['content-length', 'content-type', 'content-disposition', 'accept-ranges', 'etag', 'last-modified']) {
    assert.equal(head.headers[header], full.headers[header], header);
  }
  const empty = await download('empty.txt');
  assert.equal(empty.status, 200);
  assert.equal(empty.headers['content-length'], '0');
  assert.equal(empty.body.length, 0);
});

test('a download answers one byte range with 206, resumes to the same bytes, and ignores ranges it does not serve', linux, async t => {
  const { cwd, download } = await setup(t);
  const bytes = randomBytes(1_000_000);
  const size = bytes.length;
  await writeFile(join(cwd, 'big.bin'), bytes);
  await writeFile(join(cwd, 'empty.bin'), '');
  const part = async (range: string, start: number, end: number, extra: Record<string, string> = {}) => {
    const reply = await download('big.bin', { range, ...extra });
    assert.equal(reply.status, 206, range);
    assert.equal(reply.headers['content-range'], `bytes ${start}-${end}/${size}`, range);
    assert.equal(reply.headers['content-length'], String(end - start + 1), range);
    assert.equal(reply.body.equals(bytes.subarray(start, end + 1)), true, range);
    return reply;
  };
  await part('bytes=0-0', 0, 0);
  await part('bytes=100-199', 100, 199);
  await part('bytes=999990-2000000', 999_990, size - 1);
  await part('bytes=-10', size - 10, size - 1);
  await part('bytes=-2000000', 0, size - 1);
  // An interrupted download resumes from where it stopped and ends with the same file.
  const first = (await download('big.bin')).body.subarray(0, 400_000);
  const rest = await part('bytes=400000-', 400_000, size - 1);
  assert.equal(sha(Buffer.concat([first, rest.body])), sha(bytes));
  const { etag, 'last-modified': modified } = rest.headers;
  await part('bytes=10-19', 10, 19, { 'if-range': String(etag) });
  await part('bytes=10-19', 10, 19, { 'if-range': String(modified) });

  for (const range of [`bytes=${size}-`, `bytes=${size + 5}-${size + 9}`, 'bytes=-0']) {
    const reply = await download('big.bin', { range });
    assert.equal(reply.status, 416, range);
    assert.equal(reply.headers['content-range'], `bytes */${size}`, range);
  }
  // Several ranges, a malformed one, another unit or a stale If-Range: the whole file, as without Range.
  for (const headers of headerSets({ range: 'bytes=0-1,5-6' }, { range: 'bytes=9-5' }, { range: 'bytes=x-' }, { range: 'items=0-1' },
    { range: 'bytes=0-1', 'if-range': '"stale"' }, { range: 'bytes=0-1', 'if-range': 'Tue, 01 Dec 2026 00:00:00 GMT' })) {
    const reply = await download('big.bin', headers);
    assert.equal(reply.status, 200, JSON.stringify(headers));
    assert.equal(reply.headers['content-range'], undefined);
    assert.equal(sha(reply.body), sha(bytes), JSON.stringify(headers));
  }
  // An empty file has no byte to range over: the (empty) whole file.
  const empty = await download('empty.bin', { range: 'bytes=0-0' });
  assert.equal(empty.status, 200);
  assert.equal(empty.body.length, 0);
});

test('a download refuses traversal, directories, symlinks and special files, and a moved working directory', linux, async t => {
  const { root, workspace, cwd, id, url, cookie, fetchAll, download } = await setup(t);
  const outside = join(root, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'secret.txt'), 'outside the session');
  await writeFile(join(workspace, 'sibling.txt'), 'beside the session');
  await writeFile(join(cwd, 'file.txt'), 'fixture');
  await mkdir(join(cwd, 'folder'));
  await symlink(outside, join(cwd, 'outside-link'));
  await symlink(join(outside, 'secret.txt'), join(cwd, 'secret-link.txt'));
  await symlink(join(cwd, 'file.txt'), join(cwd, 'inner-link.txt'));
  await symlink('/dev/zero', join(cwd, 'device-link'));
  execFileSync('mkfifo', [join(cwd, 'pipe')]);

  for (const path of ['../sibling.txt', '../../outside/secret.txt', 'folder/../file.txt', join(outside, 'secret.txt'), '/etc/passwd',
    '.', '..', 'a//b', 'file.txt/', 'a\\b', 'C:/a', '\0', 'x'.repeat(256), `${'a/'.repeat(64)}b`, '']) {
    const reply = await download(path);
    assert.equal(reply.status, 400, JSON.stringify(path));
    assert.doesNotMatch(reply.body.toString(), new RegExp(root));
  }
  for (const query of ['', '?path=%2E%2E%2Fsibling.txt', '?path=%00', '?path=%ff', '?path=%', '?path=file.txt&pa%74h=other']) {
    assert.equal((await fetchAll(`/api/sessions/${id}/file-download${query}`, { headers: { cookie } })).status, 400, query);
  }
  for (const path of ['folder', 'outside-link', 'outside-link/secret.txt', 'secret-link.txt', 'inner-link.txt', 'device-link', 'pipe', 'missing.txt', 'folder/missing.txt']) {
    const reply = await download(path);
    assert.equal(reply.status, 404, path);
    assert.doesNotMatch(reply.body.toString(), /outside the session|fixture/);
  }
  assert.equal((await download('file.txt')).body.toString(), 'fixture');
  assert.equal((await fetchAll(url('file.txt', 'missing'), { headers: { cookie } })).status, 404);
  // The session's directory replaced by a symlink to elsewhere: no longer authorized.
  await rename(cwd, join(workspace, 'moved'));
  await symlink(outside, cwd);
  await writeFile(join(outside, 'file.txt'), 'outside the session');
  const moved = await download('file.txt');
  assert.equal(moved.status, 403);
  assert.equal(moved.body.toString().includes(root), false);
});

test('a download needs the host login and a same-origin request, and takes only GET and HEAD', linux, async t => {
  const { cwd, url, cookie, fetchAll } = await setup(t);
  await writeFile(join(cwd, 'file.txt'), 'fixture');
  for (const method of ['GET', 'HEAD']) {
    const anonymous = await fetchAll(url('file.txt'), { method });
    assert.equal(anonymous.status, 401, method);
    assert.equal(anonymous.headers['content-disposition'], undefined);
    if (method === 'GET') assert.deepEqual(JSON.parse(anonymous.body.toString()), { error: '主机登录已失效，请重新登录。', accepted: false });
    const forged = await fetchAll(url('file.txt'), { method, headers: { cookie: 'pi_web_session=forged' } });
    assert.equal(forged.status, 401, method);
  }
  for (const headers of headerSets({ origin: 'https://other.test' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' })) {
    const reply = await fetchAll(url('file.txt'), { headers: { cookie, ...headers } });
    assert.equal(reply.status, 403, JSON.stringify(headers));
    assert.equal(reply.headers['content-disposition'], undefined);
  }
  for (const method of ['POST', 'PUT', 'DELETE']) {
    assert.equal((await fetchAll(url('file.txt'), { method, headers: { cookie, origin, 'sec-fetch-site': 'same-origin' } })).status, 405, method);
  }
  // A read, like the panel's other file routes: the maintenance lease (a host update) holds writes, not downloads.
  const lease = await fetchAll('/api/workstation/maintenance', { method: 'POST', body: JSON.stringify({ action: 'enter' }),
    headers: { cookie, origin, 'content-type': 'application/json' } });
  assert.equal(lease.status, 200, lease.body.toString());
  const during = await fetchAll(url('file.txt'), { headers: { cookie } });
  assert.equal(during.status, 200);
  assert.equal(during.body.toString(), 'fixture');
});

test('a download stops when its login ends or the file shrinks mid-way, never ending as a short complete file', linux, async t => {
  const { cwd, url, cookie, send, fetchAll } = await setup(t);
  const size = 48 * 1024 * 1024;
  await writeFile(join(cwd, 'a.bin'), Buffer.alloc(size, 1));
  await writeFile(join(cwd, 'b.bin'), Buffer.alloc(size, 2));
  /** Reads the first chunk, runs `between`, then the rest: the bytes received and whether the reply ended cleanly. */
  const interrupted = async (path: string, between: () => Promise<unknown>) => {
    const res = await send(url(path), { headers: { cookie } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-length'], String(size));
    let received = 0;
    let complete = false;
    try {
      for await (const chunk of res) {
        if (received === 0) await between();
        received += chunk.length;
      }
      complete = res.complete;
    } catch { complete = false; }
    return { received, complete };
  };
  const loggedOut = await interrupted('a.bin', () => fetchAll('/api/web-auth', { method: 'DELETE', headers: { cookie } }));
  assert.equal(loggedOut.complete, false);
  assert.ok(loggedOut.received < size, `received ${loggedOut.received}`);

  const second = await fetchAll('/api/web-auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
  const again = String(second.headers['set-cookie']).split(';', 1)[0];
  // On a kept-alive connection a reply that merely ended short would leave the client waiting for the rest: the
  // host cuts the connection instead.
  const agent = new Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  const res = await send(url('b.bin'), { headers: { cookie: again }, agent });
  assert.equal(res.statusCode, 200);
  let received = 0;
  const outcome = await Promise.race([(async () => {
    try {
      for await (const chunk of res) {
        if (received === 0) await truncate(join(cwd, 'b.bin'), 1024);
        received += chunk.length;
      }
      return res.complete ? 'complete' : 'cut';
    } catch { return 'cut'; }
  })(), new Promise<string>(resolve => setTimeout(resolve, 5_000, 'hung')).then(value => { res.destroy(); return value; })]);
  assert.equal(outcome, 'cut');
  assert.ok(received < size, `received ${received}`);
});
