import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { appWorker } from './app-worker.ts';
import { contains } from './config.ts';
import { HttpError } from './http.ts';

const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.webp': 'image/webp', '.jpg': 'image/jpeg',
};

async function file(root: string, path: string) {
  try {
    const canonical = await realpath(path);
    if (!contains(root, canonical) || canonical !== path) throw new HttpError(404, 'Not found.');
    const info = await stat(canonical);
    if (info.isFile()) return { path: canonical, size: info.size };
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
  // default scope is /app/; like index.html it stays no-store (station.ts), so a new Bundle's worker is seen at once.
  if (parts.length === 1 && parts[0] === 'sw.js') {
    const index = await file(root, join(root, 'index.html'));
    if (!index) throw new HttpError(404, 'Not found.');
    const body = Buffer.from(appWorker(createHash('sha256').update(await readFile(index.path)).digest('hex').slice(0, 16)));
    res.writeHead(200, { 'content-type': types['.js'], 'content-length': body.length });
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }
  const ext = extname(parts.filter(Boolean).at(-1) ?? '');
  const found = (parts.some(Boolean) ? await file(root, join(root, ...parts)) : undefined) ??
    (!ext && parts[0] !== 'assets' ? await file(root, join(root, 'index.html')) : undefined);
  if (!found) throw new HttpError(404, 'Not found.');
  // The build names every file under assets/ by its content hash: a name never changes its bytes, so the browser keeps
  // it. index.html, which names the current ones, stays no-store (station.ts).
  const hashed = parts[0] === 'assets';
  res.writeHead(200, {
    'content-type': types[extname(found.path)] ?? 'application/octet-stream', 'content-length': found.size,
    ...(hashed && { 'cache-control': 'public, max-age=31536000, immutable' }),
  });
  if (req.method === 'HEAD') res.end();
  else await pipeline(createReadStream(found.path), res);
}
