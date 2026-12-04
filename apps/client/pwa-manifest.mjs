// The installable web app's manifest and icons (PWA lane, dev.27), emitted by the web build (vite.web.config.ts) and
// the Playwright fixture's build (test/serve-fixture.mjs) as content-hashed files under assets/ — the Bundle ships only
// web/index.html and web/assets/ (workstation/bundle/package.mjs) — and linked from index.html. The service worker is
// not built here: the host generates /app/sw.js for the page it serves (workstation/service/app-worker.ts).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Icons are read from <root>/pwa/ (root is src/renderer in every build that uses this plugin); no import.meta, as
// scripts/vite-boot-guard.mjs, so a spec could load this file as CommonJS.
/**
 * [file, size, purpose], all written by apps/brand/generate.mjs from the app icon's masters: the manifest's icons, the
 * apple-touch icons (opaque full-bleed squares: iOS rounds them itself) and the tab icon (the small master, as SVG and
 * as a 32 px PNG; size 0 is any size).
 */
const files = [
  ['icon-192.png', 192, 'any'], ['icon-512.png', 512, 'any'], ['icon-maskable-512.png', 512, 'maskable'],
  ['apple-touch-icon-152.png', 152, 'apple'], ['apple-touch-icon-167.png', 167, 'apple'], ['apple-touch-icon-180.png', 180, 'apple'],
  ['favicon.svg', 0, 'tab'], ['favicon-32.png', 32, 'tab'],
];
/** `name-<hash>.ext`, as Vite names its assets: a name never changes its bytes (static.ts caches assets/ for good). */
const hashed = (file, source) => file.replace(/(\.[a-z]+)$/, `-${createHash('sha256').update(source).digest('hex').slice(0, 10)}$1`);

/** @returns {import('vite').Plugin} */
export function pwaManifest() {
  let assets = [];
  let base = '/';
  let manifest = '';
  let manifestName = '';
  return {
    name: 'polyforge-pwa-manifest',
    apply: 'build',
    configResolved(config) {
      base = config.base;
      assets = files.map(([file, size, purpose]) => {
        const source = readFileSync(join(config.root, 'pwa', file));
        return { name: hashed(file, source), source, size, purpose };
      });
      // The host's page is /app/ (start_url and scope); a relative base (the Playwright fixture's ./) resolves against
      // the manifest's own URL, <base>assets/manifest-<hash>.json, so ../ is the page there.
      const page = base.startsWith('/') ? base : '../';
      manifest = `${JSON.stringify({
        name: 'Polyforge', short_name: 'Polyforge', description: 'Polyforge 主机', lang: 'zh-CN', dir: 'ltr',
        id: page, start_url: page, scope: page, display: 'standalone', background_color: '#ffffff', theme_color: '#ffffff',
        icons: assets.filter(icon => icon.purpose === 'any' || icon.purpose === 'maskable')
          .map(icon => ({ src: icon.name, sizes: `${icon.size}x${icon.size}`, type: 'image/png', purpose: icon.purpose })),
      }, null, 2)}\n`;
      manifestName = hashed('manifest.json', manifest);
    },
    buildStart() {
      for (const icon of assets) this.emitFile({ type: 'asset', fileName: `assets/${icon.name}`, source: icon.source });
      this.emitFile({ type: 'asset', fileName: `assets/${manifestName}`, source: manifest });
    },
    transformIndexHtml: {
      order: 'post',
      handler() {
        const href = name => `${base}assets/${name}`;
        return [
          { tag: 'link', attrs: { rel: 'manifest', href: href(manifestName) }, injectTo: 'head' },
          ...assets.filter(icon => icon.purpose === 'tab').map(icon => ({ tag: 'link', injectTo: 'head', attrs: icon.size
            ? { rel: 'icon', type: 'image/png', sizes: `${icon.size}x${icon.size}`, href: href(icon.name) }
            : { rel: 'icon', type: 'image/svg+xml', sizes: 'any', href: href(icon.name) } })),
          ...assets.filter(icon => icon.purpose === 'apple')
            .map(icon => ({ tag: 'link', attrs: { rel: 'apple-touch-icon', sizes: `${icon.size}x${icon.size}`, href: href(icon.name) }, injectTo: 'head' })),
        ];
      },
    },
  };
}
