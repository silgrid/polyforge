// Keeps a lazily loaded view's CSS in the page's one stylesheet. In a chunk of its own it would load after the page's,
// and rules of equal specificity would win where a static import has them lose. The importer marks the place:
//   import './lazy-styles.ts?of=@polyforge/ui/memory';
// and gets every CSS file the view's static imports reach, in their order. On a Vite dev server, without this plugin,
// lazy-styles.ts is an empty module and the CSS comes with the view.
const prefix = '\0lazy-styles:';
const marker = /(?:^|\/)lazy-styles\.ts\?of=(.+)$/;
const css = /\.css(?:$|\?)/;

/** @returns {import('vite').Plugin} */
export function lazyStyles() {
  return {
    name: 'polyforge-lazy-styles',
    apply: 'build',
        // Before Vite's own resolver, which would resolve the mark to lazy-styles.ts itself.
    enforce: 'pre',
    async resolveId(source, importer) {
      const of = marker.exec(source)?.[1];
      if (of === undefined) return;
      const view = await this.resolve(decodeURIComponent(of), importer, { skipSelf: true });
      if (!view) this.error(`lazy-styles: cannot resolve ${of} from ${importer}`);
      return prefix + view.id;
    },
    async load(id) {
      if (!id.startsWith(prefix)) return;
      const sheets = [];
      const seen = new Set();
      const walk = async module => {
        if (seen.has(module)) return;
        seen.add(module);
        if (css.test(module)) sheets.push(module);
        else if (module.startsWith(prefix)) await walk(module.slice(prefix.length));
        else if (!module.startsWith('\0')) {
          for (const dependency of (await this.load({ id: module, resolveDependencies: true })).importedIds) await walk(dependency);
        }
      };
      await walk(id.slice(prefix.length));
      return sheets.map(sheet => `import ${JSON.stringify(sheet)};`).join('\n');
    },
  };
}
