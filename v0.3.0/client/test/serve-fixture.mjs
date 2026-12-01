import { resolve } from 'node:path';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import { createFixture } from './fixture.mjs';

const assets = resolve(process.env.CLIENT_FIXTURE_ASSETS ?? '.cache/browser-fixture');
await build({
  configFile: false, root: 'src/renderer', base: './', mode: 'fixture', plugins: [react()],
  // As vite.web.config.ts: elkjs is not shipped, mermaid's ELK layout gets the stub.
  resolve: { alias: [{ find: /^elkjs(?:\/.*)?$/, replacement: resolve('src/renderer/elk-unsupported.ts') }] },
  build: { outDir: assets, emptyOutDir: true },
});
const server = createFixture({ assets }).listen(Number(process.env.CLIENT_FIXTURE_PORT), '127.0.0.1');
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { server.closeAllConnections(); server.close(); });
