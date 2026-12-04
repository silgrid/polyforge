// carries: v0.3.0/workstation/service/static.ts v0.3.0/workstation/service/app-worker.ts
// The page's files as the host serves them under /app/ (static.ts, WEBPERF dev.28): text files go out compressed as
// the browser accepts (brotli, else gzip) and decode to the bytes on disk; formats compressed already go out as they
// are; content-hashed assets are cached for good, the page and its service worker are revalidated every time by
// ETag (304 while unchanged, the new page at once after a Bundle update); a range request gets the whole file as before.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { HttpError } from '../http.ts';
import { serveApp } from '../static.ts';

type Reply = { status: number; headers: IncomingHttpHeaders; body: Buffer };

// Like a built script: repetitive text with varying names, about 180 KB.
const script = Buffer.from(Array.from({ length: 4000 }, (_, i) =>
  `export const value${i} = ${JSON.stringify(randomBytes(6).toString('hex'))};\n`).join(''));
const page = (marker: string) => Buffer.from(`<!doctype html><title>${marker}</title>` +
  '<script type="module" src="/app/assets/index-a1.js"></script>' + `<!-- ${'padding '.repeat(200)} -->`);

async function host(t: TestContext) {
  const web = await mkdtemp(join(tmpdir(), 'pf-static-'));
  t.after(() => rm(web, { recursive: true, force: true }));
  await mkdir(join(web, 'assets'));
  // As station.ts: every response no-store unless the route says otherwise.
  const server = createServer((req, res) => {
    res.setHeader('cache-control', 'no-store');
    serveApp(req, res, web, new URL(req.url ?? '/', 'http://127.0.0.1')).catch(error => {
      if (res.headersSent) res.destroy();
      else res.writeHead(error instanceof HttpError ? error.status : 500).end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const { port } = server.address() as AddressInfo;
  // node:http sends no Accept-Encoding of its own and never decompresses: the bytes are the wire's.
  const get = (path: string, headers: Record<string, string> = {}, method = 'GET') => new Promise<Reply>((resolve, reject) => {
    request({ host: '127.0.0.1', port, path, method, headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    }).on('error', reject).end();
  });
  return { web, get };
}

/** Brotli is made in the background at its best quality; until then the answer is gzip. */
async function untilBrotli(get: (path: string, headers?: Record<string, string>) => Promise<Reply>, path: string) {
  for (let i = 0; i < 400; i++) {
    const reply = await get(path, { 'accept-encoding': 'gzip, deflate, br, zstd' });
    if (reply.headers['content-encoding'] === 'br') return reply;
    assert.equal(reply.headers['content-encoding'], 'gzip', 'gzip while brotli is not ready');
    await delay(25);
  }
  assert.fail('brotli never became ready');
}

test('text files go out compressed as the browser accepts — brotli, else gzip — and decode to the bytes on disk', async t => {
  const { web, get } = await host(t);
  await writeFile(join(web, 'assets', 'index-a1.js'), script);
  const path = '/app/assets/index-a1.js';
  // Several browsers at once on a cold host: each answer complete.
  const first = await Promise.all(Array.from({ length: 4 }, () => get(path, { 'accept-encoding': 'gzip' })));
  for (const gz of first) {
    assert.equal(gz.status, 200);
    assert.equal(gz.headers['content-encoding'], 'gzip');
    assert.equal(gz.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal(gz.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal(gz.headers.vary, 'accept-encoding');
    assert.equal(Number(gz.headers['content-length']), gz.body.length);
    assert.ok(gz.body.length < script.length / 2, `${gz.body.length} of ${script.length}`);
    assert.deepEqual(gunzipSync(gz.body), script);
  }
  const br = await untilBrotli(get, path);
  assert.equal(br.headers.vary, 'accept-encoding');
  assert.equal(br.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(Number(br.headers['content-length']), br.body.length);
  assert.deepEqual(brotliDecompressSync(br.body), script);
  // Any coding: the best one; q=0 refuses one.
  assert.equal((await get(path, { 'accept-encoding': '*' })).headers['content-encoding'], 'br');
  assert.equal((await get(path, { 'accept-encoding': 'br;q=0, gzip' })).headers['content-encoding'], 'gzip');
  // Nothing acceptable: the file as it is, still marked as varying, so a shared cache never hands it to a gzip browser.
  let plain: Reply | undefined;
  for (const accept of [undefined, 'identity', 'br;q=0, gzip;q=0', 'zstd, deflate']) {
    plain = await get(path, accept === undefined ? {} : { 'accept-encoding': accept });
    assert.equal(plain.status, 200, accept);
    assert.equal(plain.headers['content-encoding'], undefined, accept);
    assert.equal(plain.headers.vary, 'accept-encoding', accept);
    assert.equal(Number(plain.headers['content-length']), script.length, accept);
    assert.deepEqual(plain.body, script, accept);
  }
  // Each form has its own validator.
  assert.equal(new Set([first[0], br, plain].map(reply => reply?.headers.etag)).size, 3);
  // HEAD: the headers GET sends, no body.
  const head = await get(path, { 'accept-encoding': 'br' }, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-encoding'], 'br');
  assert.equal(head.headers['content-length'], String(br.body.length));
  assert.equal(head.headers.etag, br.headers.etag);
  assert.equal(head.body.length, 0);
});

test('formats compressed already and tiny files go out as they are, without Vary', async t => {
  const { web, get } = await host(t);
  const files = {
    'icon-192-a1.png': randomBytes(4096), 'font-a1.woff2': randomBytes(4096), 'photo-a1.webp': randomBytes(4096),
    'chunk-a1.js': Buffer.from('export const a = 1;\n'),
  };
  for (const [name, bytes] of Object.entries(files)) await writeFile(join(web, 'assets', name), bytes);
  for (const [name, bytes] of Object.entries(files)) {
    const reply = await get(`/app/assets/${name}`, { 'accept-encoding': 'gzip, deflate, br, zstd' });
    assert.equal(reply.status, 200, name);
    assert.equal(reply.headers['content-encoding'], undefined, name);
    assert.equal(reply.headers.vary, undefined, name);
    assert.equal(reply.headers['cache-control'], 'public, max-age=31536000, immutable', name);
    assert.deepEqual(reply.body, bytes, name);
  }
});

test('the page and its service worker are revalidated every time: no-cache with an ETag, 304 while unchanged, the new page at once after an update', async t => {
  const { web, get } = await host(t);
  await writeFile(join(web, 'assets', 'index-a1.js'), script);
  await writeFile(join(web, 'index.html'), page('one'));
  const gzip = { 'accept-encoding': 'gzip' };
  const shell = await get('/app/', gzip);
  assert.equal(shell.status, 200);
  assert.equal(shell.headers['cache-control'], 'no-cache');
  assert.equal(shell.headers['content-encoding'], 'gzip');
  assert.equal(shell.headers.vary, 'accept-encoding');
  assert.deepEqual(gunzipSync(shell.body), page('one'));
  const tag = shell.headers.etag;
  assert.match(tag ?? '', /^"[^"]+"$/);
  // The page's own routes are the same page, the same validator.
  assert.equal((await get('/app/sessions/x', gzip)).headers.etag, tag);
  for (const match of [tag!, `"other", W/${tag}`, '*']) {
    const same = await get('/app/', { ...gzip, 'if-none-match': match });
    assert.equal(same.status, 304, match);
    assert.equal(same.body.length, 0, match);
    assert.equal(same.headers.etag, tag, match);
    assert.equal(same.headers['cache-control'], 'no-cache', match);
    assert.equal(same.headers.vary, 'accept-encoding', match);
  }
  // Another form of the page is another validator: a gzip ETag never answers an uncompressed request with 304.
  assert.equal((await get('/app/', { 'if-none-match': tag! })).status, 200);

  const worker = await get('/app/sw.js', gzip);
  assert.equal(worker.status, 200);
  assert.equal(worker.headers['cache-control'], 'no-cache');
  assert.equal(worker.headers['content-type'], 'text/javascript; charset=utf-8');
  const workerTag = worker.headers.etag;
  assert.ok(workerTag);
  const version = /const version = '([a-f0-9]{16})';/.exec(gunzipSync(worker.body).toString())?.[1];
  assert.ok(version);
  const unchanged = await get('/app/sw.js', { ...gzip, 'if-none-match': workerTag! });
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.headers['cache-control'], 'no-cache');

  // A Bundle update brings a new page: the old validators no longer match, the browser gets the new page and worker.
  await writeFile(join(web, 'index.html'), page('two'));
  const next = await get('/app/', { ...gzip, 'if-none-match': tag! });
  assert.equal(next.status, 200);
  assert.deepEqual(gunzipSync(next.body), page('two'));
  assert.notEqual(next.headers.etag, tag);
  const nextWorker = await get('/app/sw.js', { ...gzip, 'if-none-match': workerTag! });
  assert.equal(nextWorker.status, 200);
  assert.notEqual(/const version = '([a-f0-9]{16})';/.exec(gunzipSync(nextWorker.body).toString())?.[1], version);
});

test('a content-hashed asset revalidates too (304); a range request gets the whole file as it is, as before', async t => {
  const { web, get } = await host(t);
  await writeFile(join(web, 'assets', 'index-a1.js'), script);
  const path = '/app/assets/index-a1.js';
  const br = await untilBrotli(get, path);
  const same = await get(path, { 'accept-encoding': 'gzip, deflate, br, zstd', 'if-none-match': br.headers.etag! });
  assert.equal(same.status, 304);
  assert.equal(same.body.length, 0);
  assert.equal(same.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(same.headers.etag, br.headers.etag);
  for (const accept of ['gzip, deflate, br, zstd', undefined]) {
    const ranged = await get(path, { range: 'bytes=0-9', ...(accept && { 'accept-encoding': accept }) });
    assert.equal(ranged.status, 200, accept);
    assert.equal(ranged.headers['content-encoding'], undefined, accept);
    assert.equal(Number(ranged.headers['content-length']), script.length, accept);
    assert.deepEqual(ranged.body, script, accept);
  }
  assert.equal((await get('/app/assets/missing-a1.js', { 'accept-encoding': 'gzip' })).status, 404);
});
