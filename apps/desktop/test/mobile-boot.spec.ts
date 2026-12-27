// carries: apps/desktop/src/renderer/boot-guard.js, apps/desktop/src/renderer/boot-status.tsx, apps/desktop/src/renderer/main.tsx, packages/ui/src/kit/mobile-shell.ts, apps/desktop/test/boot-marker.mjs
// The host page in the phone app's shell (Android) starts ready and never fatal at 390: the shell
// polls the same marker (README「页面启动标记」).
import { expect, test } from '@playwright/test';
import { waitForBoot } from './boot-marker.mjs';

test('the page in the android shell starts ready, never fatal', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({ platform: 'android', version: '0.1.0-test' }) });
  });
  await page.goto('/');
  expect(await waitForBoot(page)).toEqual({ boot: 'ready', fatal: null, detail: null });
  await expect(page.locator('html')).toHaveAttribute('data-shell', 'android');
  await expect(page.getByRole('alert').filter({ hasText: 'Polyforge 页面无法启动' })).toHaveCount(0);
});
