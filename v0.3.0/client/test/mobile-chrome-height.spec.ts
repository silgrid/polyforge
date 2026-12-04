// carries: v0.3.0/client/src/renderer/app-shell.css, v0.3.0/client/src/renderer/session-panes.css, v0.3.0/client/src/renderer/work-items-view.css
// The phone's chrome 15% shorter (owner 2026-12-03, MOBH), once per phone width (playwright.config.ts phone-*), 844 px
// tall: on a phone's touch screen the top bar, the session tab bar, every side panel's tab header and the work page's
// 工单/任务 tabs keep 85% of their old height, in whole pixels, and their controls shrink with them yet stay 32 px
// targets at least. The safe areas of the iPhone app and an installed PWA stay outside the bar. A desktop keeps its sizes
// (side-panel.spec.ts, desktop-chrome.spec.ts).
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

/** The heights before (dev.27 at 390×844, touch), and 85% of each. */
const before = { topbar: 48, topControl: 44, tabbar: 42, tabControl: 38, workTabs: 48, workTab: 44 } as const;
const shorter = (px: number) => Math.round(px * .85);
const target = 32;

type Box = { top: number; bottom: number; height: number };
const box = (locator: Locator): Promise<Box> => locator.evaluate(element => {
  const { top, bottom, height } = element.getBoundingClientRect();
  return { top, bottom, height };
});
const tool = (page: Page, name: string) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name, exact: true });
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const navButton = (page: Page) => page.getByRole('button', { name: '会话导航', exact: true });

/** Each of `controls` is `height` tall (a 32 px target at least) and lies inside `bar`. */
async function controlsInside(bar: Locator, controls: Locator, height?: number) {
  const outer = await box(bar);
  const all = await controls.all();
  expect(all.length, String(controls)).toBeGreaterThan(0);
  for (const control of all) {
    if (!(await control.isVisible())) continue;
    const inner = await box(control);
    if (height !== undefined) {
      expect(inner.height, String(control)).toBe(height);
      expect(inner.height, String(control)).toBeGreaterThanOrEqual(target);
    }
    expect(inner.top, String(control)).toBeGreaterThanOrEqual(outer.top);
    expect(inner.bottom, String(control)).toBeLessThanOrEqual(outer.bottom);
  }
}

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
}

async function openSession(page: Page) {
  await navButton(page).click();
  await rail(page).getByRole('button', { name: /^Pi 历史/ }).click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
}

test.beforeEach(async ({ page, request }) => {
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 844 });
  expect((await request.post('/__fixture/reset', { data: { workspaces: {
    list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'public', projects: ['polyforge'] }] }],
    cells: [{ profile: 'public', state: 'serving', configHash: 'sha-1' }],
  } } })).ok()).toBe(true);
});

test('the top bar and the session tab bar are 15% shorter, their controls inside them', async ({ page }) => {
  await signIn(page);
  await openSession(page);
  const topbar = page.locator('.shell-topbar');
  expect((await box(topbar)).height).toBe(shorter(before.topbar));
  await controlsInside(topbar, page.locator('.shell-topbar :is(.shell-mobile-nav, .shell-top-tools .shell-icon-button, .shell-station-menu summary)'),
    shorter(before.topControl));
  const tabbar = page.locator('.pane-tabbar');
  expect((await box(tabbar)).height).toBe(shorter(before.tabbar));
  expect((await box(tabbar)).top).toBe((await box(topbar)).bottom);
  await controlsInside(tabbar, tabbar.locator('.pane-tab-add'), shorter(before.tabControl));
  await controlsInside(tabbar, tabbar.locator(':is(.pane-tab-select, .pane-tab-close)'));
});

test('every side panel tab header shrinks with the session tab bar', async ({ page }) => {
  await signIn(page);
  await openSession(page);
  const tabbar = await box(page.locator('.pane-tabbar'));
  for (const [name, header] of [['工单', '.jobs-pane > header'], ['团队消息', '.team-messages > header'], ['文件', '.shell-files-panel > header']] as const) {
    await tool(page, name).click();
    const head = page.locator(header);
    await expect(head).toBeVisible();
    expect((await box(head)).height, name).toBe(shorter(before.tabbar));
    expect((await box(head)).top, name).toBe(tabbar.top);
    await controlsInside(head, head.locator('[role="tab"], .shell-icon-button'));
  }
});

test('the work page\'s 工单/任务 tabs are 15% shorter', async ({ page }) => {
  await signIn(page);
  await navButton(page).click();
  await rail(page).getByRole('button', { name: '工单入口' }).click();
  const tabs = page.getByRole('navigation', { name: '工作分类' });
  await expect(tabs).toBeVisible();
  expect((await box(tabs)).height).toBe(shorter(before.workTabs));
  await controlsInside(tabs, tabs.getByRole('button'), shorter(before.workTab));
});

test('the phone apps keep their safe areas: the bar sits below the status bar at its shorter height', async ({ page }) => {
  // The Android app pads its WebView itself (no inset); the iPhone app and an installed PWA leave the status bar and the
  // home indicator to env(safe-area-inset-*): Chromium's override stands in for an iPhone with a Dynamic Island.
  await page.addInitScript(() => Object.defineProperty(window, 'polyforgeClient', {
    value: Object.freeze({ platform: 'android', version: '0.1.0-test', onBack() { return () => {}; } }) }));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34, left: 0, right: 0 } });
  await signIn(page);
  await expect(page.locator('html')).toHaveAttribute('data-shell', 'android');
  expect(await page.locator('.app-shell').evaluate(element => getComputedStyle(element).paddingTop)).toBe('59px');
  const topbar = await box(page.locator('.shell-topbar'));
  expect(topbar).toEqual({ top: 59, bottom: 59 + shorter(before.topbar), height: shorter(before.topbar) });
  expect((await box(page.locator('.pane-tabbar'))).top).toBe(topbar.bottom);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, bottom: 0, left: 0, right: 0 } });
  expect((await box(page.locator('.shell-topbar'))).top).toBe(0);
});
