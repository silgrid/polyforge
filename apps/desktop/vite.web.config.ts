import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { pwaManifest } from './pwa-manifest.mjs';
import { bootGuard } from './scripts/vite-boot-guard.mjs';
import { lazyStyles } from './scripts/vite-lazy-styles.mjs';

export default defineConfig({
  root: fileURLToPath(new URL('./src/renderer/', import.meta.url)),
  base: '/app/',
  plugins: [react(), bootGuard(), pwaManifest(), lazyStyles()],
  resolve: {
    alias: [{ find: /^elkjs(?:\/.*)?$/, replacement: fileURLToPath(new URL('./src/renderer/elk-unsupported.ts', import.meta.url)) }],
  },
  build: {
    outDir: fileURLToPath(new URL('./out/web/', import.meta.url)),
    emptyOutDir: true,
  },
});
