import { appendFileSync, createWriteStream } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import { bootGuard } from '../scripts/vite-boot-guard.mjs';
import { lazyStyles } from '../scripts/vite-lazy-styles.mjs';
import { createFixture } from './fixture.mjs';
import { pwaManifest } from '../pwa-manifest.mjs';

// Playwright starts this directly (`exec`): once it is gone, killed too and during the build too, the server goes with
// it and frees its port.
const runner = process.ppid;
setInterval(() => { if (process.ppid !== runner) process.exit(); }, 2000).unref();
const assets = resolve(process.env.CLIENT_FIXTURE_ASSETS ?? '.cache/browser-fixture');
// One server per parallel slot (playwright.config.ts): slot 0's builds the renderer, the others start after it is up
// (Playwright starts its web servers one after another) and serve the same files (CLIENT_FIXTURE_BUILD=0).
if (process.env.CLIENT_FIXTURE_BUILD !== '0') {
  await build({
    configFile: false, root: 'src/renderer', base: './', mode: 'fixture', plugins: [react(), bootGuard(), pwaManifest(), lazyStyles()],
    // As vite.web.config.ts: elkjs is not shipped, mermaid's ELK layout gets the stub.
    resolve: { alias: [{ find: /^elkjs(?:\/.*)?$/, replacement: resolve('src/renderer/elk-unsupported.ts') }] },
    build: { outDir: assets, emptyOutDir: true },
  });
}
const server = createFixture({ assets }).listen(Number(process.env.CLIENT_FIXTURE_PORT), '127.0.0.1');
// CLIENT_FIXTURE_LOG (playwright.config.ts): one line per request, fresh each start; a failed test gets its slice as
// fixture-server.log (test/failure-evidence-reporter.mjs, README「失败证据」).
if (process.env.CLIENT_FIXTURE_LOG) {
  const log = createWriteStream(process.env.CLIENT_FIXTURE_LOG, { flags: 'w' });
  server.on('request', (req, res) => {
    const started = Date.now();
    const line = end => log.write(`${new Date(started).toISOString()} ${req.method} ${req.url} ${end} ${Date.now() - started}ms\n`);
    res.once('finish', () => line(res.statusCode));
    res.once('close', () => { if (!res.writableFinished) line(`${res.headersSent ? res.statusCode : '-'} aborted`); });
  });
  process.on('uncaughtException', error => {
    appendFileSync(process.env.CLIENT_FIXTURE_LOG, `${new Date().toISOString()} uncaughtException ${error.stack ?? error}\n`);
    throw error;
  });
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { server.closeAllConnections(); server.close(); });
