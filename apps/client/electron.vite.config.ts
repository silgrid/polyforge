import { defineConfig } from 'electron-vite';
import { resolve } from 'node:path';

export default defineConfig({
  // ssh2's optional native helper stays out of the bundle: its require sits in a try/catch, so the packaged app (no
  // node_modules) falls back to plain JavaScript, as it does for ssh2's own sshcrypto.node.
  main: { build: { lib: { entry: 'src/main/index.ts' }, externalizeDeps: { include: ['cpu-features'] } } },
  preload: {
    build: { lib: { entry: { index: 'src/preload/index.ts', 'local-workstation': 'src/preload/local-workstation.ts',
      'native-sudo-prompt': 'src/preload/native-sudo-prompt.ts' } } },
  },
  renderer: {
    root: 'src/launcher',
    base: './',
    build: { minify: true, rollupOptions: { input: { launcher: resolve('src/launcher/index.html'), prompt: resolve('src/launcher/sudo-prompt.html') } } },
  },
});
