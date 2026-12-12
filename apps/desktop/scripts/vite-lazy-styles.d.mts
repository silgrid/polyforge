import type { Plugin } from 'vite';

/** A lazily loaded view's CSS kept in the page's stylesheet at its old import place (vite-lazy-styles.mjs). */
export function lazyStyles(): Plugin;
