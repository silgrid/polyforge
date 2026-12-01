import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root: fileURLToPath(new URL('./src/renderer/', import.meta.url)),
  base: '/app/',
  plugins: [react()],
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
