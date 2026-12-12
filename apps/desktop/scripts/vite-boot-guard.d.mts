import type { Plugin } from 'vite';

/** The host page's boot guard first in <head> (vite-boot-guard.mjs, README「页面启动标记」). */
export function bootGuard(): Plugin;
