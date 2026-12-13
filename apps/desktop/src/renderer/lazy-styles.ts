// The mark of a lazily loaded view's stylesheets (lazy-view.tsx): `import './lazy-styles.ts?of=@polyforge/ui/memory'` in
// its importer, where its static import was. The build (scripts/vite-lazy-styles.mjs) turns the mark into the view's
// CSS imports, so they stay in the page's stylesheet in their old order; without that plugin it is this empty module.
export {};
