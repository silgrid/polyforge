// carries: apps/client/src/renderer/SettingsView.tsx, apps/client/src/renderer/settings/nav.tsx, apps/client/src/renderer/settings/ui.tsx, apps/client/src/renderer/settings/SettingsInterface.tsx, apps/client/src/renderer/settings-view.css, apps/client/src/renderer/settings/inline.css, apps/client/src/renderer/client-state.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fontSize, fontWeight, screens } from './screens.ts';
import { expectSettingsPage, goToSettings, settingsDialog as settings, settingsLists, settingsNav as nav } from './settings-nav.ts';

// 设置's frame (dev.30 SETFRAME; dev.31 SETLAYOUT: dev.29's layout again): the first column's rows and 界面's and 主机's
// lists, a page column of at least 600px at a 1280px window, no footer and no 「完成」 (× and Esc close), the page shown
// last opening next, and dev.29's rows.

const go = goToSettings;
const screen = screens[0];

async function signIn(page: Page, data: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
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

test('the first column lists its rows; 界面 and 主机 list their pages beside the page, which keeps at least 560px', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await open(page);
  // No titled groups: every row a button of the one navigation.
  await expect(nav(page).getByRole('group')).toHaveCount(0);
  await expect(nav(page).getByRole('button')).toHaveText(['界面', '主机', 'Harness', 'AIHub', '工作空间', '帮助与反馈']);
  await expectSettingsPage(page, '外观');
  await expect(settings(page).getByRole('heading', { name: '外观', level: 2 })).toBeVisible();
  expect(await pageWidth(page)).toBeGreaterThanOrEqual(560);
  // Every page of 界面 and 主机, then the pages standing alone.
  const pages = [...settingsLists['界面'], ...settingsLists['主机'], 'Harness', '工作空间', '帮助与反馈'];
  for (const name of pages) {
    await go(page, name);
    await expectSettingsPage(page, name);
    await expect(settings(page).getByRole('heading', { name: name === '此主机' ? /^此主机/ : name, exact: name !== '此主机', level: 2 }).first())
      .toBeVisible();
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
  await expect(nav(page).getByRole('button', { name: '工作空间', exact: true })).toHaveAttribute('aria-current', 'page');
  await go(page, '开发环境');
  await page.keyboard.press('Escape');
  // Kept in the host's client state: a new page load opens on it as well, in 主机's list.
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.settingsPage).toBe('environment');
  await page.reload();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await open(page);
  await expectSettingsPage(page, '开发环境');
});

// polyforge#316: 能力档 is gone; a client state that remembers it opens Harness › 默认值 at the host default chain.
test('设置 remembered on the removed 能力档 page opens the host default chain in Harness', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  expect((await page.request.patch('/api/client-state', { data: { settingsPage: 'tiers' } })).ok()).toBe(true);
  await page.reload();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await open(page);
  await expectSettingsPage(page, 'Harness');
  await expect(settings(page).getByRole('region', { name: '主机默认回退链', exact: true })).toBeInViewport();
});

test('dev.29\'s rows: a section\'s title at the body\'s size; a row\'s help under its label; the controls end on one line', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await open(page);
  await go(page, '使用偏好');
  const sectionTitle = settings(page).getByRole('heading', { name: '侧栏', exact: true, level: 3 });
  const rowLabel = settings(page).locator('.pf-inline-label', { hasText: '显示已过滤的会话' });
  const style = (element: typeof sectionTitle) => element.evaluate(node => {
    const { fontSize: size, fontWeight: weight } = getComputedStyle(node);
    return { size, weight };
  });
  expect(await style(sectionTitle)).toEqual({ size: fontSize(screen, 13), weight: fontWeight(screen, 500, 13) });
  expect(await style(rowLabel)).toEqual({ size: fontSize(screen, 13), weight: fontWeight(screen, 400, 13) });
  // The page says where it writes, once beside its title; the section does not repeat it (UI-COPY A22).
  await expect(sectionTitle.locator('xpath=..')).not.toContainText('此主机');
  await expect(settings(page).locator('.pf-settings-page:not([hidden]) .pf-settings-page-scope')).toHaveText('此主机');
  // The help line runs under the label, on the left; the switch sits at the row's right end; a line between rows.
  const row = settings(page).locator('.pf-settings-row', { hasText: '显示已过滤的会话' });
  const [label, help, control, whole] = await Promise.all(['.pf-inline-label', '.pf-settings-help', '.pf-inline-control']
    .map(part => row.locator(part).boundingBox()).concat(row.boundingBox()));
  expect(help!.y).toBeGreaterThanOrEqual(label!.y + label!.height - 1);
  expect(help!.x).toBeLessThanOrEqual(label!.x + 1);
  expect(Math.abs(control!.x + control!.width - (whole!.x + whole!.width))).toBeLessThanOrEqual(1);
  expect(await row.evaluate(node => getComputedStyle(node).borderTopWidth)).toBe('1px');
  // A help line is grey text, not a box (a footer fold has a class of its own).
  expect(await row.locator('.pf-settings-help').evaluate(node => {
    const style = getComputedStyle(node);
    return { background: style.backgroundColor, padding: style.padding, size: style.fontSize };
  })).toEqual({ background: 'rgba(0, 0, 0, 0)', padding: '0px', size: fontSize(screen, 12) });
  // Every control of the page ends on one line: the rows' right edge.
  const ends = await settings(page).locator('.pf-settings-page:not([hidden]) .pf-settings-row > :nth-child(2)').evaluateAll(cells =>
    [...new Set(cells.map(cell => Math.round(cell.getBoundingClientRect().right)))]);
  expect(ends).toHaveLength(1);
});
