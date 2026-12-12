// carries: packages/files/src/www.ts apps/workstation/service/station.ts packages/files/src/preview.ts
// Static files: /files/<workspace>/<path> of a registered workspace's www/, served on the preview origin alone behind
// the host login, read-only, never a listing, never a path out of www/.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Adapter } from '../../../apps/workstation/service/adapters/types.ts';
import { readConfig } from '../../../apps/workstation/service/config.ts';
import { createStation } from '../../../apps/workstation/service/station.ts';
import { contentType } from '../src/www.ts';
import { later } from '../../../apps/workstation/service/test/fixtures/teardown.ts';

const T = { timeout: 30_000 };
const password = 'www-fixture';
const primary = 'http://127.0.0.1:30153';
const host = '127.0.0.1:30153';
const preview = 'http://127.0.0.1:30154';
const previewHost = '127.0.0.1:30154';
const adapter: Adapter = { available: async () => true, async start() { throw new Error('No agent in these tests.'); } };

type Reply = { status: number; headers: IncomingHttpHeaders; text: string };

function send(port: number, method: string, path: string, headers: Record<string, string>, body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function station(t: TestContext, env: Record<string, string> = { PF_STATION_PREVIEW_ORIGIN: preview }) {
  const root = await mkdtemp(join(tmpdir(), 'pf-www-'));
  later(t, () => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work');
  const state = join(root, 'state');
  const demo = join(workspace, 'demo');
  const www = join(demo, 'www');
  await mkdir(join(www, 'report', 'assets'), { recursive: true });
  await mkdir(join(www, 'bare'), { recursive: true });
  await mkdir(state, { recursive: true });
  await writeFile(join(www, 'report', 'index.html'), '<!doctype html><link rel="stylesheet" href="assets/a.css"><title>report</title>');
  await writeFile(join(www, 'report', 'assets', 'a.css'), 'body{color:red}');
  await writeFile(join(www, 'report', 'data.bin'), 'bytes');
  await writeFile(join(www, 'report', '.env'), 'SECRET=1');
  await writeFile(join(demo, 'outside.txt'), 'outside www');
  await symlink(join(demo, 'outside.txt'), join(www, 'report', 'out.txt'));
  await symlink(join(www, 'report', 'assets', 'a.css'), join(www, 'report', 'in.css'));
  // Another workspace whose www/ is a symlink out of it.
  const other = join(workspace, 'other');
  await mkdir(other);
  await symlink(demo, join(other, 'www'));
  await writeFile(join(state, 'workspaces.json'), JSON.stringify({ version: 1, workspaces: [
    { path: demo, name: '演示', addedAt: '2026-12-08T00:00:00.000Z' }, { path: other, name: 'other', addedAt: '2026-12-08T00:00:00.000Z' }] }));
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: primary, PF_STATION_PORT: '30152',
    PF_STATION_STATE: state, PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'absent-pf'), ...env });
  const served = createStation(config, { pi: adapter, claude: adapter });
  served.server.listen(0, '127.0.0.1');
  later(t, () => served.close());
  await once(served.server, 'listening');
  const { port } = served.server.address() as AddressInfo;
  const login = await send(port, 'POST', '/api/web-auth', { host, origin: primary, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    JSON.stringify({ password }));
  assert.equal(login.status, 200, login.text);
  const cookie = [login.headers['set-cookie']!].flat().map(line => line.split(';', 1)[0]).find(c => c.startsWith('pi_web_session_30153='))!;
  assert.ok(cookie);
  return { port, demo, cookie,
    at: (path: string, headers: Record<string, string> = {}, method = 'GET') => send(port, method, path, { host: previewHost, cookie, ...headers }) };
}

test('a page of www/ opens on the preview origin with its relative assets; a folder answers its index.html, never a listing', T, async t => {
  const { at } = await station(t);
  const page = await at('/files/demo/report/', { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' });
  assert.equal(page.status, 200, page.text);
  assert.match(String(page.headers['content-type']), /^text\/html; charset=utf-8/);
  assert.match(page.text, /<title>report<\/title>/);
  const css = await at('/files/demo/report/assets/a.css', { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'style' });
  assert.equal(css.status, 200);
  assert.match(String(css.headers['content-type']), /^text\/css/);
  assert.equal(css.text, 'body{color:red}');
  assert.equal((await at('/files/demo/report/index.html')).status, 200);
  assert.equal((await at('/files/demo/report/in.css')).text, 'body{color:red}', 'a symlink inside www/ is followed');
  const bin = await at('/files/demo/report/data.bin');
  assert.equal(bin.headers['content-type'], 'application/octet-stream');
  const head = await at('/files/demo/report/', {}, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
  // A folder without its slash gets one, so its page's relative links resolve under it.
  const bare = await at('/files/demo/report?x=1');
  assert.equal(bare.status, 308);
  assert.equal(bare.headers.location, '/files/demo/report/?x=1');
  assert.equal((await at('/files/demo')).headers.location, '/files/demo/');
  // No index.html: no listing.
  const listing = await at('/files/demo/bare/');
  assert.equal(listing.status, 404);
  assert.match(listing.text, /找不到这个文件/);
  assert.equal((await at('/files/demo/report/', {}, 'POST')).status, 405);
});

test('a path out of www/ is 404: dot segments, encoded ones and separators, dot-names, symlinks out, a www/ that is a symlink', T, async t => {
  const { at } = await station(t);
  for (const path of ['/files/demo/../outside.txt', '/files/demo/%2e%2e/outside.txt', '/files/demo/report/%2e%2e/%2e%2e/outside.txt',
    '/files/demo/report/..%2f..%2foutside.txt', '/files/demo/%2e%2e%2foutside.txt', '/files/demo/report%5c..%5c..%5coutside.txt',
    '/files/demo/report/out.txt', '/files/demo/report/.env', '/files/other/outside.txt', '/files/other/www/report/', '/files/nobody/report/',
    '/files/%E6%BC%94%E7%A4%BA/report/', '/files/demo/report/index.html/', '/files/demo//report/', '/files/demo/%00', '/files/', '/files']) {
    const reply = await at(path);
    assert.ok(reply.status === 404, `${path}: ${reply.status}`);
    assert.doesNotMatch(reply.text, /outside www|SECRET/, path);
  }
});

test('the login and the origin: no login 401, another site 403, the host origin redirects to the preview origin', T, async t => {
  const { port, at, cookie } = await station(t);
  const anonymous = await send(port, 'GET', '/files/demo/report/', { host: previewHost });
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.text, /请先登录主机/);
  assert.match(anonymous.text, new RegExp(`href="${primary}/app/"`));
  for (const headers of [{ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
    { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' },
    { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' }] as Record<string, string>[]) {
    assert.equal((await at('/files/demo/report/', headers)).status, 403, JSON.stringify(headers));
  }
  assert.equal((await at('/files/demo/report/', { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' })).status, 200);
  // The host origin never serves the file as its own origin: it redirects, logged in or not.
  for (const headers of [{ host, cookie }, { host }] as Record<string, string>[]) {
    const moved = await send(port, 'GET', '/files/demo/report/?a=1', headers);
    assert.equal(moved.status, 302);
    assert.equal(moved.headers.location, `${preview}/files/demo/report/?a=1`);
  }
});

test('without a preview origin the host origin serves no static file', T, async t => {
  const { port, cookie } = await station(t, {});
  const reply = await send(port, 'GET', '/files/demo/report/', { host, cookie });
  assert.equal(reply.status, 404);
  assert.match(reply.text, /没有预览地址/);
  assert.doesNotMatch(reply.text, /<title>report<\/title>/);
});

test('content types by extension', () => {
  assert.equal(contentType('a.HTML'), 'text/html; charset=utf-8');
  assert.equal(contentType('x.png'), 'image/png');
  assert.equal(contentType('x.svg'), 'image/svg+xml');
  assert.equal(contentType('noext'), 'application/octet-stream');
});
