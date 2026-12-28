import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { appWorker } from './app-worker.ts';
import { contains } from '@polyforge/kernel';
import { accepts, HttpError } from './http.ts';

const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.webp': 'image/webp', '.jpg': 'image/jpeg',
};

// Brotli at its best quality holds a libuv thread for 2 s, which the station's file I/O shares: one file at a time, in the background.
const compressible = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.ico', '.wasm', '.txt', '.map']);
const minCompressed = 1024;
const maxHeld = 32 * 1024 * 1024;
const cacheLimit = 64 * 1024 * 1024;
const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);

type Packed = { tag: string; gzip?: Buffer; br?: Buffer };
const packs = new Map<string, Promise<Packed>>();
const sizes = new Map<string, number>();
let held = 0;
let brotliQueue: Promise<unknown> = Promise.resolve();

function hold(key: string, packed: Promise<Packed>, bytes: number): void {
  if (packs.get(key) !== packed) return;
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
    }, () => undefined);
    return result;
  })().then(resolve, reject);
  return packed;
}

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
  const accept = req.headers.range === undefined ? req.headers['accept-encoding'] : undefined;
  const coding = packed.br && accepts(accept, 'br') ? 'br' : packed.gzip && accepts(accept, 'gzip') ? 'gzip' : undefined;
  const body = coding && packed[coding];
  headers.etag = `"${packed.tag}${coding ? `-${coding}` : ''}"`;
  if (candidate) headers.vary = 'accept-encoding';
  if (unchanged(req.headers['if-none-match'], headers.etag)) {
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
  await reply(req, res, { key: found.key, ext: extname(found.path), size: found.size, read: () => readFile(found.path),
    stream: () => createReadStream(found.path) }, parts[0] === 'assets' ? 'public, max-age=31536000, immutable' : 'no-cache');
}
