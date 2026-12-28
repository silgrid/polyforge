// Puts boot-guard.js (README「页面启动标记」) first in <head> as a classic script: built, a hashed file under assets/, so
// every server of the page serves it; on a dev server, the source. No import.meta: Playwright loads this file as CommonJS.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const devPath = '/__pf-boot-guard.js';
// Right after the page's CSP: the guard must run before the bundle's script and stylesheet can fail.
const csp = /<meta http-equiv="Content-Security-Policy"[^>]*>/i;

/** @returns {import('vite').Plugin} */
export function bootGuard() {
  let base = '/';
  let build = false;
  let source = '';
  return {
    name: 'polyforge-boot-guard',
    configResolved(config) {
      base = config.base;
      build = config.command === 'build';
      source = join(config.root, 'boot-guard.js');
    },
    async buildStart() {
      if (build) this.emitFile({ type: 'asset', name: 'boot-guard.js', source: await readFile(source, 'utf8') });
    },
    configureServer(server) {
      server.middlewares.use(devPath, async (_req, res) => {
        res.setHeader('content-type', 'text/javascript; charset=utf-8');
        res.end(await readFile(source));
      });
    },
    transformIndexHtml(html, ctx) {
      let src = devPath;
      if (ctx.bundle) {
        const asset = Object.values(ctx.bundle).find(file => file.type === 'asset' &&
          (file.names?.includes('boot-guard.js') || file.name === 'boot-guard.js'));
        if (!asset) throw new Error('vite-boot-guard: boot-guard.js was not emitted');
        src = `${base}${asset.fileName}`;
      }
      const tag = `<script src="${src}"></script>`;
      return csp.test(html) ? html.replace(csp, meta => `${meta}\n  ${tag}`) : [{ tag: 'script', attrs: { src }, injectTo: 'head-prepend' }];
    },
  };
}
