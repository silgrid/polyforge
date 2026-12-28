// The installable web app's manifest and icons, as content-hashed files under assets/: the Bundle ships only
// web/index.html and web/assets/ (station/bundle/package.mjs). The host generates the service worker itself
// (station/src/app-worker.ts).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Icons are read from <root>/pwa/, written by apps/brand/generate.mjs. No import.meta here: a spec may load this file as
// CommonJS. [file, size, purpose]; the apple icons are opaque full-bleed squares, as iOS rounds them; size 0 is any size.
const files = [
  ['icon-192.png', 192, 'any'], ['icon-512.png', 512, 'any'], ['icon-maskable-512.png', 512, 'maskable'],
  ['apple-touch-icon-152.png', 152, 'apple'], ['apple-touch-icon-167.png', 167, 'apple'], ['apple-touch-icon-180.png', 180, 'apple'],
  ['favicon.svg', 0, 'tab'], ['favicon-32.png', 32, 'tab'],
];
/** Hashed because static.ts caches assets/ for good. */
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
            // A relative base (the Playwright fixture's ./) resolves against <base>assets/manifest-<hash>.json: ../ is the page.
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
