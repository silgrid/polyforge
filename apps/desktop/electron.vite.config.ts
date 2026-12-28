import { defineConfig } from 'electron-vite';
import { resolve } from 'node:path';

export default defineConfig({
  // ssh2 requires this optional native helper in a try/catch: unbundled, the app falls back to plain JavaScript.
  main: { build: { lib: { entry: 'src/main/index.ts' }, externalizeDeps: { include: ['cpu-features'] } } },
  preload: {
    build: { lib: { entry: { index: 'src/preload/index.ts', 'local-workstation': 'src/preload/local-workstation.ts' } } },
  },
  renderer: {
    root: 'src/launcher',
    base: './',
    build: { minify: true, rollupOptions: { input: resolve('src/launcher/index.html') } },
  },
});
