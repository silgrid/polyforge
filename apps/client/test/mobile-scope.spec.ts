// carries: apps/client/src/renderer/App.tsx, apps/client/src/renderer/app-shell.css, apps/client/src/renderer/WorkstationMenu.tsx, apps/client/src/renderer/SessionPanes.tsx, apps/client/src/renderer/SessionMessage.tsx, apps/client/src/renderer/session-view.css, apps/client/src/renderer/WorkStepPreview.tsx, apps/client/src/renderer/JobsPane.tsx, apps/client/src/renderer/dashboard/*, apps/client/src/renderer/SettingsView.tsx, apps/client/src/renderer/settings/nav.tsx, apps/client/src/renderer/settings/SettingsInterface.tsx, apps/client/src/renderer/settings/SettingsPolyforge.tsx, apps/client/src/renderer/settings/SettingsGitHub.tsx, apps/client/src/renderer/mobile-shell.ts, apps/client/src/renderer/ScopePicker.tsx, apps/client/src/renderer/WorkflowsView.tsx, apps/client/src/renderer/settings/SettingsHealth.tsx, apps/client/test/phone-fixture.ts
// The phone keeps the main things (polyforge#318, the UI audit's scope table, owner 12-06): a desktop-only entry is not
// on a phone at all — the drawer's workspace management, the top bar's theme menu, 「下次派发设置」, AIHub's ops view and
// its management, and 设置's desktop pages and rows. Sessions open as tabs in one pane (no split), the top bar names
// none, and a message's time shows only ten minutes or more after the last time shown (session-time.ts quietTimes).
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { drawer, fromDrawer, openPhoneApp, phoneReset, tool } from './phone-fixture.ts';

test.describe.configure({ timeout: 90_000 });

test.beforeEach(async ({ page }, info) => {
  if (!/^(no workspace|wide)/.test(info.title)) await openPhoneApp(page);
});

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const settingsNav = (page: Page) => settings(page).getByRole('navigation', { name: '设置分类', exact: true });

test('the top bar: the host, four tools, no session name, no theme menu; tabs open, switch and close; the drawer manages no workspace', async ({ page }) => {
  const tools = page.getByRole('group', { name: '工作区工具' }).getByRole('button');
  expect(await tools.evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label')))).toEqual(['工单', '团队消息', '文件', '终端']);
  await expect(page.getByRole('button', { name: /^主题/ })).toHaveCount(0);
  // The host button is its icon and its state's dot (owner Q26 ①): the page connected, green.
  await expect(page.locator('.shell-station-menu summary .shell-station-dot')).toBeVisible();
  await expect(page.locator('.shell-station-menu summary .shell-station-dot')).toHaveAttribute('data-state', 'on');

  await fromDrawer(page, 'Pi 历史', true);
  await fromDrawer(page, 'Claude 历史', true);
  // No session name squeezes the host: it keeps its full button between the menu button and the tools.
  await expect(page.getByRole('banner').getByRole('button', { name: /^切换会话：/ })).toHaveCount(0);
  const host = (await page.locator('.shell-station-menu summary').boundingBox())!;
  const nav = (await page.getByRole('button', { name: '会话导航', exact: true }).boundingBox())!;
  const first = (await tools.first().boundingBox())!;
  expect(host.width).toBeGreaterThanOrEqual(40);
  expect(host.x).toBeGreaterThanOrEqual(nav.x + nav.width);
  expect(host.x + host.width).toBeLessThanOrEqual(first.x);
  // Each session opened is a tab; a tap switches, 「×」 closes. One pane: no switcher, split or 关闭窗格.
  const tabs = page.getByRole('tablist', { name: '会话标签' });
  await expect(tabs.getByRole('tab')).toHaveText(['Pi 历史', 'Claude 历史']);
  await expect(tabs.getByRole('tab', { name: 'Claude 历史', exact: true })).toHaveAttribute('aria-selected', 'true');
  await tabs.getByRole('tab', { name: 'Pi 历史', exact: true }).click();
  await expect(tabs.getByRole('tab', { name: 'Pi 历史', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('region', { name: '会话历史' }).getByText('第 12 答')).toBeVisible();
  await page.getByRole('button', { name: '关闭 Claude 历史', exact: true }).click();
  await expect(tabs.getByRole('tab')).toHaveText(['Pi 历史']);
  await expect(page.locator('.pane-tabbar :is(summary[aria-label="窗格布局"], summary[aria-label="切换会话窗格"], .pane-close)')).toHaveCount(0);
  // The pane is the session under its tab: its message box at the screen's foot.
  const box = (await page.getByRole('textbox', { name: '消息', exact: true }).first().boundingBox())!;
  expect(box.y + box.height).toBeGreaterThan(page.viewportSize()!.height * 0.8);
  // Of the thread's turns a minute or so apart (minutes 1 to 17), the first says its time, then 第 6 问 ten minutes on.
  const times = page.locator('.conversation-pane[data-selected="true"] .session-message').filter({ has: page.locator('time:visible') });
  await expect(times).toHaveCount(2);
  await expect(times.first()).toContainText('第一问');
  await expect(times.last()).toContainText('第 6 问');
  // The drawer, where sessions are opened.
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await expect(page.locator('#session-navigation')).toHaveClass(/is-open/);
  await expect(drawer(page).locator('summary[aria-label$="工作空间菜单"]')).toHaveCount(0);
  await expect(drawer(page).getByRole('button', { name: '添加工作空间', exact: true })).toHaveCount(0);
  await expect(drawer(page).getByRole('button', { name: /添加为工作空间$/ })).toHaveCount(0);
  await expect(drawer(page).getByRole('button', { name: '在 work 新建会话', exact: true })).toBeVisible();
});

test('a running work item\'s detail on a phone has no 「下次派发设置」', async ({ page }) => {
  await tool(page, '工单').click();
  await page.locator('#workstation-panels').getByText('#999', { exact: false }).first().click();
  await expect(page.locator('#workstation-panels .jobs-detail-meta')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('group', { name: '下次派发设置' })).toHaveCount(0);
  // The status and the steps one row (UI audit J-B1): no 「进度」 row of its own under it.
  await expect(page.locator('#workstation-panels .jobs-detail-meta')).toContainText(/已完成 \d+\/\d+ 步/);
  await expect(page.locator('#workstation-panels .step-progress-heading')).toHaveCount(0);
});

test('AIHub on a phone: 运行态势 and 我的工单 only, its actions under 「⋯」; no ops view, no filters, no 「去设置 ›」', async ({ page }) => {
  await fromDrawer(page, 'AIHub');
  const dash = page.getByRole('main', { name: 'AIHub', exact: true });
  await expect(dash.getByRole('navigation', { name: 'AIHub 子页' }).getByRole('button')).toHaveText(['运行态势', '我的工单']);
  // 运行态势's cards (UI audit H-B5): running, ready, lost and throttled.
  await expect(dash.locator('.dash-overview > .dash-metrics > .dash-metric')).toHaveCount(4);
  expect(await dash.locator('.dash-overview > .dash-metrics > .dash-metric').evaluateAll(cards => cards.map(card => card.getAttribute('aria-label'))))
    .toEqual(['我的运行中', '我的就绪', '失联', '限流中']);
  await expect(dash.getByRole('group', { name: '视角' })).toHaveCount(0);
  await expect(dash.getByRole('combobox', { name: '项目' })).toHaveCount(0);
  await expect(dash.getByRole('button', { name: /去设置/ })).toHaveCount(0);
  await dash.locator('summary[aria-label="更多"]').click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem')).toHaveText(['刷新', '管理 AIHub 连接']);
  // Finger-wide, as the files page's 「⋯」.
  for (const item of await menu.getByRole('menuitem').all()) expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(44);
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
  for (const name of ['使用偏好', '开发环境', '项目', '用户', '工作空间']) {
    await expect(settingsNav(page).getByRole('button', { name, exact: true }), name).toHaveCount(0);
  }
  await settingsNav(page).getByRole('button', { name: '外观', exact: true }).click();
  await expect(settings(page).getByText('字号', { exact: true }).first()).toBeVisible();
  for (const label of ['会话宽度', '窗格最小宽度']) await expect(settings(page).getByText(label, { exact: true })).toHaveCount(0);
  await settings(page).getByRole('button', { name: '返回设置列表', exact: true }).click();
  await settingsNav(page).getByRole('button', { name: '连接', exact: true }).click();
  await expect(settings(page).getByRole('button', { name: '添加 AIHub', exact: true })).toHaveCount(0);
  // An AIHub's 工作空间映射 lists the workspace, with no way to 工作空间, a page a phone does not list.
  await settings(page).getByRole('navigation', { name: 'AIHub 列表', exact: true }).getByRole('button', { name: /^default/ }).click();
  await expect(settings(page).getByRole('region', { name: '工作空间映射' })).toContainText('polyforge');
  await expect(settings(page).getByRole('button', { name: /^(编辑|去工作空间映射) ›$/ })).toHaveCount(0);
  await settings(page).getByRole('button', { name: /^返回/ }).first().click();
  if (await settingsNav(page).isHidden()) await settings(page).getByRole('button', { name: /^返回/ }).first().click();
  await settingsNav(page).getByRole('button', { name: 'Git 与 GitHub', exact: true }).click();
  await expect(settings(page).getByRole('region', { name: /GitHub 账号|提交身份/ }).first()).toBeVisible();
  await expect(settings(page).getByRole('region', { name: /^gh/ })).toHaveCount(0);
});

test('no workspace: 记忆 and 工作流 say to add one on a computer or a tablet, with nothing to add it here', async ({ page }) => {
  await openPhoneApp(page, { ...phoneReset, workspaces: { list: [], cells: phoneReset.workspaces.cells } });
  for (const name of ['记忆', '工作流']) {
    await fromDrawer(page, name);
    await expect(page.getByText('请在电脑或平板上添加工作空间。', { exact: true }), name).toBeVisible();
    await expect(page.getByRole('button', { name: '添加工作空间', exact: true }), name).toHaveCount(0);
  }
});

// The phone app wider than a phone (turned sideways, a tablet): still a phone — one pane under its tab bar — while the
// rail stays beside the page above 760 px and a saved split shows only its selected pane.
test('wide, sideways: the rail beside the session, the session under its tab and usable', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone-390', 'one size');
  await page.setViewportSize({ width: 844, height: 390 });
  await openPhoneApp(page);
  await drawer(page).getByTitle('Pi 历史', { exact: true }).click();
  await expect(page.getByRole('tablist', { name: '会话标签' }).getByRole('tab', { name: 'Pi 历史', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(drawer(page)).toBeVisible();
  await expect(page.locator('.shell-center')).not.toHaveAttribute('inert');
  const box = page.getByRole('textbox', { name: '消息', exact: true }).first();
  await box.click({ timeout: 5_000 });
  await expect(box).toBeFocused();
});

test('wide, a tablet: a split the host saved shows its selected pane alone', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone-390', 'one size');
  await page.setViewportSize({ width: 1024, height: 700 });
  const split = { tree: { kind: 'split', id: 2, axis: 'columns', ratio: 50, even: true,
    first: { kind: 'pane', id: 0, tabs: ['seed-pi'], active: 'seed-pi' }, second: { kind: 'pane', id: 1, tabs: ['seed-claude'], active: 'seed-claude' } },
  selected: 1, nextId: 3 };
  await openPhoneApp(page, { ...phoneReset, clientState: { paneLayout: split } }, page => page.locator('.conversation-pane').first());
  await expect(page.locator('.conversation-pane:visible')).toHaveCount(1);
  const tabs = page.locator('.conversation-pane:visible').getByRole('tablist', { name: '会话标签' });
  await expect(tabs.getByRole('tab')).toHaveText(['Claude 历史']);
  await expect(page.locator('.pane-tabbar:visible :is(summary[aria-label="窗格布局"], summary[aria-label="切换会话窗格"], .pane-close)')).toHaveCount(0);
});

test('a 数据迁移 tab the host saved is a tab of the phone\'s tab bar too: switched to, its page shown, switched back', async ({ page }) => {
  const layout = { tree: { kind: 'pane', id: 0, tabs: ['seed-pi', 'migration:/fixture/work'], active: 'seed-pi' }, selected: 0, nextId: 1 };
  await openPhoneApp(page, { ...phoneReset, clientState: { paneLayout: layout } }, page => page.locator('.conversation-pane').first());
  const tabs = page.getByRole('tablist', { name: '会话标签' });
  await expect(tabs.getByRole('tab')).toHaveText(['Pi 历史', '数据迁移 · work']);
  await tabs.getByRole('tab', { name: '数据迁移 · work', exact: true }).click();
  await expect(page.getByRole('main', { name: '数据迁移', exact: true })).toBeVisible();
  await expect(page.getByRole('main', { name: '数据迁移', exact: true }).getByRole('heading', { level: 1 })).toBeInViewport();
  await tabs.getByRole('tab', { name: 'Pi 历史', exact: true }).click();
  await expect(page.getByRole('main', { name: '数据迁移', exact: true })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: '消息', exact: true }).first()).toBeVisible();
});
