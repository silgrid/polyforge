// carries: apps/workstation/launcher/segfetch.mjs
// Every case talks to a local HTTP(S) server, so the suite runs in a private network namespace with only lo up:
// run as `node --test workstation/launcher/test/segfetch.test.mjs`; the outer test re-executes this file under
// `unshare --map-root-user --net` (and generates a throwaway TLS certificate for the HTTPS case).
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createSecureServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { reasons, segfetch } from '../segfetch.mjs';
import { proxyVariables, startProxy } from './proxy.mjs';

const self = fileURLToPath(import.meta.url);
const here = dirname(self);
const MiB = 1024 * 1024;
const fast = [5, 5, 5, 5, 5, 5];

if (process.env.SEGFETCH_TEST_NETNS !== '1') {
  const isolated = process.platform === 'linux' && spawnSync('unshare', ['--map-root-user', '--net', 'sh', '-c',
    'ip link set lo up'], { stdio: 'ignore' }).status === 0;
  test('segfetch suite in a private network namespace (lo only)', { skip: !isolated && 'needs unshare --map-root-user --net and ip' }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'segfetch-tls-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const env = { ...process.env, SEGFETCH_TEST_NETNS: '1' };
    delete env.NODE_TEST_CONTEXT;
    for (const name of proxyVariables) delete env[name]; // the cases set their own
    if (spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0) {
      execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
        '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:channel.invalid', '-days', '1',
        '-keyout', join(root, 'key.pem'), '-out', join(root, 'cert.pem')], { stdio: 'ignore' });
      env.NODE_EXTRA_CA_CERTS = join(root, 'cert.pem');
      env.SEGFETCH_TEST_TLS = root;
    }
    const child = spawn('unshare', ['--map-root-user', '--net', 'sh', '-c', 'ip link set lo up && exec "$0" "$@"',
      process.execPath, '--test-reporter=spec', self], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const code = await new Promise(resolve => child.once('exit', resolve));
    for (const line of output.trimEnd().split('\n')) t.diagnostic(line);
    assert.equal(code, 0, output);
  });
} else {
  suite();
}

// A Range-capable file server with knobs for every failure the downloader must survive.
async function serve(t, files, options = {}) {
  const log = [];
  const state = { active: 0, maxActive: 0, sockets: new Set(), served: 0, requests: 0, rangeRequests: 0 };
  const handler = async (req, res) => {
    const index = state.requests++;
    const range = req.headers.range;
    const entry = { url: req.url, range, httpVersion: req.httpVersion, socket: req.socket.remotePort, bytes: 0 };
    log.push(entry);
    const file = files[req.url];
    const override = options.status?.(req, index, entry);
    if (override) {
      res.writeHead(override, override >= 300 && override < 400 ? { location: '/elsewhere' } : {});
      return res.end();
    }
    if (!file) { res.writeHead(404); return res.end(); }
    let body = options.body?.(req, index) ?? file;
    let start = 0;
    let end = body.length - 1;
    let headers = { 'accept-ranges': options.range === false ? 'none' : 'bytes' };
    const m = /^bytes=(\d+)-(\d+)?$/.exec(range ?? '');
    const honour = m && options.range !== false && !(options.rangeLostAfter !== undefined && range !== 'bytes=0-0' &&
      state.rangeRequests++ >= options.rangeLostAfter);
    if (honour) {
      start = Number(m[1]);
      end = Math.min(m[2] === undefined ? end : Number(m[2]), body.length - 1);
      const shift = options.badRange && range !== 'bytes=0-0' ? 1 : 0;
      headers['content-range'] = `bytes ${start + shift}-${end + shift}/${body.length}`;
      res.writeHead(206, { ...headers, ...(options.chunked ? {} : { 'content-length': end - start + 1 }) });
    } else {
      res.writeHead(200, { ...headers, ...(options.chunked ? {} : { 'content-length': body.length }) });
    }
    const chunk = options.chunk ?? 64 * 1024;
    let closed = false;
    res.on('close', () => { closed = true; });
    for (let at = start; at <= end && !closed;) {
      if (options.stallAt !== undefined && at >= options.stallAt && options.stallAt <= end &&
          (options.stallTimes === undefined || options.stallTimes-- > 0)) {
        await new Promise(resolve => res.once('close', resolve));
        break;
      }
      let stop = Math.min(end + 1, at + chunk);
      if (options.stallAt !== undefined && at < options.stallAt && stop > options.stallAt) stop = options.stallAt;
      let piece = body.subarray(at, stop);
      if (options.corrupt !== undefined && options.corrupt(index) && options.corruptAt >= at && options.corruptAt < stop) {
        piece = Buffer.from(piece);
        piece[options.corruptAt - at] ^= 0xff;
      }
      if (options.cut && range !== 'bytes=0-0' && at > start && at - start >= options.cut.after && options.cut.times > 0) {
        options.cut.times--;
        res.destroy();
        break;
      }
      if (!res.write(piece)) {
        await new Promise(resolve => {
          const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
          res.on('drain', done);
          res.on('close', done);
        });
      }
      entry.bytes += piece.length;
      state.served += piece.length;
      at = stop;
      if (options.interval) await delay(options.interval);
    }
    if (!closed) res.end();
  };
  const tls = options.tls;
  const server = tls ? createSecureServer({ ...tls, allowHTTP1: true }, handler) : createServer(handler);
  const sockets = [];
  server.on(tls ? 'secureConnection' : 'connection', socket => {
    sockets.push(socket);
    state.active++;
    state.maxActive = Math.max(state.maxActive, state.active);
    socket.once('close', () => { state.active--; });
  });
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(() => new Promise(resolve => { for (const socket of sockets) socket.destroy(); server.close(resolve); }));
  const origin = `${tls ? 'https' : 'http'}://127.0.0.1:${server.address().port}`;
  return { origin, url: path => `${origin}${path}`, log, state, sockets,
    reset() { log.length = 0; state.served = 0; state.maxActive = state.active; } };
}

function describe(bytes) {
  return { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

async function workdir(t) {
  const root = await mkdtemp(join(tmpdir(), 'segfetch-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function exists(path) {
  try { await stat(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function partLengths(dest, sha256) {
  const dir = `${dest}.d/${sha256}`;
  let total = 0;
  for (const name of await readdir(dir)) if (/^\d+$/.test(name)) total += (await stat(join(dir, name))).size;
  return total;
}

function rejectsWith(promise, code) {
  return assert.rejects(promise, error => { assert.equal(error.code, code); assert.equal(error.message, code); return true; });
}

async function assertFailedClean(dest, sha256) {
  assert.equal(await exists(dest), false, 'no file at the target');
  assert.equal(await exists(`${dest}.d/${sha256}/out`), false, 'no joined file left');
}

function suite() {
  const big = randomBytes(12 * MiB);
  const bigInfo = describe(big);
  const small = randomBytes(300 * 1024);
  const smallInfo = describe(small);

  test('reason codes are fixed kebab-case strings', () => {
    assert.ok(reasons.length >= 10);
    for (const code of reasons) assert.match(code, /^download-[a-z0-9-]+$/);
  });

  test('rejects bad input and oversized files before any request', async t => {
    const dir = await workdir(t);
    const dest = join(dir, 'f');
    await rejectsWith(segfetch({ urls: ['ftp://x/y'], ...bigInfo, dest }), 'download-input-invalid');
    await rejectsWith(segfetch({ urls: ['http://127.0.0.1:1/'], size: 1, sha256: 'ABC', dest }), 'download-input-invalid');
    await rejectsWith(segfetch({ urls: ['http://127.0.0.1:1/'], ...bigInfo, dest, backoffMs: [], proxyEnv: 'HTTP_PROXY=x' }), 'download-input-invalid');
    const server = await serve(t, { '/f': big });
    await rejectsWith(segfetch({ urls: [server.url('/f')], ...bigInfo, dest, maxSize: MiB }), 'download-too-large');
    assert.equal(server.log.length, 0);
    const controller = new AbortController();
    controller.abort();
    await rejectsWith(segfetch({ urls: [server.url('/f')], ...bigInfo, dest, signal: controller.signal }), 'download-aborted');
    assert.equal(server.log.length, 0);
  });

  test('happy path: probe, 10 parallel HTTP/1.1 connections, verified atomic rename, stale sha dirs dropped', async t => {
    const server = await serve(t, { '/f': big }, { interval: 5 });
    const dir = await workdir(t);
    const dest = join(dir, 'bundle.zip');
    await mkdir(join(`${dest}.d`, 'a'.repeat(64)), { recursive: true });
    await writeFile(join(`${dest}.d`, 'a'.repeat(64), '0'), 'stale');
    const progress = [];
    const stats = await segfetch({ urls: [server.url('/f')], ...bigInfo, dest, onProgress: p => progress.push(p) });
    assert.deepEqual(await readFile(dest), big);
    assert.equal(await exists(`${dest}.d`), false);
    assert.equal(stats.mode, 'segmented');
    assert.equal(stats.segments, 10);
    assert.equal(server.log[0].range, 'bytes=0-0');
    const data = server.log.slice(1);
    assert.equal(data.length, 10);
    assert.equal(new Set(data.map(entry => entry.socket)).size, 10, 'one TCP connection per segment');
    assert.ok(server.state.maxActive >= 10, `max concurrent connections ${server.state.maxActive}`);
    assert.ok(server.log.every(entry => entry.httpVersion === '1.1'));
    assert.equal(data.reduce((sum, entry) => sum + entry.bytes, 0), big.length, 'every byte fetched once');
    const last = progress.at(-1);
    assert.equal(last.received, big.length);
    assert.equal(last.total, big.length);
    assert.ok(progress.every((p, i) => i === 0 || p.received >= progress[i - 1].received));
    assert.ok(progress.some(p => p.bytesPerSecond > 0));
  });

  test('HTTPS offers only http/1.1 to an h2-capable server and still opens 10 connections',
    { skip: !process.env.SEGFETCH_TEST_TLS && 'needs openssl for a test certificate' }, async t => {
      const root = process.env.SEGFETCH_TEST_TLS;
      const tls = { key: await readFile(join(root, 'key.pem')), cert: await readFile(join(root, 'cert.pem')) };
      const server = await serve(t, { '/f': big }, { tls, interval: 5 });
      const dest = join(await workdir(t), 'f');
      const stats = await segfetch({ urls: [server.url('/f')], ...bigInfo, dest });
      assert.equal(stats.mode, 'segmented');
      assert.deepEqual(await readFile(dest), big);
      assert.ok(server.log.every(entry => entry.httpVersion === '1.1'), JSON.stringify(server.log.map(e => e.httpVersion)));
      assert.ok(server.sockets.every(socket => socket.alpnProtocol === 'http/1.1'));
      assert.ok(server.state.maxActive >= 10);
    });

  test('10 connections beat one stream under a per-connection rate limit', async t => {
    const file = randomBytes(8 * MiB);
    const info = describe(file);
    const server = await serve(t, { '/f': file }, { chunk: 32 * 1024, interval: 8 }); // ≈ 4 MB/s per connection
    const dir = await workdir(t);
    const multi = await segfetch({ urls: [server.url('/f')], ...info, dest: join(dir, 'a') });
    const single = await segfetch({ urls: [server.url('/f')], ...info, dest: join(dir, 'b'), connections: 1 });
    assert.equal(single.mode, 'single');
    t.diagnostic(`segmented ${multi.ms} ms, single ${single.ms} ms`);
    assert.ok(multi.ms * 3 < single.ms, `segmented ${multi.ms} ms vs single ${single.ms} ms`);
  });

  test('resumes after the process is killed mid-way: only missing bytes are fetched again', async t => {
    const server = await serve(t, { '/f': big }, { chunk: 16 * 1024, interval: 20 });
    const dir = await workdir(t);
    const dest = join(dir, 'f');
    const child = spawn(process.execPath, [join(here, '..', 'segfetch.mjs'), server.url('/f'), String(big.length), bigInfo.sha256, dest],
      { stdio: 'ignore' });
    const exited = new Promise(resolve => child.once('exit', resolve));
    for (let i = 0; i < 400; i++) {
      await delay(25);
      if (await exists(`${dest}.d/${bigInfo.sha256}`) && await partLengths(dest, bigInfo.sha256) > 3 * MiB) break;
    }
    child.kill('SIGKILL');
    await exited;
    const kept = await partLengths(dest, bigInfo.sha256);
    assert.ok(kept > 3 * MiB && kept < big.length, `kept ${kept}`);
    assert.equal(await exists(dest), false);
    server.reset();
    const stats = await segfetch({ urls: [server.url('/f')], ...bigInfo, dest });
    assert.deepEqual(await readFile(dest), big);
    assert.equal(stats.resumedBytes, kept);
    const fetched = server.log.filter(entry => entry.range !== 'bytes=0-0').reduce((sum, entry) => sum + entry.bytes, 0);
    assert.equal(fetched, big.length - kept);
    assert.equal(await exists(`${dest}.d`), false);
  });

  test('AbortSignal stops all connections, leaves no target, and the next run resumes', async t => {
    const server = await serve(t, { '/f': big }, { chunk: 16 * 1024, interval: 10 });
    const dest = join(await workdir(t), 'f');
    const controller = new AbortController();
    await rejectsWith(segfetch({ urls: [server.url('/f')], ...bigInfo, dest, signal: controller.signal,
      onProgress: p => { if (p.received > 2 * MiB) controller.abort(); } }), 'download-aborted');
    await assertFailedClean(dest, bigInfo.sha256);
    await delay(50);
    assert.equal(server.state.active, 0, 'all sockets closed');
    const kept = await partLengths(dest, bigInfo.sha256);
    assert.ok(kept >= 2 * MiB);
    const stats = await segfetch({ urls: [server.url('/f')], ...bigInfo, dest });
    assert.equal(stats.resumedBytes, kept);
    assert.deepEqual(await readFile(dest), big);
  });

  test('a server that ignores Range gets one plain stream', async t => {
    const server = await serve(t, { '/f': big }, { range: false });
    const dest = join(await workdir(t), 'f');
    const stats = await segfetch({ urls: [server.url('/f')], ...bigInfo, dest });
    assert.equal(stats.mode, 'single');
    assert.deepEqual(await readFile(dest), big);
    assert.deepEqual(server.log.map(entry => entry.range), ['bytes=0-0', undefined]);
  });

  test('files under 4 MiB skip the probe and use one stream', async t => {
    const server = await serve(t, { '/f': small });
    const dest = join(await workdir(t), 'f');
    const stats = await segfetch({ urls: [server.url('/f')], ...smallInfo, dest });
    assert.equal(stats.mode, 'single');
    assert.deepEqual(server.log.map(entry => entry.range), [undefined]);
    assert.deepEqual(await readFile(dest), small);
  });

  test('a 200 answer to a segment Range request mid-way falls back to one stream', async t => {
    const server = await serve(t, { '/f': big }, { rangeLostAfter: 3, interval: 5 });
    const dest = join(await workdir(t), 'f');
    const stats = await segfetch({ urls: [server.url('/f')], ...bigInfo, dest, backoffMs: fast });
    assert.equal(stats.mode, 'single');
    assert.deepEqual(await readFile(dest), big);
    assert.equal(server.log.at(-1).range, undefined, 'the last request is the plain stream');
    assert.equal(await exists(`${dest}.d`), false);
  });

  test('a 206 whose Content-Range differs from the request falls back to one stream', async t => {
    const server = await serve(t, { '/f': big }, { badRange: true });
    const dest = join(await workdir(t), 'f');
    const stats = await segfetch({ urls: [server.url('/f')], ...bigInfo, dest, backoffMs: fast });
    assert.equal(stats.mode, 'single');
    assert.deepEqual(await readFile(dest), big);
    assert.equal(server.log.at(-1).range, undefined);
  });

  test('connections cut mid-body are retried from where each segment stopped', async t => {
    const server = await serve(t, { '/f': big }, { cut: { after: 256 * 1024, times: 3 }, interval: 2 });
    const dest = join(await workdir(t), 'f');
    const stats = await segfetch({ urls: [server.url('/f')], ...bigInfo, dest, backoffMs: fast });
    assert.equal(stats.mode, 'segmented');
    assert.deepEqual(await readFile(dest), big);
    const data = server.log.slice(1);
    assert.equal(data.length, 13, '10 segments + 3 retries');
    const starts = Math.floor(big.length / 10);
    const resumed = data.filter(entry => Number(/^bytes=(\d+)-/.exec(entry.range)[1]) % starts !== 0);
    assert.equal(resumed.length, 3, 'each retry asks only for the missing tail');
  });

  test('corrupt bytes: digest mismatch after one more plain stream, nothing left behind', async t => {
    const server = await serve(t, { '/f': big }, { corrupt: () => true, corruptAt: 5 * MiB + 7 });
    const dir = await workdir(t);
    const dest = join(dir, 'f');
    await rejectsWith(segfetch({ urls: [server.url('/f')], ...bigInfo, dest }), 'download-digest-mismatch');
    await assertFailedClean(dest, bigInfo.sha256);
    assert.equal(await exists(`${dest}.d`), false);
    assert.deepEqual(await readdir(dir), []);
    assert.equal(server.log.filter(entry => entry.range === undefined).length, 1, 'exactly one plain retry');
  });

  test('corruption on the first pass only: the plain retry succeeds', async t => {
    const server = await serve(t, { '/f': big }, { corrupt: index => index < 11, corruptAt: 1 });
    const dest = join(await workdir(t), 'f');
    const stats = await segfetch({ urls: [server.url('/f')], ...bigInfo, dest });
    assert.equal(stats.mode, 'single');
    assert.deepEqual(await readFile(dest), big);
  });

  test('size mismatch: a different total, or a chunked body longer than expected', async t => {
    const server = await serve(t, { '/f': big, '/s': small });
    const dir = await workdir(t);
    const dest = join(dir, 'f');
    await rejectsWith(segfetch({ urls: [server.url('/f')], size: big.length + 1000, sha256: bigInfo.sha256, dest }),
      'download-size-mismatch');
    assert.deepEqual(server.log.map(entry => entry.range), ['bytes=0-0', undefined]);
    await assertFailedClean(dest, bigInfo.sha256);
    const chunked = await serve(t, { '/s': small }, { chunked: true });
    await rejectsWith(segfetch({ urls: [chunked.url('/s')], size: small.length - 10, sha256: smallInfo.sha256, dest }),
      'download-size-mismatch');
    await rejectsWith(segfetch({ urls: [chunked.url('/s')], size: small.length + 10, sha256: smallInfo.sha256, dest }),
      'download-size-mismatch');
    assert.deepEqual(await readdir(dir), []);
  });

  test('500, 408 and 429 are retried 6 times with backoff, then fail; another 4xx fails at once; transient 500s recover', async t => {
    const dest = join(await workdir(t), 'f');
    for (const code of [500, 408, 429]) {
      const broken = await serve(t, { '/f': big }, { status: () => code });
      await rejectsWith(segfetch({ urls: [broken.url('/f')], ...bigInfo, dest, backoffMs: fast }), 'download-http-status');
      assert.equal(broken.log.length, 7, String(code));
    }
    // A 4xx other than 408/429 will not change on a retry (owner ruling 12-02): one request, then download-http-status.
    const missing = await serve(t, {});
    await rejectsWith(segfetch({ urls: [missing.url('/f')], ...bigInfo, dest, backoffMs: fast }), 'download-http-status');
    assert.equal(missing.log.length, 1);
    for (const code of [403, 410]) {
      const refused = await serve(t, { '/f': big }, { status: () => code });
      await rejectsWith(segfetch({ urls: [refused.url('/f')], ...bigInfo, dest, backoffMs: fast }), 'download-http-status');
      assert.equal(refused.log.length, 1, String(code));
    }
    // The same in the single-stream path (a file under 4 MiB): one request.
    const small404 = await serve(t, {});
    await rejectsWith(segfetch({ urls: [small404.url('/s')], ...smallInfo, dest, backoffMs: fast }), 'download-http-status');
    assert.equal(small404.log.length, 1);
    // A segment answered 404 mid-download: that segment's single request fails the download, the others stop.
    const lost = await serve(t, { '/f': big }, { status: req => req.headers.range?.startsWith(`bytes=${3 * Math.floor(big.length / 10)}-`) ? 404 : 0 });
    await rejectsWith(segfetch({ urls: [lost.url('/f')], ...bigInfo, dest, backoffMs: fast }), 'download-http-status');
    assert.equal(lost.log.filter(entry => entry.range?.startsWith(`bytes=${3 * Math.floor(big.length / 10)}-`)).length, 1);
    // One segment keeps failing: that segment uses 7 attempts, the download fails, dest stays absent.
    const segment = await serve(t, { '/f': big }, { status: req => req.headers.range?.startsWith(`bytes=${3 * Math.floor(big.length / 10)}-`) ? 500 : 0 });
    await rejectsWith(segfetch({ urls: [segment.url('/f')], ...bigInfo, dest, backoffMs: fast }), 'download-http-status');
    assert.equal(segment.log.filter(entry => entry.range?.startsWith(`bytes=${3 * Math.floor(big.length / 10)}-`)).length, 7);
    await assertFailedClean(dest, bigInfo.sha256);
    const flaky = new Map();
    const transient = await serve(t, { '/f': big }, { status: req => {
      const seen = flaky.get(req.headers.range) ?? 0;
      flaky.set(req.headers.range, seen + 1);
      return seen < 2 ? 500 : 0;
    } });
    const stats = await segfetch({ urls: [transient.url('/f')], ...bigInfo, dest, backoffMs: fast });
    assert.equal(stats.mode, 'segmented');
    assert.deepEqual(await readFile(dest), big);
  });

  test('a failing origin hands its requests to the next origin', async t => {
    const bad = await serve(t, { '/f': big }, { status: () => 503 });
    const good = await serve(t, { '/f': big });
    const dest = join(await workdir(t), 'f');
    const stats = await segfetch({ urls: [bad.url('/f'), good.url('/f')], ...bigInfo, dest, backoffMs: fast });
    assert.equal(stats.mode, 'segmented');
    assert.deepEqual(await readFile(dest), big);
  });

  test('a stalled connection hits the idle timeout; a stall that persists fails as download-stalled', { timeout: 30_000 }, async t => {
    const dest = join(await workdir(t), 'f');
    const once = await serve(t, { '/f': big }, { stallAt: MiB / 2, stallTimes: 1 });
    const stats = await segfetch({ urls: [once.url('/f')], ...bigInfo, dest, stallMs: 300, backoffMs: fast });
    assert.equal(stats.mode, 'segmented');
    assert.deepEqual(await readFile(dest), big);
    const fetched = once.log.slice(1).reduce((sum, entry) => sum + entry.bytes, 0);
    assert.equal(fetched, big.length, 'the retry resumed at the stall offset');
    await rm(dest);
    const stuck = await serve(t, { '/f': big }, { stallAt: MiB / 2 });
    const started = Date.now();
    await rejectsWith(segfetch({ urls: [stuck.url('/f')], ...bigInfo, dest, stallMs: 300, backoffMs: fast }), 'download-stalled');
    assert.ok(Date.now() - started < 10_000);
    await assertFailedClean(dest, bigInfo.sha256);
  });

  test('a slow but moving download never times out (no whole-download limit)', async t => {
    const file = randomBytes(96 * 1024);
    const server = await serve(t, { '/f': file }, { chunk: 4096, interval: 100 }); // ≈ 2.4 s at 40 KB/s
    const dest = join(await workdir(t), 'f');
    const stats = await segfetch({ urls: [server.url('/f')], ...describe(file), dest, stallMs: 400, backoffMs: [] });
    assert.ok(stats.ms > 5 * 400, `took ${stats.ms} ms`);
    assert.deepEqual(await readFile(dest), file);
  });

  test('a local file system failure is download-io, not retried', async t => {
    const server = await serve(t, { '/f': big, '/s': small });
    const dir = await workdir(t);
    const dest = join(dir, 'f');
    await writeFile(`${dest}.d`, 'not a directory');
    await rejectsWith(segfetch({ urls: [server.url('/f')], ...bigInfo, dest, backoffMs: fast }), 'download-io');
    await rejectsWith(segfetch({ urls: [server.url('/s')], ...smallInfo, dest, backoffMs: fast }), 'download-io');
    assert.equal(await exists(dest), false);
    assert.equal(server.log.filter(entry => entry.range !== 'bytes=0-0').length, 0);
  });

  test('redirects are refused, never followed and never retried', async t => {
    const dest = join(await workdir(t), 'f');
    const server = await serve(t, { '/f': big, '/elsewhere': big }, { status: (req) => req.url === '/f' ? 302 : 0 });
    await rejectsWith(segfetch({ urls: [server.url('/f')], ...bigInfo, dest, backoffMs: fast }), 'download-redirect');
    assert.deepEqual(server.log.map(entry => entry.url), ['/f']);
    const mid = await serve(t, { '/f': big }, { status: (req, index) => index === 4 ? 301 : 0 });
    await rejectsWith(segfetch({ urls: [mid.url('/f')], ...bigInfo, dest, backoffMs: fast }), 'download-redirect');
    assert.ok(mid.log.every(entry => entry.url === '/f'));
    await assertFailedClean(dest, bigInfo.sha256);
  });

  // b5: the proxy variables, read the way Node's own http(s).Agent `proxyEnv` reads them. channel.invalid resolves only
  // in the proxy, so a download from it went through the proxy.
  const hosts = { 'channel.invalid': '127.0.0.1' };
  const behind = origin => origin.replace('127.0.0.1', 'channel.invalid');
  const secret = 's3cret';

  test('b5: an http: origin only the proxy reaches comes through HTTP_PROXY, segmented, and a stall behind it still times out', async t => {
    const server = await serve(t, { '/f': big }, { interval: 5 });
    const proxy = await startProxy(t, { hosts });
    const dest = join(await workdir(t), 'f');
    const url = `${behind(server.origin)}/f`;
    await rejectsWith(segfetch({ urls: [url], ...bigInfo, dest, proxyEnv: {}, backoffMs: [] }), 'download-network');
    assert.equal(server.log.length, 0, 'without the variable the origin is out of reach');
    const stats = await segfetch({ urls: [url], ...bigInfo, dest, proxyEnv: { HTTP_PROXY: proxy.url } });
    assert.equal(stats.mode, 'segmented');
    assert.deepEqual(await readFile(dest), big);
    assert.equal(proxy.log.length, 11, 'the probe and 10 segments');
    assert.ok(proxy.log.every(entry => entry.method === 'GET' && entry.target === url));
    assert.equal(server.log.length, 11);
    await rm(dest);
    const stuck = await serve(t, { '/f': big }, { stallAt: MiB / 2 });
    await rejectsWith(segfetch({ urls: [`${behind(stuck.origin)}/f`], ...bigInfo, dest, stallMs: 300, backoffMs: fast,
      proxyEnv: { HTTP_PROXY: proxy.url } }), 'download-stalled');
    await assertFailedClean(dest, bigInfo.sha256);
  });

  test('b5: an https: origin goes through a CONNECT tunnel of HTTPS_PROXY, still offering only http/1.1; user:pass goes only to the proxy',
    { skip: !process.env.SEGFETCH_TEST_TLS && 'needs openssl for a test certificate' }, async t => {
      const root = process.env.SEGFETCH_TEST_TLS;
      const tls = { key: await readFile(join(root, 'key.pem')), cert: await readFile(join(root, 'cert.pem')) };
      const server = await serve(t, { '/f': big }, { tls, interval: 5 });
      const proxy = await startProxy(t, { hosts });
      const dest = join(await workdir(t), 'f');
      const url = `${behind(server.origin)}/f`;
      // HTTP_PROXY (a closed port) is for http: origins only.
      const stats = await segfetch({ urls: [url], ...bigInfo, dest,
        proxyEnv: { HTTPS_PROXY: proxy.withAuth('user', secret), HTTP_PROXY: 'http://127.0.0.1:1' } });
      assert.equal(stats.mode, 'segmented');
      assert.deepEqual(await readFile(dest), big);
      const target = `channel.invalid:${new URL(server.origin).port}`;
      assert.deepEqual(proxy.log.map(entry => `${entry.method} ${entry.target}`), Array(11).fill(`CONNECT ${target}`));
      assert.ok(proxy.log.every(entry => entry.auth === `Basic ${Buffer.from(`user:${secret}`).toString('base64')}`));
      assert.ok(server.sockets.every(socket => socket.alpnProtocol === 'http/1.1'));
      assert.ok(server.log.every(entry => entry.httpVersion === '1.1'));
      assert.ok(server.state.maxActive >= 10);
      // A proxy that refuses the tunnel (407) is download-proxy-refused at once: one CONNECT, no retry, no other origin.
      const refusing = await startProxy(t, { hosts, deny: true });
      await rm(dest);
      await rejectsWith(segfetch({ urls: [url, url], ...bigInfo, dest, backoffMs: fast,
        proxyEnv: { HTTPS_PROXY: refusing.withAuth('user', secret) } }), 'download-proxy-refused');
      assert.equal(refusing.log.length, 1);
      await assertFailedClean(dest, bigInfo.sha256);
    });

  test('b5: NO_PROXY connects directly, the lower-case name wins, a 407 answer is download-proxy-refused, and a proxy URL Node cannot parse is download-proxy-invalid without its text', async t => {
    const server = await serve(t, { '/s': small });
    const proxy = await startProxy(t, { hosts });
    const dir = await workdir(t);
    const closed = 'http://127.0.0.1:1';
    const port = new URL(server.origin).port;
    // A matching NO_PROXY (host, host:port, '*', the lower-case name) connects directly: the closed proxy is never used.
    for (const [i, noProxy] of [{ NO_PROXY: '127.0.0.1' }, { NO_PROXY: `example.invalid, 127.0.0.1:${port}` }, { NO_PROXY: '*' },
      { no_proxy: '127.0.0.1' }].entries()) {
      const dest = join(dir, `direct-${i}`);
      await segfetch({ urls: [server.url('/s')], ...smallInfo, dest, backoffMs: [], proxyEnv: { HTTP_PROXY: closed, ...noProxy } });
      assert.deepEqual(await readFile(dest), small);
    }
    assert.equal(proxy.log.length, 0);
    // A NO_PROXY that does not match, and http_proxy before HTTP_PROXY (the closed port).
    await segfetch({ urls: [`${behind(server.origin)}/s`], ...smallInfo, dest: join(dir, 'proxied'), backoffMs: [],
      proxyEnv: { HTTP_PROXY: closed, http_proxy: proxy.url, NO_PROXY: '127.0.0.1,.example.invalid' } });
    assert.deepEqual(proxy.log.map(entry => entry.target), [`${behind(server.origin)}/s`]);
    // A proxy that answers an absolute-form request with 407 is download-proxy-refused at once (one request, no retry).
    const refusing = await startProxy(t, { hosts, deny: true });
    await rejectsWith(segfetch({ urls: [`${behind(server.origin)}/s`], ...smallInfo, dest: join(dir, 'refused'), backoffMs: fast,
      proxyEnv: { HTTP_PROXY: refusing.withAuth('user', secret) } }), 'download-proxy-refused');
    assert.equal(refusing.log.length, 1);
    // A proxy URL Node cannot parse: the fixed code before any request; the message is the code alone.
    const asked = server.log.length;
    await rejectsWith(segfetch({ urls: [server.url('/s')], ...smallInfo, dest: join(dir, 'bad'),
      proxyEnv: { HTTP_PROXY: `http://user:${secret}@[bad` } }), 'download-proxy-invalid');
    assert.equal(server.log.length, asked);
    // The CLI reads the process environment.
    const cli = async (env, out) => {
      const child = spawn(process.execPath, [join(here, '..', 'segfetch.mjs'), `${behind(server.origin)}/s`, String(small.length),
        smallInfo.sha256, out], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      child.stdout.on('data', chunk => { output += chunk; });
      child.stderr.on('data', chunk => { output += chunk; });
      const code = await new Promise(resolve => child.once('exit', resolve));
      return { code, output };
    };
    const through = await cli({ HTTP_PROXY: proxy.url }, join(dir, 'cli'));
    assert.equal(through.code, 0, through.output);
    assert.deepEqual(await readFile(join(dir, 'cli')), small);
    assert.equal(proxy.log.length, 2);
    const refused = await cli({ HTTP_PROXY: `http://user:${secret}@[bad` }, join(dir, 'cli-bad'));
    assert.equal(refused.code, 1);
    assert.equal(refused.output.trimEnd().split('\n').at(-1), 'download-proxy-invalid');
    assert.ok(!refused.output.includes(secret), refused.output);
  });
}
