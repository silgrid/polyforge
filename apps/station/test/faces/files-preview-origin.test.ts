// carries: apps/station/src/faces/files.ts packages/files/src/preview.ts packages/files/src/preview-frame.ts apps/station/src/station.ts packages/identity/src/origins.ts packages/identity/src/auth.ts packages/settings/src/config.ts
// The preview origin: the host's own name on a port of its own (PF_STATION_PREVIEW_ORIGIN; a native station's
// loopback address's next port), reached through the same ingress and told apart by its Host. It answers
// /preview/ and the 网页 tab's frame page and nothing else, behind the login of the host origin it belongs to, so a dev
// server's page there is of another origin than the host page: no parent's bridge, no same-origin login to /api.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, Script } from 'node:vm';
import type { Adapter } from '@polyforge/session/service';
import { readConfig } from '@polyforge/settings/service';
import { createOrigins } from '@polyforge/identity/host';
import { frame } from '@polyforge/files';
import { createStation } from '../../src/station.ts';
import { later, stop } from '../../../../test/fixtures/teardown.ts';
import { registeredFolders } from '../fixtures/workspaces.ts';
import { listener, useTable } from './files-listeners.ts';
import { openWebSocket } from './files-preview-ws.ts';

const T = { timeout: 30_000 };
const password = 'preview-origin-fixture';
const primary = 'http://127.0.0.1:30143';
const host = '127.0.0.1:30143';
const preview = 'http://127.0.0.1:30144';
const previewHost = '127.0.0.1:30144';
const tailnet = 'polyforge.tail1234.ts.net';
const adapter: Adapter = { available: async () => true, async start() { throw new Error('No agent in these tests.'); } };
const upstreamScript = fileURLToPath(new URL('./preview-upstream.mjs', import.meta.url));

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

async function freePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  await new Promise(resolve => probe.close(resolve));
  return port;
}

const incoming = (headers: Record<string, string>) => ({
  headersDistinct: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, [value]])),
}) as unknown as IncomingMessage;

async function upstream(t: TestContext, cwd: string) {
  await mkdir(cwd, { recursive: true });
  const child = spawn(process.execPath, [upstreamScript], { cwd, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'pipe'] });
  later(t, () => stop(child));
  let said = '';
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout.on('data', chunk => {
      said += chunk;
      const match = /listening (\d+)/.exec(said);
      if (match) resolve(Number(match[1]));
    });
    child.once('exit', code => reject(new Error(`the upstream exited ${code}: ${said}`)));
  });
  await listener(port, cwd, [upstreamScript]);
  return port;
}

async function station(t: TestContext, env: Record<string, string> = { PF_STATION_PREVIEW_ORIGIN: preview }) {
  const root = await mkdtemp(join(tmpdir(), 'pf-preview-origin-'));
  later(t, () => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work');
  const web = join(root, 'web');
  const state = join(root, 'state');
  await mkdir(workspace);
  await mkdir(state);
  await mkdir(web);
  await writeFile(join(web, 'index.html'), '<!doctype html><title>page</title>');
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: primary, PF_STATION_PORT: '30142',
    PF_STATION_STATE: state, PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'absent-pf'), PF_STATION_WEB: web, ...env });
  config.pfCalls = await registeredFolders(state, [workspace]);
  useTable(root, t);
  const served = createStation(config, { pi: adapter, claude: adapter });
  served.server.listen(0, '127.0.0.1');
  later(t, () => served.close());
  await once(served.server, 'listening');
  const { port } = served.server.address() as AddressInfo;
  // A browser's login: Fetch Metadata, so the port's own cookie name comes beside pi_web_session.
  const login = await send(port, 'POST', '/api/web-auth', { host, origin: primary, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    JSON.stringify({ password }));
  assert.equal(login.status, 200, login.text);
  const cookies = [login.headers['set-cookie']!].flat().map(line => line.split(';', 1)[0]);
  const ported = cookies.find(cookie => cookie.startsWith('pi_web_session_30143='))!;
  assert.ok(ported, String(cookies));
  return { port, served, workspace, cookie: ported,
    at: (path: string, headers: Record<string, string> = {}) => send(port, 'GET', path, { host: previewHost, cookie: ported, ...headers }) };
}

test('PF_STATION_PREVIEW_ORIGIN: the origin\'s scheme and host name on another port, or nothing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-preview-origin-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { PF_STATION_PASSWORD: password, PF_STATION_STATE: join(dir, 'state'), PF_STATION_WORKSPACE: dir };
  assert.equal(readConfig({ ...env, PF_STATION_ORIGIN: primary }).previewOrigin, undefined);
  assert.equal(readConfig({ ...env, PF_STATION_ORIGIN: primary, PF_STATION_PREVIEW_ORIGIN: preview }).previewOrigin?.origin, preview);
  assert.equal(readConfig({ ...env, PF_STATION_ORIGIN: 'https://box.example', PF_STATION_PREVIEW_ORIGIN: 'https://box.example:8443/' })
    .previewOrigin?.origin, 'https://box.example:8443');
  for (const [origin, value] of [[primary, 'http://localhost:30144'], [primary, 'https://127.0.0.1:30144'], [primary, primary],
    [primary, 'http://127.0.0.1'], ['https://box.example', 'https://box.example:443'], ['https://box.example', 'https://box.example'],
    [primary, 'http://127.0.0.1:30144/preview/'], [primary, 'http://u:p@127.0.0.1:30144'], [primary, 'not a url']]) {
    assert.throws(() => readConfig({ ...env, PF_STATION_ORIGIN: origin, PF_STATION_PREVIEW_ORIGIN: value }),
      /PF_STATION_PREVIEW_ORIGIN must be/, `${origin} ${value}`);
  }
});

test('match: each host origin\'s preview origin by its exact Host', () => {
  const origins = createOrigins(new URL(primary), { preview: new URL(preview) });
  const local = origins.match(incoming({ host: previewHost }));
  assert.equal(local?.origin.origin, preview);
  assert.equal(local?.previewOf?.origin, primary);
  assert.equal(origins.match(incoming({ host }))?.previewOf, undefined);
  assert.equal(origins.previewOf(new URL(primary))?.origin, preview);
  for (const other of ['127.0.0.1:30145', 'localhost:30144', `${tailnet}:8443`]) assert.equal(origins.match(incoming({ host: other })), undefined, other);
  // A native station: the ts.net name's preview origin is PF_STATION_PREVIEW_ORIGIN, its loopback address's the next port.
  const native = createOrigins(new URL(`https://${tailnet}`), { preview: new URL(`https://${tailnet}:8443`),
    native: { local: new URL(primary), localPreview: new URL(preview) } });
  const named = native.match(incoming({ host: `${tailnet}:8443` }));
  assert.equal(named?.origin.origin, `https://${tailnet}:8443`);
  assert.equal(named?.previewOf?.origin, `https://${tailnet}`);
  assert.equal(native.match(incoming({ host: previewHost }))?.previewOf?.origin, primary);
  assert.equal(native.previewOf(new URL(primary))?.origin, preview);
  // Without PF_STATION_PREVIEW_ORIGIN the primary has none.
  const bare = createOrigins(new URL(primary));
  assert.equal(bare.previewOf(new URL(primary)), undefined);
  assert.equal(bare.match(incoming({ host: previewHost })), undefined);
});

test('the preview origin answers /preview/ and the frame page only: no API, no page, and no dot segment reaches either', T, async t => {
  const { at, workspace, port } = await station(t);
  const dev = await upstream(t, join(workspace, 'demo', 'app'));
  const opened = await at(`/preview/${dev}/`, { 'sec-fetch-site': 'same-origin' });
  assert.equal(opened.status, 200, opened.text);
  assert.equal(opened.text, `<p>upstream GET /preview/${dev}/</p>`);
  for (const path of ['/api/web-auth', '/api/preview/ports', '/api/sessions', '/app/', '/app/sw.js', '/', `/preview/${dev}/../../api/web-auth`,
    `/preview/${dev}/%2e%2e/%2e%2e/api/web-auth`, `/preview/${dev}/%2E%2e/%2e%2E/app/`, '/frame/../api/web-auth']) {
    const reply = await at(path);
    assert.equal(reply.status, 404, path);
    assert.doesNotMatch(reply.text, /authenticated|<title>page<\/title>/, path);
  }
  // A dot segment that stays on the preview origin lands on another port's preview, as a link of the page would.
  const other = await at(`/preview/${dev}/x/%2e%2e/`, { 'sec-fetch-site': 'same-origin' });
  assert.equal(other.status, 200);
  // The host origin still serves the API and the page.
  assert.equal((await send(port, 'GET', '/api/web-auth', { host })).status, 200);
});

test('the preview origin\'s login is its host origin\'s cookie; refusals are pages; a write needs its own Origin', T, async t => {
  const { at, workspace, port, cookie } = await station(t);
  const dev = await upstream(t, join(workspace, 'demo', 'app'));
  const page = `/preview/${dev}/`;
  const anonymous = await send(port, 'GET', page, { host: previewHost });
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.text, /请先登录主机/);
  // pi_web_session_<the host origin's port> is the one: a cookie named after the preview port is nobody's.
  const token = cookie.slice(cookie.indexOf('=') + 1);
  assert.equal((await send(port, 'GET', page, { host: previewHost, cookie: `pi_web_session_30144=${token}` })).status, 401);
  assert.equal((await send(port, 'GET', page, { host: previewHost, cookie: `pi_web_session=${token}` })).status, 200);
  assert.equal((await at(page)).status, 200, 'a native client (no Fetch Metadata)');
  for (const headers of [{ 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
    { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }] as Record<string, string>[]) {
    assert.equal((await at(page, headers)).status, 200, JSON.stringify(headers));
  }
  // Another page of the same site (the host page, another port of the address) frames only the frame page, never a
  // dev server's page itself; a subresource or a fetch from it is refused; another site gets nothing.
  for (const headers of [{ 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' },
    { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' },
    { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script' },
    { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
    { origin: primary }, { origin: 'https://evil.test' }] as Record<string, string>[]) {
    const refused = await at(page, headers);
    assert.equal(refused.status, 403, JSON.stringify(headers));
    assert.match(refused.text, /请求来源不被允许/);
  }
  const echo = `/preview/${dev}/echo`;
  assert.equal((await send(port, 'POST', echo, { host: previewHost, cookie, origin: preview, 'sec-fetch-site': 'same-origin' }, 'x')).status, 200);
  assert.equal((await send(port, 'POST', echo, { host: previewHost, cookie, origin: primary, 'sec-fetch-site': 'same-site' }, 'x')).status, 403);
  assert.equal((await send(port, 'POST', echo, { host: previewHost, cookie, 'sec-fetch-site': 'same-origin' }, 'x')).status, 403);
  // The dev server never sees the host's login.
  const seen = JSON.parse((await at(echo, { 'sec-fetch-site': 'same-origin', cookie: `${cookie}; theme=dark` })).text) as { headers: string[] };
  assert.equal(seen.headers[seen.headers.findIndex(name => name.toLowerCase() === 'cookie') + 1], 'theme=dark');
  // A WebSocket of the page: same origin only.
  const socket = await openWebSocket(port, `/preview/${dev}/live`, { host: previewHost, cookie, origin: preview });
  assert.ok(socket.upgraded, JSON.stringify(socket));
  later(t, () => socket.socket.destroy());
  assert.deepEqual(JSON.parse(await socket.next()), { host: `localhost:${dev}`, origin: `http://localhost:${dev}`, cookie: null });
  const crossed = await openWebSocket(port, `/preview/${dev}/live`, { host: previewHost, cookie, origin: primary });
  assert.equal(crossed.upgraded, false);
  assert.equal(crossed.status, 403);
});

test('preview origin error pages link back to the host origin', T, async t => {
  const { port, at, workspace } = await station(t);
  const anonymous = await send(port, 'GET', '/preview/5173/', { host: previewHost });
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.text, new RegExp(`href="${primary}/app/"`));
  assert.doesNotMatch(anonymous.text, /href="\/app\/"/);
  const dev = await upstream(t, join(workspace, 'demo', 'app'));
  const hungUp = await at(`/preview/${dev}/hangup`);
  assert.equal(hungUp.status, 502);
  assert.match(hungUp.text, new RegExp(`href="${primary}/app/"`));
  assert.doesNotMatch(hungUp.text, /href="\/app\/"/);
  const closedPort = await freePort();
  const closed = await at(`/preview/${closedPort}/`);
  assert.equal(closed.status, 404);
  assert.match(closed.text, new RegExp(`href="${primary}/app/"`));
  assert.doesNotMatch(closed.text, /href="\/app\/"/);
});

test('framing: only a dev page the frame page holds (same origin) loses the dev server\'s refusal, and may sit under the host page alone', T, async t => {
  const { at, workspace } = await station(t);
  const dev = await upstream(t, join(workspace, 'demo', 'app'));
  const inner = await at(`/preview/${dev}/framed`, { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' });
  assert.equal(inner.status, 200);
  assert.equal(inner.headers['x-frame-options'], undefined);
  assert.equal(inner.headers['x-kept'], 'yes');
  assert.deepEqual(String(inner.headers['content-security-policy']).split(', '), ["default-src 'self'; img-src *", `frame-ancestors 'self' ${primary}`]);
  for (const headers of [{ 'sec-fetch-site': 'none', 'sec-fetch-dest': 'document' }, { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }, {}] as Record<string, string>[]) {
    const kept = await at(`/preview/${dev}/framed`, headers);
    assert.equal(kept.status, 200, JSON.stringify(headers));
    assert.equal(kept.headers['x-frame-options'], 'DENY', JSON.stringify(headers));
    assert.equal(kept.headers['content-security-policy'], "default-src 'self'; frame-ancestors 'none'; img-src *", JSON.stringify(headers));
  }
});

test('the host origin\'s /preview/ is never framed (403) and keeps the dev server\'s refusal; its port list names the preview origin', T, async t => {
  const { port, cookie, workspace } = await station(t);
  const dev = await upstream(t, join(workspace, 'demo', 'app'));
  const get = (path: string, headers: Record<string, string> = {}) => send(port, 'GET', path, { host, cookie, ...headers });
  const framed = await get(`/preview/${dev}/framed`, { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' });
  assert.equal(framed.status, 403);
  assert.match(framed.text, /请求来源不被允许/);
  const tab = await get(`/preview/${dev}/framed`, { 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'document' });
  assert.equal(tab.status, 200);
  assert.equal(tab.headers['x-frame-options'], 'DENY');
  const listed = JSON.parse((await get('/api/preview/ports')).text) as { origin: string | null; ports: { port: number }[] };
  assert.equal(listed.origin, preview);
  assert.ok(listed.ports.some(row => row.port === dev));
});

test('the page may frame its preview origin alone (CSP frame-src), and none without one', T, async t => {
  const { port, cookie } = await station(t);
  const page = await send(port, 'GET', '/app/', { host, cookie });
  assert.equal(page.status, 200);
  assert.equal(page.headers['content-security-policy'], `frame-src ${preview}`);
  const bare = await station(t, {});
  const none = await send(bare.port, 'GET', '/app/', { host });
  assert.equal(none.headers['content-security-policy'], "frame-src 'none'");
  assert.equal(JSON.parse((await send(bare.port, 'GET', '/api/preview/ports', { host, cookie: bare.cookie })).text).origin, null);
  assert.equal((await send(bare.port, 'GET', `/preview/1234/`, { host: previewHost, cookie: bare.cookie })).status, 403, 'no preview origin, no such Host');
});

test('the frame page: the host origin may frame it alone, its script reports to that origin', T, async t => {
  const { at, port } = await station(t);
  const framed = { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' };
  const page = await at('/frame/?to=%2Fpreview%2F5173%2Fa%3Fb%3D1', framed);
  assert.equal(page.status, 200, page.text);
  assert.match(String(page.headers['content-type']), /^text\/html; charset=utf-8/);
  const policy = String(page.headers['content-security-policy']);
  assert.match(policy, new RegExp(`frame-ancestors ${primary}(;|$)`));
  assert.match(policy, /script-src 'self'/);
  assert.match(policy, /default-src 'none'/);
  assert.match(page.text, new RegExp(`<meta name="pf-frame-home" content="${primary}">`));
  assert.match(page.text, /<script src="\/frame\/frame\.js"><\/script>/);
  const script = await at('/frame/frame.js', { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script' });
  assert.equal(script.status, 200);
  assert.match(String(script.headers['content-type']), /^text\/javascript/);
  assert.match(script.text, /postMessage/);
  assert.doesNotThrow(() => new Script(script.text), 'the frame script parses');
  // Behind the login, and only under its host origin's page: another page of the site, the host origin itself, no Host.
  assert.equal((await send(port, 'GET', '/frame/?to=%2Fpreview%2F5173%2F', { host: previewHost, ...framed })).status, 401);
  assert.equal((await send(port, 'GET', '/frame/?to=%2Fpreview%2F5173%2F', { host, ...framed })).status, 404);
  assert.equal((await at('/frame/other', framed)).status, 404);
});

test('the frame page reads a picture of its own origin, which the host page may not', T, async t => {
  const { at, workspace } = await station(t);
  await mkdir(join(workspace, 'www', 'report'), { recursive: true });
  await writeFile(join(workspace, 'www', 'report', 'shot.png'), 'png bytes');
  const page = await at('/frame/?to=%2Ffiles%2Fwork%2Freport%2F', { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' });
  assert.equal(page.status, 200, page.text);
  const policy = String(page.headers['content-security-policy']).split('; ');
  assert.deepEqual(policy.filter(rule => /^(default|connect)-src/.test(rule)), ["default-src 'none'", "connect-src 'self'"]);
  const path = '/files/work/report/shot.png';
  const read = await at(path, { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' });
  assert.equal(read.status, 200, read.text);
  assert.equal(read.headers['content-type'], 'image/png');
  assert.equal(read.text, 'png bytes');
  assert.equal((await at(path, { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' })).status, 403);
});

/** The frame page's script run on a page of the preview origin with `to`: what it holds, says and does when told. */
function framed(to: string) {
  const listeners = new Map<string, (event?: unknown) => void>();
  const said: Record<string, unknown>[] = [];
  const parent = { postMessage: (message: Record<string, unknown>, target: string) => { assert.equal(target, primary); said.push(message); } };
  const moves: string[] = [];
  const inner = { src: '', title: '', style: {}, addEventListener() {}, contentWindow: { location: { assign: (next: string) => moves.push(next) } } };
  const held: unknown[] = [];
  const element = () => ({ style: {}, append: (child: unknown) => held.push(child) });
  new Script(frame('/frame/frame.js', new URL(primary)).body).runInContext(createContext({
    URL, URLSearchParams, parent, setInterval() {}, location: new URL(`${preview}/frame/?to=${encodeURIComponent(to)}`),
    document: { querySelector: () => ({ content: primary }), documentElement: element(), body: element(), createElement: () => inner },
    addEventListener: (name: string, listener: (event?: unknown) => void) => listeners.set(name, listener),
  }));
  listeners.get('DOMContentLoaded')!();
  const go = (path: string) => listeners.get('message')!({ source: parent, origin: primary, data: { pf: 'web-tab', command: 'go', path } });
  return { said: said.map(message => message.kind), src: held.length ? inner.src : undefined, moves, go };
}

test('the frame page holds a port\'s pages or one static folder or file, and goes nowhere else', T, () => {
  const inside: [string, string[]][] = [
    ['/preview/5173/a', ['/preview/5173/', '/preview/5173/b?x=1#c']],
    ['/files/a/x/', ['/files/a/x/', '/files/a/x', '/files/a/x/deep/b.html?x=1#c']],
    ['/files/a/x', ['/files/a/x/']],
    ['/files/a/%E6%8A%A5%201/', ['/files/a/%E6%8A%A5%201/b.html']],
    ['/files/a/plan.html', ['/files/a/plan.html#c']],
    ['/files/a/', ['/files/a/index.html']],
  ];
  const outside = ['/files/b/x/', '/files/a/y/', '/files/a/xy/', '/files/a/x/../y/', '/files/a/x/%2e%2e/y/', '/files/a/x%2f..%2fy/', '/files/a',
    '/api/sessions', '/app/', '/frame/', '/preview/5174/', '/preview/5173/../5174/', `${primary}/files/a/x/`, 'https://example.com/files/a/x/', '//example.com/files/a/x/'];
  for (const [to, targets] of inside) {
    const page = framed(to);
    assert.deepEqual([page.said, page.src], [['ready'], to], to);
    for (const target of targets) page.go(target);
    assert.deepEqual(page.moves, targets, to);
    for (const target of outside) page.go(target);
    assert.deepEqual(page.moves, targets, `${to} left its range`);
  }
  for (const to of ['', '/', '/api/sessions', '/app/', '/files/a', '/files//x/', '/files/a//x', '/preview/5173', '/preview/0/', '/files/a/x%2f..%2f..%2f..%2fapi/',
    'https://example.com/files/a/x/']) {
    const page = framed(to);
    assert.deepEqual([page.said, page.src], [['invalid'], undefined], to);
  }
});
