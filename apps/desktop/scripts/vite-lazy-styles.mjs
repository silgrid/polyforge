// Keeps a lazily loaded view's stylesheets in the page's one stylesheet, where a static import of the view would have
// put them (BUNDLESPLIT; src/renderer/lazy-view.tsx). A view split into its own chunk would otherwise bring its
// CSS as a stylesheet of its own, added after the page's when it loads: rules of equal specificity then win where a
// static import would have them lose (a hidden panel shown, a disabled button's cursor). So the importer marks the view's old import place:
//
//   import './lazy-styles.ts?of=@polyforge/ui/memory';
//
// and this plugin makes that import the view's stylesheets, every CSS file its static imports reach, in the order a
// static import would load them (each where it is first reached; one the page reached before stays there). Its
// scripts stay in the view's chunk. Without the plugin (a Vite dev server) lazy-styles.ts is an empty module: the
// view's CSS then comes with the view.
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
        // Another view's mark: its stylesheets in its place.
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
