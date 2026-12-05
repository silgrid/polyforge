// Puts the host page's boot guard (src/renderer/boot-guard.js, README「页面启动标记」) first in <head> as a classic script:
// built, it is assets/boot-guard-<hash>.js, so every server of the page that serves assets/ (the station, the Playwright
// fixture, the Electron smokes) serves it too and browsers keep it like the other hashed files; on a dev server it is
// served from the source. Used by vite.web.config.ts, test/serve-fixture.mjs and test/boot-fatal.spec.ts, each with
// root src/renderer (no import.meta here: Playwright loads this file into a spec as CommonJS).
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const devPath = '/__pf-boot-guard.js';
// Right after the page's CSP, before anything that loads: the guard must run before the bundle's script and stylesheet
// can fail. A page without that meta gets it first in <head>.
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
