// carries: apps/desktop/src/renderer/SettingsView.tsx, apps/desktop/src/renderer/settings/nav.tsx, packages/ui/src/kit/settings/ui.tsx, packages/ui/src/settings/SettingsInterface.tsx, apps/desktop/src/renderer/settings-view.css, packages/ui/src/kit/settings/inline.css, packages/ui/src/kit/client-state.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fontSize, fontWeight, screens } from './screens.ts';
import { expectSettingsPage, goToSettings, settingsDialog as settings, settingsLists, settingsNav as nav, settingsPage } from './settings-nav.ts';

// 设置's frame (dev.30 SETFRAME; dev.31 SETLAYOUT: dev.29's layout again): the first column's rows and 界面's and 主机's
// lists, a page column of at least 600px at a 1280px window, no footer and no 「完成」 (× and Esc close), the page shown
// last opening next, and dev.29's rows.

const go = goToSettings;
const screen = screens[0];

async function signIn(page: Page, data: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function open(page: Page) {
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(settings(page)).toBeVisible();
}

/**
 * The page column's width: what a page's rows can use (beside 界面's and 主机's list, the page itself otherwise). At a
 * 1280px window the page beside the list is about 573px (dev.29's 509, its dialog 10% smaller).
 */
const pageWidth = (page: Page) => settings(page).locator('.pf-settings-page:not([hidden])').evaluate(section => section.clientWidth);

test.use({ viewport: { width: 1280, height: 980 }, deviceScaleFactor: screen.deviceScaleFactor });

test('every page is reached from the menu and keeps at least 560px', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await open(page);
  await expectSettingsPage(page, '外观');
  await expect(settings(page).getByRole('heading', { name: '外观', level: 2 })).toBeVisible();
  expect(await pageWidth(page)).toBeGreaterThanOrEqual(560);
  // Each page's title is its object's name: the host's, the first Harness's, the first workspace's.
  const titles: Record<string, RegExp> = { 此主机: /已连接$/, Harness: /^Pi/, 工作空间: /^work$/ };
  for (const name of [...settingsLists['界面'], ...settingsLists['主机'], 'Harness', '工作空间', '帮助与反馈']) {
    await go(page, name);
    await expectSettingsPage(page, name);
    await expect(settingsPage(page).getByRole('heading', { level: 2 })).toHaveText(titles[name] ?? name);
  }
  expect(await pageWidth(page)).toBeGreaterThanOrEqual(560);
});

test('no footer and no 「完成」: × and Esc close 设置', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await open(page);
  await expect(settings(page).getByRole('button', { name: '完成', exact: true })).toHaveCount(0);
  await expect(settings(page).locator('footer')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(settings(page)).toHaveCount(0);
  await open(page);
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  await expect(settings(page)).toHaveCount(0);
});

test('设置 opens on the page shown last, after a reload too', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await open(page);
  await go(page, '工作空间');
  await page.keyboard.press('Escape');
  await open(page);
  await expectSettingsPage(page, '工作空间');
  await go(page, '对外访问');
  await page.keyboard.press('Escape');
  // Kept in the host's client state: a new page load opens on it as well, in 主机's list.
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.settingsPage).toBe('remote');
  await page.reload();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await open(page);
  await expectSettingsPage(page, '对外访问');
});

test('card rows: a section\'s title above its card; the label on the left, the controls on one right edge; a select tints under the pointer', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await open(page);
  await go(page, '使用偏好');
  const sectionTitle = settings(page).getByRole('heading', { name: '侧栏', exact: true, level: 3 });
  await expect(sectionTitle).toBeVisible();
  // The title line is the title alone.
  await expect(settingsPage(page).locator('.pf-settings-page-head')).toHaveText('使用偏好');
  const row = settings(page).locator('.pf-set-row', { hasText: '显示已隐藏的会话' });
  const label = row.locator('.pf-set-row-label');
  const [labelBox, controlBox] = await Promise.all([label.boundingBox(), row.locator('.pf-set-row-control').boundingBox()]);
  const contentRight = await row.evaluate(node => { const box = node.getBoundingClientRect(); const style = getComputedStyle(node);
    return box.right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth); });
  expect(Math.abs(controlBox!.x + controlBox!.width - contentRight)).toBeLessThanOrEqual(1);
  expect(labelBox!.x).toBeLessThan(controlBox!.x);
  expect(await row.evaluate(node => getComputedStyle(node).borderTopWidth)).toBe('1px');
  // Every control of the page ends on one line: the rows' right edge.
  const ends = await settings(page).locator('.pf-settings-page:not([hidden]) .pf-set-row-control').evaluateAll(cells =>
    [...new Set(cells.map(cell => Math.round(cell.getBoundingClientRect().right)))]);
  expect(ends).toHaveLength(1);
  await go(page, '终端');
  const font = settings(page).getByRole('combobox', { name: '字体', exact: true });
  await expect(font).toHaveCSS('background-color', 'rgb(245, 245, 246)');
  await font.hover();
  await expect(font).toHaveCSS('background-color', 'rgb(236, 236, 239)');
});
