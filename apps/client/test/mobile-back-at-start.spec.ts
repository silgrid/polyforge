// carries: apps/client/src/renderer/main.tsx, apps/client/src/renderer/mobile-shell.ts, apps/client/src/shared/client-app-bridge.ts
// The host page hands a phone app its back button the moment its script starts (main.tsx installMobileShell, before the
// first render), not once data arrives (ANDLOAD, owner 2026-12-03: over 12–25 KB/s the Android app had waited a fixed
// 5 s for it and showed a false 「主机页面版本较旧」; the iPhone app dropped the same wait in dev.30). Once per phone width
// (playwright.config.ts phone-*).
import { expect, test } from '@playwright/test';
import { waitForBoot } from './boot-marker.mjs';

declare global {
  interface Window { __pfBackAt?: { boot: string | null; rootChildren: number; count: number } }
}

test('the page registers onBack when its script starts, before its first screen and without any data', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({
      platform: 'android', version: '0.1.0-test',
      onBack() {
        const root = document.getElementById('root');
        window.__pfBackAt = { boot: document.documentElement.dataset.pfBoot ?? null, rootChildren: root?.childElementCount ?? -1,
          count: (window.__pfBackAt?.count ?? 0) + 1 };
        return () => {};
      },
    }) });
  });
  // No reply from the host at all: a route that never answers keeps every API request pending for the whole test.
  let pending = 0;
  await page.route('**/api/**', () => { pending++; });
  await page.goto('/');
  expect(await waitForBoot(page)).toEqual({ boot: 'ready', fatal: null, detail: null });
  expect(pending, 'the page asked the host for data').toBeGreaterThan(0);
  expect(await page.evaluate(() => window.__pfBackAt)).toEqual({ boot: null, rootChildren: 0, count: 1 });
});
