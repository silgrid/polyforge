import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { pwaManifest } from './pwa-manifest.mjs';
import { bootGuard } from './scripts/vite-boot-guard.mjs';

export default defineConfig({
  root: fileURLToPath(new URL('./src/renderer/', import.meta.url)),
  base: '/app/',
  // bootGuard: the page's boot guard first in <head> (README「页面启动标记」); test/serve-fixture.mjs builds with it too.
  // pwaManifest: the installable web app's manifest and icons, under assets/ (pwa-manifest.mjs).
  plugins: [react(), bootGuard(), pwaManifest()],
  // elkjs is not shipped: mermaid's ELK layout gets a stub that fails with one line (src/renderer/elk-unsupported.ts).
  // test/serve-fixture.mjs builds with the same alias.
  resolve: {
    alias: [{ find: /^elkjs(?:\/.*)?$/, replacement: fileURLToPath(new URL('./src/renderer/elk-unsupported.ts', import.meta.url)) }],
  },
  build: {
    outDir: fileURLToPath(new URL('./out/web/', import.meta.url)),
    emptyOutDir: true,
  },
});
