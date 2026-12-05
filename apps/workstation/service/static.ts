import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { appWorker } from './app-worker.ts';
import { contains } from './config.ts';
import { HttpError } from './http.ts';

const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.webp': 'image/webp', '.jpg': 'image/jpeg',
};

// Compression (WEBPERF, dev.28): a phone on a link of tens of KB/s waited minutes for the page's 1.8 MB. A text file
// goes out compressed as the browser accepts (brotli, else gzip), with Vary: Accept-Encoding; formats compressed
// already (png, woff2, …) and files under 1 KiB go out as they are. The Bundle ships no .br/.gz files (package.mjs
// webAsset), so each file is compressed here once and kept in memory, keyed by its identity on disk: gzip before its
// first answer (tens of milliseconds for the main script), brotli at its best quality in the background, one file at
// a time (about 2 s for the main script: it holds one libuv thread, which the station's file I/O shares) — gzip goes
// out until brotli is ready. Every answer has a validator: the sha256 of its bytes, one per form.
const compressible = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.ico', '.wasm', '.txt', '.map']);
const minCompressed = 1024;
const maxHeld = 32 * 1024 * 1024; // a larger file streams as it is, without a validator
const cacheLimit = 64 * 1024 * 1024;
const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);

type Packed = { tag: string; gzip?: Buffer; br?: Buffer };
const packs = new Map<string, Promise<Packed>>();
const sizes = new Map<string, number>(); // bytes each pack holds, oldest first
let held = 0;
let brotliQueue: Promise<unknown> = Promise.resolve();

function hold(key: string, packed: Promise<Packed>, bytes: number): void {
  if (packs.get(key) !== packed) return; // evicted meanwhile
  sizes.set(key, (sizes.get(key) ?? 0) + bytes);
  held += bytes;
  for (const [old, size] of sizes) {
    if (held <= cacheLimit) break;
    if (old === key) continue;
    sizes.delete(old);
    packs.delete(old);
    held -= size;
  }
}

function pack(key: string, read: () => Promise<Buffer>, compress: boolean): Promise<Packed> {
  const known = packs.get(key);
  if (known) return known;
  const { promise: packed, resolve, reject } = Promise.withResolvers<Packed>();
  packs.set(key, packed);
  packed.catch(() => { if (packs.get(key) === packed) packs.delete(key); });
  void (async () => {
    const body = await read();
    const result: Packed = { tag: createHash('sha256').update(body).digest('base64url').slice(0, 32) };
    hold(key, packed, 64);
    if (!compress) return result;
    result.gzip = await gzipAsync(body, { level: 9 });
    hold(key, packed, result.gzip.length);
    const brotli = brotliQueue.then(() => packs.get(key) === packed ? brotliAsync(body, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: body.length },
    }) : undefined);
    brotliQueue = brotli.catch(() => undefined);
    brotli.then(br => {
      if (!br || packs.get(key) !== packed) return;
      result.br = br;
      hold(key, packed, br.length);
    }, () => undefined); // gzip stays the compressed form
    return result;
  })().then(resolve, reject);
  return packed;
}

/** Whether Accept-Encoding allows `coding` (q > 0, by name or by `*`). */
function accepts(header: string | undefined, coding: 'br' | 'gzip'): boolean {
  let any = false;
  for (const part of (header ?? '').toLowerCase().split(',')) {
    const [name, ...params] = part.split(';').map(item => item.trim());
    const q = params.find(param => param.startsWith('q='));
    const allowed = q === undefined || Number(q.slice(2)) > 0;
    if (name === coding) return allowed;
    if (name === '*') any = allowed;
  }
  return any;
}

/** If-None-Match against the ETag this answer would carry (weak comparison, RFC 9110 §13.1.2). */
function unchanged(header: string | undefined, tag: string): boolean {
  if (!header) return false;
  return header.split(',').some(item => {
    const value = item.trim();
    return value === '*' || value.replace(/^W\//, '') === tag;
  });
}

type Source = { key: string; ext: string; size: number; read: () => Promise<Buffer>; stream?: () => NodeJS.ReadableStream };

async function reply(req: IncomingMessage, res: ServerResponse, source: Source, cacheControl: string): Promise<void> {
  const headers: OutgoingHttpHeaders = { 'content-type': types[source.ext] ?? 'application/octet-stream', 'cache-control': cacheControl };
  const head = req.method === 'HEAD';
  if (source.size > maxHeld) {
    res.writeHead(200, { ...headers, 'content-length': source.size });
    if (head || !source.stream) res.end();
    else await pipeline(source.stream(), res);
    return;
  }
  const candidate = compressible.has(source.ext) && source.size >= minCompressed;
  const packed = await pack(source.key, source.read, candidate);
  // A range request gets the whole file as it is, as it always has: nothing the page loads asks for a range.
  const accept = req.headers.range === undefined ? req.headers['accept-encoding'] : undefined;
  const coding = packed.br && accepts(accept, 'br') ? 'br' : packed.gzip && accepts(accept, 'gzip') ? 'gzip' : undefined;
  const body = coding && packed[coding];
  headers.etag = `"${packed.tag}${coding ? `-${coding}` : ''}"`;
  if (candidate) headers.vary = 'accept-encoding';
  if (unchanged(req.headers['if-none-match'], headers.etag)) {
    // RFC 9110 §15.4.5: the validator and caching fields a 200 would carry, no content metadata.
    res.writeHead(304, { etag: headers.etag, 'cache-control': cacheControl, ...(candidate && { vary: 'accept-encoding' }) }).end();
    return;
  }
  res.writeHead(200, { ...headers, 'content-length': body ? body.length : source.size, ...(coding && { 'content-encoding': coding }) });
  if (head) res.end();
  else if (body) res.end(body);
  else if (source.stream) await pipeline(source.stream(), res);
  else res.end(await source.read());
}

async function file(root: string, path: string) {
  try {
    const canonical = await realpath(path);
    if (!contains(root, canonical) || canonical !== path) throw new HttpError(404, 'Not found.');
    const info = await stat(canonical, { bigint: true });
    if (info.isFile()) {
      return { path: canonical, size: Number(info.size), key: `${canonical}\0${info.ino}\0${info.size}\0${info.mtimeNs}\0${info.ctimeNs}` };
    }
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

export async function serveApp(req: IncomingMessage, res: ServerResponse, root: string, url: URL): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
  if (url.pathname === '/app') {
    res.writeHead(308, { location: `/app/${url.search}` }).end();
    return;
  }
  let parts: string[];
  try { parts = url.pathname.slice('/app/'.length).split('/').map(decodeURIComponent); }
  catch { throw new HttpError(400, 'Invalid app path.'); }
  if (parts.some(part => part.startsWith('.') || /[/\\\0]/.test(part))) throw new HttpError(404, 'Not found.');
  // /app/sw.js: the installable web app's service worker (app-worker.ts), generated for the index.html served now. Its
  // default scope is /app/; like index.html it is revalidated every time (no-cache + ETag), so a new Bundle's worker is
  // seen at once.
  if (parts.length === 1 && parts[0] === 'sw.js') {
    const index = await file(root, join(root, 'index.html'));
    if (!index) throw new HttpError(404, 'Not found.');
    const version = createHash('sha256').update(await readFile(index.path)).digest('hex').slice(0, 16);
    const body = Buffer.from(appWorker(version));
    await reply(req, res, { key: `sw.js\0${version}`, ext: '.js', size: body.length, read: async () => body }, 'no-cache');
    return;
  }
  const ext = extname(parts.filter(Boolean).at(-1) ?? '');
  const found = (parts.some(Boolean) ? await file(root, join(root, ...parts)) : undefined) ??
    (!ext && parts[0] !== 'assets' ? await file(root, join(root, 'index.html')) : undefined);
  if (!found) throw new HttpError(404, 'Not found.');
  // The build names every file under assets/ by its content hash: a name never changes its bytes, so the browser keeps
  // it. index.html, which names the current ones, is revalidated every time: its ETag is its content's hash, so a new
  // Bundle's page is taken at once and an unchanged one costs a 304.
  await reply(req, res, { key: found.key, ext: extname(found.path), size: found.size, read: () => readFile(found.path),
    stream: () => createReadStream(found.path) }, parts[0] === 'assets' ? 'public, max-age=31536000, immutable' : 'no-cache');
}
