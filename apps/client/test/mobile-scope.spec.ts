// carries: apps/client/src/renderer/App.tsx, apps/client/src/renderer/app-shell.css, apps/client/src/renderer/WorkstationMenu.tsx, apps/client/src/renderer/SessionPanes.tsx, apps/client/src/renderer/SessionMessage.tsx, apps/client/src/renderer/session-view.css, apps/client/src/renderer/WorkStepPreview.tsx, apps/client/src/renderer/JobsPane.tsx, apps/client/src/renderer/dashboard/*, apps/client/src/renderer/SettingsView.tsx, apps/client/src/renderer/settings/nav.tsx, apps/client/src/renderer/settings/SettingsInterface.tsx, apps/client/src/renderer/settings/SettingsPolyforge.tsx, apps/client/src/renderer/settings/SettingsGitHub.tsx, apps/client/src/renderer/mobile-shell.ts, apps/client/test/phone-fixture.ts
// The phone keeps the main things (polyforge#318, the UI audit's scope table, owner 12-06): a desktop-only entry is not
// on a phone at all — the drawer's workspace management, the top bar's theme menu and the session tab bar, 「下次派发设置」,
// AIHub's ops view and its management, and 设置's desktop pages and rows. The session's name sits in the top bar, and
// a message's time shows only ten minutes or more after the last time shown.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { drawer, fromDrawer, openPhoneApp, tool } from './phone-fixture.ts';

test.describe.configure({ timeout: 90_000 });

test.beforeEach(async ({ page }) => openPhoneApp(page));

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const settingsNav = (page: Page) => settings(page).getByRole('navigation', { name: '设置分类', exact: true });

test('the top bar: four tools and the session\'s name, no theme menu; no tab bar; the drawer manages no workspace', async ({ page }) => {
  const tools = page.getByRole('group', { name: '工作区工具' }).getByRole('button');
  expect(await tools.evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label')))).toEqual(['工单', '团队消息', '文件', '终端']);
  await expect(page.getByRole('button', { name: /^主题/ })).toHaveCount(0);

  await fromDrawer(page, 'Pi 历史', true);
  await expect(page.getByRole('tablist', { name: '会话标签' })).toHaveCount(0);
  const title = page.getByRole('banner').getByRole('button', { name: '切换会话：Pi 历史', exact: true });
  await expect(title).toBeVisible();
  // Of the thread's turns a minute apart, only the first says its time.
  await expect(page.locator('.conversation-pane[data-selected="true"] .session-message time:visible')).toHaveCount(1);
  // The session's name opens the drawer, where sessions are switched.
  await title.click();
  await expect(page.locator('#session-navigation')).toHaveClass(/is-open/);
  await expect(drawer(page).locator('summary[aria-label$="工作空间菜单"]')).toHaveCount(0);
  await expect(drawer(page).getByRole('button', { name: '添加工作空间', exact: true })).toHaveCount(0);
  await expect(drawer(page).getByRole('button', { name: /添加为工作空间$/ })).toHaveCount(0);
  await expect(drawer(page).getByRole('button', { name: '在 work 新建会话', exact: true })).toBeVisible();
});

test('回答提问 has no 「下次派发设置」', async ({ page }) => {
  await tool(page, '工单').click();
  await page.locator('#workstation-panels').getByText('#999', { exact: false }).first().click();
  await expect(page.locator('#workstation-panels .jobs-question')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('group', { name: '下次派发设置' })).toHaveCount(0);
});

test('AIHub on a phone: 运行态势 and 我的工单 only, its actions under 「⋯」; no ops view, no filters, no 「去设置 ›」', async ({ page }) => {
  await fromDrawer(page, 'AIHub');
  const dash = page.getByRole('main', { name: 'AIHub', exact: true });
  await expect(dash.getByRole('navigation', { name: 'AIHub 子页' }).getByRole('button')).toHaveText(['运行态势', '我的工单']);
  await expect(dash.getByRole('group', { name: '视角' })).toHaveCount(0);
  await expect(dash.getByRole('combobox', { name: '项目' })).toHaveCount(0);
  await expect(dash.getByRole('button', { name: /去设置/ })).toHaveCount(0);
  await dash.getByRole('button', { name: '更多', exact: true }).click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem')).toHaveText(['刷新', '管理 AIHub 连接']);
  await expect(menu).toContainText('以 林 身份');
  await page.keyboard.press('Escape');
  await dash.getByRole('navigation', { name: 'AIHub 子页' }).getByRole('button', { name: '我的工单', exact: true }).click();
  await expect(dash.getByRole('group', { name: '状态' }).getByRole('button')).toHaveCount(4);
  expect(await dash.getByRole('combobox').evaluateAll(boxes => boxes.map(box => box.getAttribute('aria-label')))).toEqual(['AIHub']);
  const card = dash.locator('.dash-phone-card').first();
  expect((await card.boundingBox())!.height).toBeLessThanOrEqual(80);
  await card.getByRole('button').click();
  await expect(dash.getByRole('button', { name: '返回列表', exact: true })).toBeVisible();
  await expect(dash.getByRole('navigation', { name: 'AIHub 子页' })).toBeHidden();
});

test('设置 lists no desktop page; 外观, 连接 and Git 与 GitHub show no desktop row', async ({ page }) => {
  await fromDrawer(page, '设置');
  for (const name of ['使用偏好', '开发环境', '能力档', '项目', '用户', '工作空间']) {
    await expect(settingsNav(page).getByRole('button', { name, exact: true }), name).toHaveCount(0);
  }
  await settingsNav(page).getByRole('button', { name: '外观', exact: true }).click();
  await expect(settings(page).getByText('字号', { exact: true }).first()).toBeVisible();
  for (const label of ['会话宽度', '窗格最小宽度']) await expect(settings(page).getByText(label, { exact: true })).toHaveCount(0);
  await settings(page).getByRole('button', { name: '返回设置列表', exact: true }).click();
  await settingsNav(page).getByRole('button', { name: '连接', exact: true }).click();
  await expect(settings(page).getByRole('button', { name: '添加 AIHub', exact: true })).toHaveCount(0);
  await settings(page).getByRole('button', { name: /^返回/ }).first().click();
  if (await settingsNav(page).isHidden()) await settings(page).getByRole('button', { name: /^返回/ }).first().click();
  await settingsNav(page).getByRole('button', { name: 'Git 与 GitHub', exact: true }).click();
  await expect(settings(page).getByRole('region', { name: /GitHub 账号|提交身份/ }).first()).toBeVisible();
  await expect(settings(page).getByRole('region', { name: /^gh/ })).toHaveCount(0);
});
