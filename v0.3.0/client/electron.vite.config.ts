import { defineConfig } from 'electron-vite';
import { resolve } from 'node:path';

export default defineConfig({
  main: { build: { lib: { entry: 'src/main/index.ts' } } },
  preload: {
    build: { lib: { entry: { index: 'src/preload/index.ts', 'local-workstation': 'src/preload/local-workstation.ts' } } },
  },
  renderer: {
    root: 'src/launcher',
    base: './',
    // Keep out/renderer/index.html so existing file-origin settings remain readable.
    build: { minify: true, rollupOptions: { input: resolve('src/launcher/index.html') } },
  },
});
