// carries: packages/ui/src/kit/mobile-shell.ts, apps/desktop/src/renderer/style.css, apps/desktop/src/renderer/app-shell.css, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/shared/client-app-bridge.ts, apps/android/app/src/main/kotlin/dev/polyforge/android/ShellPolicy.kt, apps/desktop/test/phone-fixture.ts
// The page reaches the screen's bottom edge, on a phone at 390: in the Android app the
// page says it pads its own bottom (the shim's onBottomInset, ShellPolicy.kt), the app lays the WebView under the
// navigation bar and tells the page its height; in the iPhone app and an installed PWA the home indicator's safe area
// is the browser's. Either way the bottom strip is padding inside the page, painted in the colour of what ends above
// it: the composer's surface on a session (or under a side panel), the canvas on a data page — never a band of
// another colour under the composer. Without an inset (a browser, an older app) there is no strip.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fromDrawer, openPhoneApp, tool } from './phone-fixture.ts';

test.describe.configure({ timeout: 90_000 });

const colour = (page: Page, token: string) => page.evaluate(name => {
  const probe = document.createElement('span');
  probe.style.color = `var(${name})`;
  document.body.append(probe);
  const value = getComputedStyle(probe).color;
  probe.remove();
  return value;
}, token);

/** The strip under the page: its height and colour, and the app shell's bottom padding. */
const strip = (page: Page) => page.locator('.app-shell').evaluate(element => {
  const after = getComputedStyle(element, '::after');
  return { height: after.height, background: after.backgroundColor, padding: getComputedStyle(element).paddingBottom };
});

test('in the Android app the page lies over the navigation bar: the strip under the composer is the composer\'s surface @phone-390-only', async ({ page }) => {
  await page.addInitScript(() => { (window as unknown as { __pfNavInset: number }).__pfNavInset = 48; });
  await openPhoneApp(page);
  await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('--pf-app-inset-bottom'))).toBe('48px');
  await fromDrawer(page, 'Pi 历史', true);
  const surface = await colour(page, '--surface');
  expect(await strip(page)).toEqual({ height: '48px', background: surface, padding: '48px' });
  // The composer ends above the bar; the strip's colour carries on below it.
  const height = page.viewportSize()!.height;
  const bar = (await page.locator('.session-composer-bar').boundingBox())!;
  expect(bar.y + bar.height).toBeLessThanOrEqual(height - 48);
  expect(await page.locator('.session-dock').evaluate(element => getComputedStyle(element.closest('.conversation-pane')!).backgroundColor)).toBe(surface);
  await page.screenshot({ path: test.info().outputPath(`android-session-${page.viewportSize()!.width}.png`) });
  // A side panel over the page ends on its surface too; a data page on the canvas.
  await tool(page, '运行态').click();
  expect((await strip(page)).background).toBe(surface);
  await tool(page, '运行态').click();
  await fromDrawer(page, '工单入口');
  expect((await strip(page)).background).toBe(await colour(page, '--canvas'));
  // The drawer keeps its last row above the bar.
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  const drawer = page.locator('#session-navigation');
  expect(await drawer.evaluate(element => getComputedStyle(element).paddingBottom)).toBe('48px');
  const foot = (await drawer.locator('.shell-rail-footer').boundingBox())!;
  expect(foot.y + foot.height).toBeLessThanOrEqual(height - 48);
});

test('in the iPhone app the home indicator\'s safe area is the same strip, in the composer\'s colour @phone-390-only', async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, bottom: 34, left: 0, right: 0 } });
  await openPhoneApp(page);
  await fromDrawer(page, 'Pi 历史', true);
  expect(await strip(page)).toEqual({ height: '34px', background: await colour(page, '--surface'), padding: '34px' });
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, bottom: 0, left: 0, right: 0 } });
});

test('without an inset (a browser, an app that does not lay the page under its bar) there is no strip @phone-390-only', async ({ page }) => {
  await openPhoneApp(page);
  await fromDrawer(page, 'Pi 历史', true);
  expect(await page.evaluate(() => document.documentElement.style.getPropertyValue('--pf-app-inset-bottom'))).toBe('0px');
  const { height, padding } = await strip(page);
  expect({ height, padding }).toEqual({ height: '0px', padding: '0px' });
  const bar = (await page.locator('.session-composer-bar').boundingBox())!;
  expect(page.viewportSize()!.height - (bar.y + bar.height)).toBeLessThanOrEqual(12);
});
