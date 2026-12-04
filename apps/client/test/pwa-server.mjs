// The page as the host serves it, for test/pwa-host.spec.ts (PWA lane): the production web build (vite.web.config.ts,
// base /app/) behind the station's own static serving (workstation/service/static.ts: /app/, its assets and the
// generated /app/sw.js), every response no-store unless the route says otherwise, as station.ts does. Everything else
// (/api/…) goes to the Playwright fixture's stand-in host (fixture.mjs). Prints `listening <port>` once ready.
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';
import { createFixture } from './fixture.mjs';
import { serveApp } from '../../workstation/service/static.ts';

const web = await mkdtemp(join(tmpdir(), 'pf-pwa-web-'));
await build({ configFile: 'vite.web.config.ts', logLevel: 'warn', build: { outDir: web, emptyOutDir: true } });
const fixture = createFixture();
const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname === '/app' || url.pathname.startsWith('/app/')) {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    serveApp(req, res, web, url).catch(error => {
      if (!res.headersSent) res.writeHead(error?.status ?? 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(error?.message ?? error) }));
    });
    return;
  }
  fixture.emit('request', req, res);
});
server.listen(Number(process.env.PWA_PORT), '127.0.0.1', () => console.log(`listening ${server.address().port}`));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { server.closeAllConnections(); server.close(); process.exit(0); });
