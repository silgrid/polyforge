// server: the station's socket face — one station
// per socket, born 0600, a kill -9's stale socket cleaned at the next start; the wire as a raw node:net client sees
// it (Content-Length, chunked and close-delimited answers, a half-closed client's slow answer); the token guard over
// the real socket. Run it in a network namespace (tools/netns-run.sh); every socket lives in a fresh temp dir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { spawn } from 'node:child_process';
import { lstat, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TokenRegistry, type Claims } from '@polyforge/identity';
import { STATION_ROUTES } from '../../src/engine/station.ts';
import { DEFAULT_PROFILE, answerJSON, type Identity, type RouteRequest } from '@polyforge/contract/host';
import { Router } from '@polyforge/identity';
import { listenStation, type StationServer } from '../../src/faces/socket.ts';

const T = { timeout: 20_000 };
const step: Claims = { cell: DEFAULT_PROFILE, wi: 'wi_a', step: 's1', round: 1, spawnN: 1, kind: 'step' };
const task: Claims = { cell: DEFAULT_PROFILE, wi: 'wi_t', step: 'task_7', round: 0, spawnN: 1, kind: 'task' };

async function tempSocket(): Promise<{ dir: string; sock: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'pf-e0-'));
  return { dir, sock: join(dir, 'daemon.sock') };
}

function describe(id: Identity): string {
  return id.kind === 'user' ? `user:${id.profile}` : `${id.kind}:${id.claims.wi}`;
}

/** Every row answers who it served; GET /big answers `n` bytes; POST /jobs/{wi}/wrap sleeps `ms` first. */
function router(): Router {
  const r = new Router({ hubs: { resolve: (profile: string) => ({ profile }) } });
  for (const row of STATION_ROUTES) {
    r.registerRoute(row.method, row.path, row.scope, async (q: RouteRequest) => {
      if (row.path === '/jobs/{wi}/wrap') await new Promise((res) => setTimeout(res, Number(new URLSearchParams(q.rawQuery).get('ms') ?? 0)));
      if (row.path === '/jobs/{wi}/artifact') return answerJSON(200, JSON.stringify('x'.repeat(Number(new URLSearchParams(q.rawQuery).get('n')))));
      return answerJSON(200, JSON.stringify({ route: `${row.scope} ${row.method} ${row.path}`, who: describe(q.identity), cell: q.hub?.profile ?? null }));
    });
  }
  return r;
}

interface Raw {
  status: number;
  headers: Record<string, string>;
  /** how the body was delimited */
  framing: 'content-length' | 'chunked' | 'close';
  body: string;
}

/** A raw exchange: write the request (half-close after it when asked), read to EOF, decode the framing. */
function exchange(sock: string, request: string, opts: { halfClose?: boolean } = {}): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const c = connect(sock);
    const chunks: Buffer[] = [];
    c.on('data', (d) => chunks.push(d));
    c.on('error', reject);
    c.on('close', () => {
      const raw = Buffer.concat(chunks).toString('latin1');
      const at = raw.indexOf('\r\n\r\n');
      if (at < 0) return reject(new Error(`no answer head: ${JSON.stringify(raw)}`));
      const [line, ...hs] = raw.slice(0, at).split('\r\n');
      const headers: Record<string, string> = {};
      for (const h of hs) headers[h.slice(0, h.indexOf(':')).toLowerCase()] = h.slice(h.indexOf(':') + 1).trim();
      let rest = raw.slice(at + 4);
      let framing: Raw['framing'] = 'close';
      let body = rest;
      if (headers['transfer-encoding'] === 'chunked') {
        framing = 'chunked';
        body = '';
        for (;;) {
          const nl = rest.indexOf('\r\n');
          const n = parseInt(rest.slice(0, nl), 16);
          if (n === 0) break;
          body += rest.slice(nl + 2, nl + 2 + n);
          rest = rest.slice(nl + 2 + n + 2);
        }
      } else if (headers['content-length'] !== undefined) {
        framing = 'content-length';
        body = rest.slice(0, Number(headers['content-length']));
      }
      resolve({ status: Number(line!.split(' ')[1]), headers, framing, body: Buffer.from(body, 'latin1').toString('utf8') });
    });
    c.on('connect', () => {
      c.write(request);
      if (opts.halfClose) c.end();
    });
  });
}

function req(method: string, path: string, headers: Record<string, string> = {}, body = '', version = '1.1'): string {
  const hs = Object.entries({ Host: 'daemon', Connection: 'close', ...headers });
  if (body !== '' || method === 'POST') hs.push(['Content-Length', String(Buffer.byteLength(body))]);
  return `${method} ${path} HTTP/${version}\r\n${hs.map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n${body}`;
}

async function withStation(fn: (s: StationServer, tokens: TokenRegistry) => Promise<void>): Promise<void> {
  const { dir, sock } = await tempSocket();
  try {
    const tokens = new TokenRegistry();
    const s = await listenStation({ socket: sock, router: router(), tokens });
    try {
      await fn(s, tokens);
    } finally {
      await s.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('the socket is born 0600 and close removes it', T, async () => {
  const { dir } = await tempSocket();
  try {
    await writeFile(join(dir, 'before'), '', { mode: 0o666 });
    const s = await listenStation({ socket: join(dir, 'nested', 'daemon.sock'), router: router(), tokens: new TokenRegistry() });
    let closed = false;
    try {
      const st = await stat(s.socket);
      assert.ok(st.isSocket());
      assert.equal(st.mode & 0o777, 0o600);
      // the parent is made before the umask narrows (Go MkdirAll 0755), and the umask is the process's own again after
      const before = (await stat(join(dir, 'before'))).mode & 0o777;
      assert.equal((await stat(join(dir, 'nested'))).mode & 0o777, 0o755 & (before | 0o111));
      await writeFile(join(dir, 'after'), '', { mode: 0o666 });
      assert.equal((await stat(join(dir, 'after'))).mode & 0o777, before);
      await s.close();
      closed = true;
      await assert.rejects(lstat(s.socket), { code: 'ENOENT' });
    } finally {
      if (!closed) await s.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a second station on a live socket refuses to start; the first keeps serving', T, async () => {
  await withStation(async (s) => {
    await assert.rejects(listenStation({ socket: s.socket, router: router(), tokens: new TokenRegistry() }), new RegExp(`another station is listening on ${s.socket}`));
    const r = await exchange(s.socket, req('GET', '/status'));
    assert.equal(r.status, 200);
  });
});

test('a kill -9 leaves a stale socket; the next start removes it and serves', T, async () => {
  const { dir, sock } = await tempSocket();
  const fixture = fileURLToPath(new URL('./fixtures/listen.ts', import.meta.url));
  const child = spawn(process.execPath, ['--conditions=source', fixture, sock], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout!.on('data', (d: Buffer) => (d.toString().includes('ready') ? resolve() : undefined));
      child.once('exit', (code) => reject(new Error(`fixture exited ${code}`)));
    });
    // the fixture's router serves no row: its 404 proves it serves the socket
    assert.equal((await exchange(sock, req('GET', '/status'))).status, 404);
    const gone = new Promise((r) => child.once('exit', r));
    child.kill('SIGKILL');
    await gone;
    assert.ok((await lstat(sock)).isSocket(), 'the killed station left its socket file');
    const s = await listenStation({ socket: sock, router: router(), tokens: new TokenRegistry() });
    try {
      assert.equal((await exchange(sock, req('GET', '/status'))).status, 200);
    } finally {
      await s.close();
    }
  } finally {
    child.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
});

test('a file at the socket path that is not a socket is left alone and the start refused', T, async () => {
  const { dir, sock } = await tempSocket();
  try {
    await writeFile(sock, 'keep me');
    await assert.rejects(listenStation({ socket: sock, router: router(), tokens: new TokenRegistry() }), new RegExp(`${sock} exists and is not a socket`));
    assert.equal(await readFile(sock, 'utf8'), 'keep me');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a client that half-closes after its request still gets a slow answer', T, async () => {
  await withStation(async (s) => {
    const r = await exchange(s.socket, req('POST', '/jobs/wi_1/wrap?ms=300', { 'Content-Type': 'application/json' }, '{}'), { halfClose: true });
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.body), { route: 'cell POST /jobs/{wi}/wrap', who: 'user:', cell: 'default' });
  });
});

/** A caller in a process of its own that sends `request` and then only reads; resolves once `sees` came back ('' = once it sent). */
async function caller(sock: string, request: string, sees = '') {
  const child = spawn(process.execPath, ['-e', `const c = require('node:net').connect(process.argv[1]);
    c.on('connect', () => c.write(process.argv[2], () => process.stdout.write('sent'))); c.pipe(process.stdout);`, sock, request], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', chunk => { out += chunk; if (out.includes(sees || 'sent')) resolve(); });
    child.once('exit', () => reject(new Error(`caller ended: ${out}`)));
  });
  return child;
}

/** One route whose handler waits for `answer`, and what its request's signal did. */
async function waitingStation(t: { after(fn: () => Promise<void>): void }, hold = false, path = '/ops/exclusive') {
  const { dir, sock } = await tempSocket();
  const r = new Router({ hubs: { resolve: (profile: string) => ({ profile }) } });
  const arrived = Promise.withResolvers<void>(), answer = Promise.withResolvers<void>(), gone = Promise.withResolvers<void>();
  r.registerRoute('POST', path, 'host', async q => {
    q.signal.addEventListener('abort', () => gone.resolve(), { once: true });
    arrived.resolve();
    await answer.promise;
    return { ...answerJSON(200, '{"granted":true}'), ...(hold && { hold }) };
  });
  const tokens = new TokenRegistry();
  const s = await listenStation({ socket: sock, router: r, tokens });
  // A step's operations take a step's token.
  const headers: Record<string, string> = path.startsWith('/step/') ? { Authorization: 'Bearer ' + tokens.mint(step) } : {};
  let closed: Promise<void> | undefined;
  const close = () => closed ??= s.close();
  t.after(async () => { answer.resolve(); await close(); await rm(dir, { recursive: true, force: true }); });
  return { close, sock, headers, arrived: arrived.promise, answer: () => answer.resolve(), gone: gone.promise };
}

test('a caller killed while it waits for its turn on the host ends the request', T, async t => {
  for (const [path, body] of [['/ops/exclusive', '{}'], ['/step/run', '{"phase":"begin"}']] as const) {
    const w = await waitingStation(t, false, path);
    const child = await caller(w.sock, req('POST', path, w.headers, body));
    await w.arrived;
    child.kill('SIGKILL');
    await w.gone;
  }
});

test('any other request goes on without its caller', T, async t => {
  for (const [path, body] of [['/run/sync', '{"wi":"wi_1"}'], ['/run/start', '{"wi":"wi_1"}'], ['/step/run', '{"phase":"end"}'], ['/step/run', '{']] as const) {
    const w = await waitingStation(t, false, path);
    const child = await caller(w.sock, req('POST', path, w.headers, body));
    await w.arrived;
    let gone = false;
    void w.gone.then(() => { gone = true; });
    child.kill('SIGKILL');
    await new Promise(resolve => child.once('exit', resolve));
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(gone, false, `${path} ${body}`);
  }
});

test('a held answer sends its body at once and stays open until the caller is killed or the station closes', T, async t => {
  for (const end of ['kill', 'close'] as const) {
    const w = await waitingStation(t, true);
    const calling = caller(w.sock, req('POST', '/ops/exclusive', {}, '{}'), 'granted');
    await w.arrived;
    w.answer();
    const child = await calling;
    t.after(async () => { child.kill('SIGKILL'); });
    let gone = false;
    void w.gone.then(() => { gone = true; });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(gone, false, 'open while the caller lives');
    if (end === 'kill') child.kill('SIGKILL'); else await w.close();
    await w.gone;
  }
});

test('every answer is framed by Content-Length, large or small, HTTP/1.1 or 1.0 (dev.30 P4)', T, async () => {
  await withStation(async (s) => {
    const small = await exchange(s.socket, req('GET', '/jobs/w/artifact?n=10'));
    assert.equal(small.framing, 'content-length');
    assert.equal(small.body, JSON.stringify('x'.repeat(10)) + '\n');
    assert.equal(small.headers['content-type'], 'application/json');
    const big = await exchange(s.socket, req('GET', '/jobs/w/artifact?n=5000'));
    assert.equal(big.framing, 'content-length');
    assert.equal(big.headers['transfer-encoding'], undefined);
    assert.equal(big.body, JSON.stringify('x'.repeat(5000)) + '\n');
    const old = await exchange(s.socket, req('GET', '/jobs/w/artifact?n=5000', {}, '', '1.0'));
    assert.equal(old.framing, 'content-length');
    assert.equal(old.body, JSON.stringify('x'.repeat(5000)) + '\n');
    const head = await exchange(s.socket, req('HEAD', '/jobs/w/artifact?n=10'));
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
  });
});

test('an absolute-form request target is not served: 400 (dev.30 P4; every client sends the origin form)', T, async () => {
  await withStation(async (s) => {
    const r = await exchange(s.socket, req('GET', 'http://daemon/status'));
    assert.deepEqual([r.status, r.body], [400, '400 Bad Request']);
  });
});

test('the token guard enforces the route matrix over the socket', T, async () => {
  await withStation(async (s, tokens) => {
    const stepH = { Authorization: 'Bearer ' + tokens.mint(step) };
    const taskH = { Authorization: 'Bearer ' + tokens.mint(task) };
    const forged = { Authorization: 'Bearer pfst_' + 'A'.repeat(43) };
    const send = (m: string, p: string, h: Record<string, string> = {}) => exchange(s.socket, req(m, p, h, m === 'POST' ? '{}' : ''));
    // user face
    assert.deepEqual(JSON.parse((await send('POST', '/jobs/wi_a/claim', { 'X-PF-Profile': 'alpha' })).body), { route: 'cell POST /jobs/{wi}/claim', who: 'user:alpha', cell: 'alpha' });
    // step: every GET, POST /step/call; its Cell is the token's, X-PF-Profile ignored
    assert.deepEqual(JSON.parse((await send('GET', '/jobs/wi_a/watch', { ...stepH, 'X-PF-Profile': 'alpha' })).body), { route: 'cell GET /jobs/{wi}/watch', who: 'step:wi_a', cell: 'default' });
    assert.equal((await send('GET', '/status', stepH)).status, 200);
    assert.equal((await send('POST', '/step/call', stepH)).status, 200);
    const sub = await send('POST', '/jobs/wi_a/claim', stepH);
    assert.equal(sub.status, 403);
    assert.deepEqual(JSON.parse(sub.body), {
      code: 'DAEMON-403',
      detail: 'POST /jobs/wi_a/claim refused: the caller (step s1, spawn 1) belongs to the step process tree of work item wi_a — a step agent must never drive the daemon; only a human session may',
    });
    assert.match(JSON.parse((await send('POST', '/jobs/wi_a/answer', stepH)).body).detail, /^answer refused: .* \(polyforge#122\)$/);
    assert.equal((await send('GET', '/aihub/api/v1/memories', stepH)).status, 403);
    assert.equal((await send('GET', '/profiles', stepH)).status, 403);
    // task: reads, /task/memories/*
    assert.equal((await send('GET', '/task/memories/search?q=x', taskH)).status, 200);
    assert.equal((await send('POST', '/step/call', taskH)).status, 403);
    assert.equal((await send('POST', '/task/cancel/t1', taskH)).status, 403);
    // a forged token never falls back to the user face, not even for a read
    const f = await send('GET', '/status', forged);
    assert.equal(f.status, 403);
    assert.equal(JSON.parse(f.body).code, 'DAEMON-403');
    assert.equal((await send('GET', '/jobs/wi_a/watch', { Authorization: '' })).status, 403);
    // the dispatch ends: its token is dead at once
    tokens.revokeDispatch('wi_a', 's1', 1);
    const after = await send('GET', '/jobs/wi_a/watch', stepH);
    assert.equal(after.status, 403);
    assert.match(JSON.parse(after.body).detail, /names no live dispatch/);
  });
});

test('the CLI station client makes a round trip through udsTransport', T, async (t) => {
  const transport = await import('../../../pf/src/transport/index.ts');
  await withStation(async (s, tokens) => {
    let engine;
    try {
      engine = transport.udsTransport({ socket: s.socket, profile: 'alpha' });
    } catch (e) {
      if (String(e).includes('unimplemented: udsTransport')) return t.skip('C0 udsTransport is not merged yet');
      throw e;
    }
    const res = await engine.request({ method: 'POST', path: '/jobs/wi_a/claim', body: Buffer.from('{}') });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(Buffer.from(res.body).toString()), { route: 'cell POST /jobs/{wi}/claim', who: 'user:alpha', cell: 'alpha' });
    const asStep = transport.udsTransport({ socket: s.socket, profile: 'alpha', token: tokens.mint(step) });
    const refused = await asStep.request({ method: 'POST', path: '/jobs/wi_a/claim', body: Buffer.from('{}') });
    assert.equal(refused.status, 403);
  });
});
