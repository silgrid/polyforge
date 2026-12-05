// carries: apps/client/src/renderer/SettingsView.tsx, apps/client/src/renderer/settings/nav.tsx, apps/client/src/renderer/settings/ui.tsx, apps/client/src/renderer/settings/SettingsInterface.tsx, apps/client/src/renderer/settings-view.css, apps/client/src/renderer/settings/inline.css, apps/client/src/renderer/client-state.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fontSize, fontWeight, screens } from './screens.ts';

// 设置's frame (dev.30 SETFRAME): the grouped navigation with no second list, a page column of at least 700px at a
// 1280px window, no footer and no 「完成」 (× and Esc close), the page shown last opening next, and three levels of type.

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const nav = (page: Page) => settings(page).getByRole('navigation', { name: '设置分类', exact: true });
const go = (page: Page, name: string) => nav(page).getByRole('button', { name, exact: true }).click();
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

/** The page column's width inside its padding: what a page's rows can use. */
const pageWidth = (page: Page) => settings(page).locator('.pf-settings-content').evaluate(content => {
  const style = getComputedStyle(content);
  return content.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
});

test.use({ viewport: { width: 1280, height: 980 }, deviceScaleFactor: screen.deviceScaleFactor });

test('the navigation lists every page in its group, with no second list, and leaves a page at least 700px', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await open(page);
  // 界面, 主机 and AIHub are titled groups; Harness, 子代理, 能力档 and 工作空间 stand alone.
  await expect(nav(page).getByRole('group')).toHaveCount(5);
  for (const [title, pages] of [['界面', ['外观', '使用偏好', '终端']], ['主机', ['此主机', 'GitHub', 'Git 身份', '对外访问', '手机', '开发环境']],
    ['AIHub', ['连接', '项目']]] as const) {
    await expect(nav(page).getByRole('group', { name: title, exact: true }).getByRole('button')).toHaveText([...pages]);
  }
  await expect(nav(page).getByRole('button')).toHaveText(['外观', '使用偏好', '终端', '此主机', 'GitHub', 'Git 身份', '对外访问', '手机', '开发环境',
    'Harness', '子代理', '能力档', '连接', '项目', '工作空间']);
  await expect(settings(page).getByRole('navigation')).toHaveCount(1);
  await expect(nav(page).getByRole('button', { name: '外观', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(settings(page).getByRole('heading', { name: '外观', level: 2 })).toBeVisible();
  expect(await pageWidth(page)).toBeGreaterThanOrEqual(700);

  for (const [name, heading] of [['使用偏好', '使用偏好'], ['终端', '终端'], ['此主机', /^此主机/], ['子代理', '子代理'], ['连接', 'AIHub'],
    ['项目', '项目'], ['工作空间', '工作空间']] as const) {
    await go(page, name);
    await expect(nav(page).getByRole('button', { name, exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(settings(page).getByRole('heading', { name: heading, exact: true, level: 2 }).first()).toBeVisible();
  }
  expect(await pageWidth(page)).toBeGreaterThanOrEqual(700);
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
  await go(page, '能力档');
  await page.keyboard.press('Escape');
  await open(page);
  await expect(nav(page).getByRole('button', { name: '能力档', exact: true })).toHaveAttribute('aria-current', 'page');
  await go(page, '项目');
  await page.keyboard.press('Escape');
  // Kept in the host's client state: a new page load opens on it as well.
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.settingsPage).toBe('projects');
  await page.reload();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await open(page);
  await expect(nav(page).getByRole('button', { name: '项目', exact: true })).toHaveAttribute('aria-current', 'page');
});

test('a section\'s title and a row\'s label differ in size and weight; a row\'s help sits under the row', async ({ page }) => {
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
  expect(await style(sectionTitle)).toEqual({ size: fontSize(screen, 15), weight: '600' });
  expect(await style(rowLabel)).toEqual({ size: fontSize(screen, 13), weight: fontWeight(screen, 400, 13) });
  // The section says where it writes, once.
  await expect(sectionTitle.locator('xpath=..')).toContainText('此主机');
  // The help line runs under the label and the switch, across the row; the rows have no line between them.
  const row = settings(page).locator('.pf-settings-row', { hasText: '显示已过滤的会话' });
  const [label, help, control] = await Promise.all(['.pf-inline-label', '.pf-settings-help', '.pf-inline-control']
    .map(part => row.locator(part).boundingBox()));
  expect(help!.y).toBeGreaterThanOrEqual(label!.y + label!.height - 1);
  expect(help!.x).toBeLessThanOrEqual(label!.x + 1);
  expect(control!.x).toBeGreaterThan(label!.x + 150);
  expect(await row.evaluate(node => getComputedStyle(node).borderTopWidth)).toBe('0px');
  // A help line is grey text, not a box (能力档's footer fold has a class of its own).
  expect(await row.locator('.pf-settings-help').evaluate(node => {
    const style = getComputedStyle(node);
    return { background: style.backgroundColor, padding: style.padding, size: style.fontSize };
  })).toEqual({ background: 'rgba(0, 0, 0, 0)', padding: '0px', size: fontSize(screen, 12) });
  // Every control of the page starts on one line.
  const starts = await settings(page).locator('.pf-settings-page:not([hidden]) .pf-settings-row > :nth-child(2)').evaluateAll(cells =>
    [...new Set(cells.map(cell => Math.round(cell.getBoundingClientRect().left)))]);
  expect(starts).toHaveLength(1);
});
