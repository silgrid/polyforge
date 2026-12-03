import type { Page } from '@playwright/test';

/** window.__pfFatal (README「页面启动标记」). */
export type BootFatal = { code: string; message: string; at: string };
/** <html data-pf-boot> and data-pf-fatal, and window.__pfFatal; null where not set. */
export type BootState = { boot: 'ready' | 'fatal' | null; fatal: string | null; detail: BootFatal | null };

export function readBoot(page: Page): Promise<BootState>;
export function waitForBoot(page: Page, timeout?: number): Promise<BootState>;
export function describeBoot(state: BootState): string;
export function expectBooted(page: Page, timeout?: number): Promise<BootState>;
