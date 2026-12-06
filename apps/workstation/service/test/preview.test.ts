// carries: apps/workstation/service/preview.ts apps/workstation/service/station.ts apps/workstation/service/adapters/session-rules.ts
// The preview forwarding (polyforge#286 dev.31 PREVIEW): `/preview/<port>/…` of the station to a dev server inside the
// host, behind the host login. The station runs in this process; the dev server is a process of its own
// (preview-upstream.mjs), since the station never forwards to a port its own process listens on.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Adapter } from '../adapters/types.ts';
import { SESSION_RULES } from '../adapters/session-rules.ts';
import { readConfig } from '../config.ts';
import { createPreview, parseListeners } from '../preview.ts';
import { createStation } from '../station.ts';
import { later, stop } from './fixtures/teardown.ts';
import { openWebSocket } from './preview-ws.ts';

const T = { timeout: 30_000 };
const password = 'preview-fixture';
const primary = 'http://127.0.0.1:30143';
const host = '127.0.0.1:30143';
const adapter: Adapter = { available: async () => true, async start() { throw new Error('No agent in these tests.'); } };
const upstreamScript = fileURLToPath(new URL('./preview-upstream.mjs', import.meta.url));

type Reply = { status: number; statusMessage: string; headers: IncomingHttpHeaders; body: Buffer; text: string };

/** One HTTP request to 127.0.0.1:`port`, the whole answer read. */
function send(port: number, method: string, path: string, headers: Record<string, string>, body?: Buffer | string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const all = Buffer.concat(chunks);
        resolve({ status: res.statusCode!, statusMessage: res.statusMessage!, headers: res.headers, body: all, text: all.toString() });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** The dev server stand-in, run in `cwd` on `address`; its port once it serves. */
async function upstream(t: TestContext, cwd: string, address = '127.0.0.1') {
  await mkdir(cwd, { recursive: true });
  const child = spawn(process.execPath, [upstreamScript, address], { cwd, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'pipe'] });
  later(t, () => stop(child));
  let said = '';
  child.stderr.on('data', chunk => (said += chunk));
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout.on('data', chunk => {
      said += chunk;
      const match = /listening (\d+)/.exec(said);
      if (match) resolve(Number(match[1]));
    });
    child.once('exit', code => reject(new Error(`the upstream exited ${code}: ${said}`)));
  });
  return { port, child };
}

async function freePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  await new Promise(resolve => probe.close(resolve));
  return port;
}

async function station(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-preview-test-'));
  later(t, () => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work');
  await mkdir(workspace);
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: primary, PF_STATION_PORT: '30142',
    PF_STATION_STATE: join(root, 'state'), PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'absent-pf') });
  config.bootstrap = join(root, 'absent-bundle.mjs');
  const served = createStation(config, { pi: adapter, claude: adapter });
  served.server.listen(0, '127.0.0.1');
  later(t, () => served.close());
  await once(served.server, 'listening');
  const { port } = served.server.address() as AddressInfo;
  const login = await send(port, 'POST', '/api/web-auth', { host, 'content-type': 'application/json' }, JSON.stringify({ password }));
  assert.equal(login.status, 200, login.text);
  const cookie = String(login.headers['set-cookie']).split(';', 1)[0];
  return { port, cookie, served, workspace, root, get: (path: string, headers: Record<string, string> = {}) => send(port, 'GET', path, { host, cookie, ...headers }) };
}

const pairs = (raw: string[]) => Array.from({ length: raw.length / 2 }, (_, i) => [raw[2 * i].toLowerCase(), raw[2 * i + 1]] as const);

test('the session rules tell an interactive session to serve a preview under /preview/<port>/ and to give that path', T, () => {
  assert.match(SESSION_RULES, /\n2\. When you start a web server in this host/);
  assert.match(SESSION_RULES, /base\s+path \/preview\/<port>\//);
  assert.match(SESSION_RULES, /--base \/preview\/<port>\//);
  assert.match(SESSION_RULES, /link as that path, \/preview\/<port>\/, with no host name/);
});

test('the listening table: IPv4 and IPv6 sockets in LISTEN, their port, address, owner and inode', T, () => {
  const text = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 00000000:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 901 1 0000000000000000 100 0 0 10 0',
    '   1: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 902 1 0000000000000000 100 0 0 10 0',
    '   2: 0100007F:1770 0100007F:A000 01 00000000:00000000 00:00000000 00000000  1000        0 903 1 0000000000000000 100 0 0 10 0',
    '   3: 00000000000000000000000001000000:1438 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 904 1',
    '   4: 00000000000000000000000000000000:1439 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 905 1',
    '   5: 0000000000000000FFFF00000100007F:143A 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 906 1',
    'garbage',
  ].join('\n');
  assert.deepEqual(parseListeners(text), [
    { port: 5173, address: '0.0.0.0', uid: 1000, inode: '901' },
    { port: 8080, address: '127.0.0.1', uid: 0, inode: '902' },
    { port: 5176, address: '::1', uid: 1000, inode: '904' },
    { port: 5177, address: '::', uid: 1000, inode: '905' },
    { port: 5178, address: '127.0.0.1', uid: 1000, inode: '906' },
  ]);
});

test('the rules: a port nobody listens on, a privileged one, the host\'s own, another user\'s; the list names process and folder', T, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-preview-proc-'));
  later(t, () => rm(root, { recursive: true, force: true }));
  const proc = join(root, 'proc');
  const workspace = join(root, 'work');
  const line = (address: string, port: number, uid: number, inode: number, state = '0A') =>
    `   0: ${address}:${port.toString(16).toUpperCase().padStart(4, '0')} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000 ${uid} 0 ${inode} 1`;
  await mkdir(join(proc, 'net'), { recursive: true });
  await writeFile(join(proc, 'net', 'tcp'), ['header', line('00000000', 5173, 1000, 901),
    // Root's (a container engine Kiri runs as root, say): not this host service's user.
    line('0100007F', 5174, 0, 902),
    // The station process's own listener, and the fixed ports of the host's services.
    line('0100007F', 5175, 1000, 900), line('0100007F', 30141, 1000, 910), line('0100007F', 30142, 1000, 911), line('0100007F', 8420, 1000, 912),
    line('00000000', 80, 1000, 913), line('0100007F', 6000, 1000, 914, '01')].join('\n'));
  await writeFile(join(proc, 'net', 'tcp6'), ['header', line('00000000000000000000000001000000', 5176, 1000, 920),
    line('00000000000000000000000000000000', 5177, 1000, 921), line('00000000000000000000000000000000', 5173, 1000, 901)].join('\n'));
  await mkdir(join(proc, 'self', 'fd'), { recursive: true });
  await symlink('socket:[900]', join(proc, 'self', 'fd', '7'));
  await mkdir(join(proc, '123', 'fd'), { recursive: true });
  await symlink('socket:[901]', join(proc, '123', 'fd', '4'));
  await symlink('pipe:[5]', join(proc, '123', 'fd', '5'));
  await writeFile(join(proc, '123', 'cmdline'), ['/opt/polyforge/node/bin/node', '/work/demo/node_modules/.bin/vite', '--base', '/preview/5173/', ''].join('\0'));
  await mkdir(join(workspace, 'demo', 'app'), { recursive: true });
  await symlink(join(workspace, 'demo', 'app'), join(proc, '123', 'cwd'));
  await mkdir(join(proc, '456', 'fd'), { recursive: true });
  await symlink('socket:[920]', join(proc, '456', 'fd', '3'));
  await writeFile(join(proc, '456', 'cmdline'), ['python3', '-m', 'http.server', '5176', ''].join('\0'));
  await symlink('/srv/elsewhere/a/very/long/path/that/goes/on/and/on/to/reach/the/limit/of/sixty/characters', join(proc, '456', 'cwd'));
  // Who started each (PORTS, polyforge#308): the session or terminal marker the station puts in its children's environment,
  // or a step's work item; nothing else of the environment is kept.
  await writeFile(join(proc, '123', 'environ'), ['HOME=/home/u', 'PF_STATION_SESSION=sess_1', 'SECRET=never', ''].join('\0'));
  await writeFile(join(proc, '456', 'environ'), ['PF_STATION_SESSION=terminal', ''].join('\0'));
  await writeFile(join(proc, 'net', 'tcp'), `${await readFile(join(proc, 'net', 'tcp'), 'utf8')}\n${line('00000000', 5179, 1000, 930)}\n${line('00000000', 5180, 1000, 931)}`);
  await mkdir(join(proc, '789', 'fd'), { recursive: true });
  await symlink('socket:[930]', join(proc, '789', 'fd', '3'));
  await writeFile(join(proc, '789', 'environ'), ['PF_STEP_TOKEN=pfst_secret', 'PF_WI_ID=wi_abc', ''].join('\0'));
  await mkdir(join(proc, '790', 'fd'), { recursive: true });
  await symlink('socket:[931]', join(proc, '790', 'fd', '3'));
  await writeFile(join(proc, '790', 'environ'), ['PF_STATION_SESSION=../not an id', ''].join('\0'));

  const preview = createPreview({ denied: [30141, 30142, 8420], workspace, home: join(root, 'home'), proc, uid: 1000 });
  assert.deepEqual(await preview.check(5173), { ok: true, addresses: ['127.0.0.1'] });
  assert.deepEqual(await preview.check(5176), { ok: true, addresses: ['::1'] });
  // A listener on `::` is tried at ::1 and then 127.0.0.1: a host without ::1 still reaches it (Linux's `::` takes IPv4).
  assert.deepEqual(await preview.check(5177), { ok: true, addresses: ['::1', '127.0.0.1'] });
  assert.deepEqual(await preview.check(5174), { ok: false, status: 403, reason: 'user' });
  for (const port of [5175, 30141, 30142, 8420]) assert.deepEqual(await preview.check(port), { ok: false, status: 403, reason: 'host' }, String(port));
  assert.deepEqual(await preview.check(80), { ok: false, status: 403, reason: 'privileged' });
  assert.deepEqual(await preview.check(1023), { ok: false, status: 403, reason: 'privileged' });
  assert.deepEqual(await preview.check(6000), { ok: false, status: 404, reason: 'closed' });
  assert.deepEqual(await preview.check(7000), { ok: false, status: 404, reason: 'closed' });
  assert.deepEqual(await preview.ports(), [
    { port: 5173, process: 'node vite --base /preview/5173/', cwd: 'demo/app', owner: { kind: 'session', id: 'sess_1' } },
    { port: 5176, process: 'python3 -m http.server 5176', cwd: '…/of/sixty/characters', owner: { kind: 'terminal' } },
    { port: 5177, process: null, cwd: null, owner: null },
    { port: 5179, process: null, cwd: null, owner: { kind: 'work-item', id: 'wi_abc' } },
    { port: 5180, process: null, cwd: null, owner: null },
  ]);
});

test('preview needs the station Host, the same origin and the host login; a refusal is a page', T, async t => {
  const { port, cookie, get, served, workspace } = await station(t);
  const { port: dev } = await upstream(t, join(workspace, 'demo', 'app'));
  const page = `/preview/${dev}/`;
  const anonymous = await send(port, 'GET', page, { host, accept: 'text/html' });
  assert.equal(anonymous.status, 401);
  assert.match(String(anonymous.headers['content-type']), /^text\/html; charset=utf-8/);
  assert.match(anonymous.text, /请先登录主机/);
  assert.match(anonymous.text, /href="\/app\/"/);
  assert.equal((await send(port, 'GET', page, { host: 'elsewhere.test', cookie })).status, 403);
  for (const headers of [{ origin: 'https://evil.test' }, { 'sec-fetch-site': 'cross-site' }] as Record<string, string>[]) {
    const refused = await get(page, headers);
    assert.equal(refused.status, 403, JSON.stringify(headers));
    assert.match(refused.text, /请求来源不被允许/);
  }
  // The remote origin's D2 applies before any login, as on every other route.
  served.origins.setRemote({ origin: served.origins.remoteOrigin('polyforge.tail1234.ts.net'), login: 'owner@example.com' });
  assert.equal((await send(port, 'GET', page, { host: 'polyforge.tail1234.ts.net', cookie, 'tailscale-user-login': 'guest@example.com' })).status, 403);
  const opened = await get(page, { 'sec-fetch-site': 'same-origin' });
  assert.equal(opened.status, 200);
  assert.equal(opened.text, `<p>upstream GET ${page}</p>`);
});

test('addresses: a malformed port is 400, /preview/<port> moves to its slash, a port nobody listens on is a 404 listing the open ones', T, async t => {
  const { get, workspace } = await station(t);
  const { port: dev } = await upstream(t, join(workspace, 'demo', 'app'));
  for (const path of ['/preview', '/preview/', '/preview/abc/', '/preview/0/', '/preview/65536/', `/preview/0${dev}/`]) {
    const reply = await get(path);
    assert.equal(reply.status, 400, path);
    assert.match(reply.text, /预览地址的格式是 \/preview\/&lt;端口&gt;\//, path);
  }
  const moved = await get(`/preview/${dev}?a=1`);
  assert.equal(moved.status, 308);
  assert.equal(moved.headers.location, `/preview/${dev}/?a=1`);
  const idle = await freePort();
  const closed = await get(`/preview/${idle}/x`);
  assert.equal(closed.status, 404);
  assert.match(closed.text, new RegExp(`端口 ${idle} 上没有服务在监听`));
  assert.match(closed.text, new RegExp(`href="/preview/${dev}/"`));
  assert.match(closed.text, /--base \/preview\//);
  assert.match(closed.text, /<meta name="pf-preview-error" content="404">/);
  assert.match(closed.text, /服务跑在别的网络里/);
  assert.doesNotMatch(closed.text, /http-equiv="refresh"/);
});

test('the deny table: privileged ports, the ingress, the station, the built-in AIHub, the container engine and the station process\'s own listeners', T, async t => {
  const { port, get } = await station(t);
  const cases: [number, RegExp][] = [[80, /1024 以下的端口不转发/], [443, /1024 以下的端口不转发/], [1023, /1024 以下的端口不转发/],
    [30141, /主机自身的服务端口/], [30142, /主机自身的服务端口/], [8420, /主机自身的服务端口/], [47391, /主机自身的服务端口/], [port, /主机自身的服务端口/]];
  for (const [denied, why] of cases) {
    const reply = await get(`/preview/${denied}/`);
    assert.equal(reply.status, 403, String(denied));
    assert.match(reply.text, why, String(denied));
  }
});

test('forwarding keeps method, path, query and body; the dev server sees a local request without the hosts\' session cookies and proxy headers', T, async t => {
  const { port, cookie, workspace } = await station(t);
  const { port: dev } = await upstream(t, join(workspace, 'demo', 'app'));
  const path = `/preview/${dev}/a/echo?q=1&r=%20`;
  const post = () => send(port, 'POST', path, {
    host, cookie: `x=1; ${cookie}; pi_web_session_8444=another-host; y=2`, origin: primary, referer: `${primary}/preview/${dev}/page`, 'sec-fetch-site': 'same-origin',
    'x-forwarded-for': '192.0.2.1', 'x-forwarded-host': 'evil.test', 'x-forwarded-proto': 'https', forwarded: 'for=192.0.2.1',
    'tailscale-user-login': 'owner@example.com', 'x-real-ip': '192.0.2.1', 'idempotency-key': 'preview-key-1', 'content-type': 'text/plain',
    'x-custom': 'kept' }, 'hello');
  const first = await post();
  assert.equal(first.status, 200, first.text);
  const echo = JSON.parse(first.text);
  assert.equal(echo.method, 'POST');
  assert.equal(echo.url, path);
  assert.equal(echo.length, 5);
  const seen = new Map(pairs(echo.headers));
  assert.equal(seen.get('host'), `localhost:${dev}`);
  assert.equal(seen.get('origin'), `http://localhost:${dev}`);
  assert.equal(seen.get('referer'), `http://localhost:${dev}/preview/${dev}/page`);
  assert.equal(seen.get('cookie'), 'x=1; y=2');
  assert.equal(seen.get('idempotency-key'), 'preview-key-1');
  assert.equal(seen.get('x-custom'), 'kept');
  assert.equal(seen.get('content-type'), 'text/plain');
  for (const name of seen.keys()) assert.doesNotMatch(name, /^(x-forwarded-|forwarded$|tailscale-|x-real-ip$)/, name);
  // The station's request IDs never answer for the dev server: the same Idempotency-Key reaches it again.
  const second = JSON.parse((await post()).text);
  assert.equal(second.count, echo.count + 1);
  // Only the host's cookie: no Cookie header is left when it was the only one.
  const alone = JSON.parse((await send(port, 'GET', `/preview/${dev}/echo`, { host, cookie })).text);
  assert.equal(new Map(pairs(alone.headers)).has('cookie'), false);
});

test('large bodies stream both ways: a 20 MB download and a 5 MB upload arrive whole', T, async t => {
  const { port, cookie, get, workspace } = await station(t);
  const { port: dev } = await upstream(t, join(workspace, 'demo', 'app'));
  const download = await get(`/preview/${dev}/big?mb=20`);
  assert.equal(download.status, 200);
  assert.equal(download.body.length, 20 * 1024 * 1024);
  assert.equal(createHash('sha256').update(download.body).digest('hex'), createHash('sha256').update(Buffer.alloc(20 * 1024 * 1024, 7)).digest('hex'));
  const upload = Buffer.alloc(5 * 1024 * 1024, 3);
  const echo = JSON.parse((await send(port, 'PUT', `/preview/${dev}/echo`, { host, cookie, origin: primary, 'content-type': 'application/octet-stream' }, upload)).text);
  assert.equal(echo.method, 'PUT');
  assert.equal(echo.length, upload.length);
  assert.equal(echo.sha256, createHash('sha256').update(upload).digest('hex'));
});

test('answers pass through: status text, every Set-Cookie but the host\'s, a local redirect made relative; two headers that would reach the host page are dropped', T, async t => {
  const { get, workspace } = await station(t);
  const { port: dev } = await upstream(t, join(workspace, 'demo', 'app'));
  const headers = await get(`/preview/${dev}/headers`);
  assert.equal(headers.status, 201);
  assert.equal(headers.statusMessage, 'Made Here');
  assert.deepEqual(headers.headers['set-cookie'], ['a=1; Path=/', 'b=2']);
  assert.equal(headers.headers['service-worker-allowed'], undefined);
  assert.equal(headers.headers['clear-site-data'], undefined);
  assert.equal(headers.headers['x-kept'], 'yes');
  // The station's own no-store and nosniff stay off a dev server's answer that does not set them.
  const plain = await get(`/preview/${dev}/`);
  assert.equal(plain.headers['cache-control'], undefined);
  assert.equal(plain.headers['x-content-type-options'], undefined);
  // The host's own refusal pages keep them.
  const refusal = await get('/preview/80/');
  assert.equal(refusal.headers['cache-control'], 'no-store');
  assert.equal(refusal.headers['x-content-type-options'], 'nosniff');
  const redirect = await get(`/preview/${dev}/redirect`);
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.location, `/preview/${dev}/target?x=1`);
  assert.equal((await get(`/preview/${dev}/away`)).headers.location, 'https://example.com/elsewhere');
});

test('framing (PORTS): only a same-origin iframe of the host page loses the dev server\'s X-Frame-Options and CSP frame-ancestors', T, async t => {
  const { get, workspace } = await station(t);
  const { port: dev } = await upstream(t, join(workspace, 'demo', 'app'));
  const framed = { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' };
  const inTab = await get(`/preview/${dev}/framed`, framed);
  assert.equal(inTab.status, 200);
  assert.equal(inTab.headers['x-frame-options'], undefined);
  assert.equal(inTab.headers['content-security-policy'], "default-src 'self'; img-src *");
  assert.equal(inTab.headers['x-kept'], 'yes');
  // A policy with nothing but frame-ancestors goes whole.
  assert.equal((await get(`/preview/${dev}/framed?only=1`, framed)).headers['content-security-policy'], undefined);
  // A new tab, an address typed in (none), a native client (no Fetch Metadata) and an iframe the page did not open on the
  // same origin keep the dev server's own protection.
  for (const headers of [{ 'sec-fetch-dest': 'document', 'sec-fetch-site': 'same-origin' }, { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'none' },
    {}] as Record<string, string>[]) {
    const kept = await get(`/preview/${dev}/framed`, headers);
    assert.equal(kept.status, 200, JSON.stringify(headers));
    assert.equal(kept.headers['x-frame-options'], 'DENY', JSON.stringify(headers));
    assert.equal(kept.headers['content-security-policy'], "default-src 'self'; frame-ancestors 'none'; img-src *", JSON.stringify(headers));
  }
  // Another site's frame never gets this far: the gate refuses it.
  assert.equal((await get(`/preview/${dev}/framed`, { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'cross-site' })).status, 403);
});

test('a streamed answer arrives as it is written; a dev server that hangs up is a 502 page', T, async t => {
  const { port, cookie, get, workspace } = await station(t);
  const { port: dev } = await upstream(t, join(workspace, 'demo', 'app'));
  const chunks: string[] = [];
  const ended = new Promise<void>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: `/preview/${dev}/stream`, headers: { host, cookie } }, res => {
      assert.equal(res.headers['content-type'], 'text/event-stream');
      res.setEncoding('utf8');
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', resolve);
    });
    req.on('error', reject);
    req.end();
  });
  for (const until = Date.now() + 10_000; !chunks.join('').includes('data: first');) {
    assert.ok(Date.now() < until, 'the first event never arrived');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.doesNotMatch(chunks.join(''), /last/);
  assert.equal((await get(`/preview/${dev}/release`)).text, 'released');
  await ended;
  assert.equal(chunks.join(''), 'data: first\n\ndata: last\n\n');
  const gone = await get(`/preview/${dev}/hangup`);
  assert.equal(gone.status, 502);
  assert.match(gone.text, new RegExp(`连不上端口 ${dev} 上的服务`));
  // The host's page (PORTS): marked for the page's 网页 tab, retried every 5 s, a retry and a way back, the usual causes.
  assert.match(gone.text, /<meta name="pf-preview-error" content="502">/);
  assert.match(gone.text, /<meta http-equiv="refresh" content="5">/);
  assert.match(gone.text, new RegExp(`<a[^>]* href="/preview/${dev}/hangup">重试</a>`));
  assert.match(gone.text, /<a[^>]* href="\/app\/">返回主机<\/a>/);
  assert.match(gone.text, /服务没有启动或已经退出/);
  assert.match(gone.text, /prefers-color-scheme: dark/);
  // With a body on its way too (a 32 MB one: the next test but one).
  const posted = await send(port, 'POST', `/preview/${dev}/hangup`, { host, cookie, origin: primary, 'content-type': 'application/octet-stream' },
    Buffer.alloc(64 * 1024, 1));
  assert.equal(posted.status, 502);
  assert.match(posted.text, new RegExp(`连不上端口 ${dev} 上的服务`));
});

test('a dev server listening on ::1 only is reached there', T, async t => {
  const { get, workspace } = await station(t);
  let dev: number;
  try { ({ port: dev } = await upstream(t, join(workspace, 'v6'), '::1')); }
  catch (error) { return t.skip(`no ::1 here: ${error}`); }
  const reply = await get(`/preview/${dev}/`);
  assert.equal(reply.status, 200);
  assert.equal(reply.text, `<p>upstream GET /preview/${dev}/</p>`);
});

test('a listener on `::` that ::1 does not reach is reached at 127.0.0.1', T, async t => {
  // A dev server bound to 127.0.0.1 only, which the table (a stand-in /proc) reports on `::`: ::1 refuses, 127.0.0.1 answers.
  const dev = createServer((req, res) => res.end(`dev ${req.headers.host} ${req.url}`));
  dev.listen(0, '127.0.0.1');
  await once(dev, 'listening');
  later(t, () => dev.close());
  const { port } = dev.address() as AddressInfo;
  const root = await mkdtemp(join(tmpdir(), 'pf-preview-v6-'));
  later(t, () => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'proc', 'net'), { recursive: true });
  await mkdir(join(root, 'proc', 'self', 'fd'), { recursive: true });
  await writeFile(join(root, 'proc', 'net', 'tcp'), 'header\n');
  await writeFile(join(root, 'proc', 'net', 'tcp6'), `header\n   0: ${'0'.repeat(32)}:${port.toString(16).toUpperCase().padStart(4, '0')} ${'0'.repeat(32)}:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 777 1\n`);
  const preview = createPreview({ denied: [], workspace: root, proc: join(root, 'proc'), uid: 1000 });
  const front = createServer((req, res) => void preview.serve(req, res, new URL(req.url!, 'http://front.test'), new URL('http://front.test')));
  front.listen(0, '127.0.0.1');
  await once(front, 'listening');
  later(t, () => front.close());
  const reply = await send((front.address() as AddressInfo).port, 'GET', `/preview/${port}/x`, { host: 'front.test' });
  assert.equal(reply.status, 200, reply.text);
  assert.equal(reply.text, `dev localhost:${port} /preview/${port}/x`);
});

test('a dev server that hangs up while a 32 MB upload still arrives: the rest is read and dropped, the browser gets the 502 page', T, async t => {
  const dev = createServer(req => void req.socket.destroy());
  dev.listen(0, '127.0.0.1');
  await once(dev, 'listening');
  later(t, () => dev.close());
  const { port } = dev.address() as AddressInfo;
  const root = await mkdtemp(join(tmpdir(), 'pf-preview-hangup-'));
  later(t, () => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'proc', 'net'), { recursive: true });
  await mkdir(join(root, 'proc', 'self', 'fd'), { recursive: true });
  await writeFile(join(root, 'proc', 'net', 'tcp'), `header\n   0: 0100007F:${port.toString(16).toUpperCase().padStart(4, '0')} 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 778 1\n`);
  const preview = createPreview({ denied: [], workspace: root, proc: join(root, 'proc'), uid: 1000 });
  const front = createServer((req, res) => void preview.serve(req, res, new URL(req.url!, 'http://front.test'), new URL('http://front.test')));
  front.listen(0, '127.0.0.1');
  await once(front, 'listening');
  later(t, () => front.close());
  for (const size of [64 * 1024, 4 * 1024 * 1024, 32 * 1024 * 1024]) {
    const reply = await send((front.address() as AddressInfo).port, 'POST', `/preview/${port}/up`, { host: 'front.test' }, Buffer.alloc(size, 1));
    assert.equal(reply.status, 502, String(size));
  }
});

test('WebSocket: the upgrade is forwarded under the same checks, a refusal passes through, other upgrades stay plain requests', T, async t => {
  const { port, cookie, workspace } = await station(t);
  const { port: dev } = await upstream(t, join(workspace, 'demo', 'app'));
  const ws = await openWebSocket(port, `/preview/${dev}/ws?token=1`, { host, cookie, origin: primary });
  assert.ok(ws.upgraded, JSON.stringify(ws));
  later(t, () => ws.socket.destroy());
  assert.deepEqual(JSON.parse(await ws.next()), { host: `localhost:${dev}`, origin: `http://localhost:${dev}`, cookie: null });
  ws.send('hi');
  assert.equal(await ws.next(), 'echo:hi');
  ws.send('again');
  assert.equal(await ws.next(), 'echo:again');

  const anonymous = await openWebSocket(port, `/preview/${dev}/ws`, { host, origin: primary });
  assert.equal(anonymous.status, 401);
  assert.equal((await openWebSocket(port, `/preview/${dev}/ws`, { host, cookie, origin: 'https://evil.test' })).status, 403);
  assert.equal((await openWebSocket(port, `/preview/${dev}/ws`, { host: 'elsewhere.test', cookie, origin: primary })).status, 403);
  assert.equal((await openWebSocket(port, '/preview/8420/ws', { host, cookie, origin: primary })).status, 403);
  const refused = await openWebSocket(port, `/preview/${dev}/refuse`, { host, cookie, origin: primary });
  assert.equal(refused.status, 400);
  assert.equal(refused.upgraded === false && refused.body, 'refused');
  // Anything else asking for an upgrade is answered as the plain request it also is.
  const plain = await openWebSocket(port, '/api/web-auth', { host, cookie });
  assert.equal(plain.upgraded, false);
  assert.equal(plain.status, 200);
  assert.equal(plain.upgraded === false && JSON.parse(plain.body).authenticated, true);
});

test('open previews hold no maintenance: the lease is taken beside an open WebSocket, and previews still answer under it', T, async t => {
  const { port, cookie, get, workspace } = await station(t);
  const { port: dev } = await upstream(t, join(workspace, 'demo', 'app'));
  const ws = await openWebSocket(port, `/preview/${dev}/ws`, { host, cookie, origin: primary });
  assert.ok(ws.upgraded);
  later(t, () => ws.socket.destroy());
  const maintenance = (action: string) => send(port, 'POST', '/api/workstation/maintenance', { host, cookie, origin: primary,
    'content-type': 'application/json' }, JSON.stringify({ action }));
  const entered = await maintenance('enter');
  assert.equal(entered.status, 200, entered.text);
  assert.equal((await get(`/preview/${dev}/`)).status, 200);
  const echo = await send(port, 'POST', `/preview/${dev}/echo`, { host, cookie, origin: primary }, 'x');
  assert.equal(echo.status, 200, echo.text);
  ws.send('during');
  assert.equal(await ws.next(), JSON.stringify({ host: `localhost:${dev}`, origin: `http://localhost:${dev}`, cookie: null }));
  assert.equal(await ws.next(), 'echo:during');
  assert.equal((await maintenance('leave')).status, 200);
});

test('the station\'s close ends the open WebSocket tunnels', T, async t => {
  const { port, cookie, served, workspace } = await station(t);
  const { port: dev } = await upstream(t, join(workspace, 'demo', 'app'));
  const ws = await openWebSocket(port, `/preview/${dev}/ws`, { host, cookie, origin: primary });
  assert.ok(ws.upgraded);
  const closed = once(ws.socket, 'close');
  await served.close();
  await closed;
});

test('GET /api/preview/ports lists the open ports with their process and folder, behind the login', T, async t => {
  const { port, cookie, get, workspace } = await station(t);
  const { port: dev } = await upstream(t, join(workspace, 'demo', 'app'));
  const listed = await get('/api/preview/ports');
  assert.equal(listed.status, 200, listed.text);
  const { ports } = JSON.parse(listed.text) as { ports: { port: number; process: string | null; cwd: string | null }[] };
  assert.deepEqual(ports.find(row => row.port === dev), { port: dev, process: `node preview-upstream.mjs 127.0.0.1`, cwd: 'demo/app', owner: null });
  assert.equal(ports.some(row => row.port === port), false, 'the station\'s own port is not listed');
  assert.equal((await send(port, 'GET', '/api/preview/ports', { host })).status, 401);
  assert.equal((await get('/api/preview/ports?x=1')).status, 400);
  assert.equal((await send(port, 'POST', '/api/preview/ports', { host, cookie, origin: primary })).status, 405);
});
