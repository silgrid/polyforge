// carries: apps/desktop/src/renderer/main.tsx, packages/ui/src/kit/mobile-shell.ts, apps/desktop/src/shared/client-app-bridge.ts
import { expect, test } from '@playwright/test';
import { waitForBoot } from './boot-marker.mjs';

declare global {
  interface Window { __pfBackAt?: { boot: string | null; rootChildren: number; count: number } }
}

test('the page registers onBack when its script starts, before its first screen and without any data', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({
      platform: 'android', version: '0.1.0-test', listHosts: async () => [], switchHost: async () => ({ ok: true }), openHostList() {},
      onBack() {
        const root = document.getElementById('root');
        window.__pfBackAt = { boot: document.documentElement.dataset.pfBoot ?? null, rootChildren: root?.childElementCount ?? -1,
          count: (window.__pfBackAt?.count ?? 0) + 1 };
        return () => {};
      },
    }) });
  });
  let pending = 0;
  await page.route('**/api/**', () => { pending++; });
  await page.goto('/');
  expect(await waitForBoot(page)).toEqual({ boot: 'ready', fatal: null, detail: null });
  expect(pending, 'the page asked the host for data').toBeGreaterThan(0);
  expect(await page.evaluate(() => window.__pfBackAt)).toEqual({ boot: null, rootChildren: 0, count: 1 });
});
