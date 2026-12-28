import type { Page } from '@playwright/test';

export type BootFatal = { code: string; message: string; at: string };
export type BootState = { boot: 'ready' | 'fatal' | null; fatal: string | null; detail: BootFatal | null };

export function readBoot(page: Page): Promise<BootState>;
export function waitForBoot(page: Page, timeout?: number): Promise<BootState>;
export function describeBoot(state: BootState): string;
export function expectBooted(page: Page, timeout?: number): Promise<BootState>;
