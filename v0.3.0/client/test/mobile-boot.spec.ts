// carries: v0.3.0/client/src/renderer/boot-guard.js, v0.3.0/client/src/renderer/boot-status.tsx, v0.3.0/client/src/renderer/main.tsx, v0.3.0/client/src/renderer/mobile-shell.ts, v0.3.0/client/test/boot-marker.mjs
// The host page in a phone app's shell (Android, iPhone) starts ready and never fatal at every phone width: the shells
// poll the same marker (README「页面启动标记」).
import { expect, test } from '@playwright/test';
import { waitForBoot } from './boot-marker.mjs';

for (const platform of ['android', 'ios'] as const) {
  test(`the page in the ${platform} shell starts ready, never fatal`, async ({ page }) => {
    await page.addInitScript(name => {
      Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({ platform: name, version: '0.1.0-test' }) });
    }, platform);
    await page.goto('/');
    expect(await waitForBoot(page)).toEqual({ boot: 'ready', fatal: null, detail: null });
    await expect(page.locator('html')).toHaveAttribute('data-shell', platform);
    await expect(page.getByRole('alert').filter({ hasText: 'Polyforge 页面无法启动' })).toHaveCount(0);
  });
}
