// carries: apps/desktop/src/renderer/SettingsView.tsx, apps/desktop/src/renderer/settings/nav.tsx, apps/desktop/src/renderer/settings-view.css, packages/ui/src/kit/desktop-surfaces.css, packages/ui/src/kit/settings/ui.tsx, packages/ui/src/kit/settings/inline.css, packages/ui/src/settings/settings/SettingsModels.tsx, packages/ui/src/settings/settings/connections.css, packages/ui/src/hub/SettingsPolyforge.tsx, packages/ui/src/hub/SettingsProjects.tsx, packages/ui/src/hub/ProjectSettings.tsx, packages/ui/src/hub/SettingsUsers.tsx, packages/ui/src/hub/settings-aihub.css, packages/ui/src/workspace/SettingsWorkspaces.tsx
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { aihubTab, aihubTabs, goToSettings, settingsDialog as settings, settingsList, settingsNav as nav } from './settings-nav.ts';

// 设置 in the desktop's layout (SETLAYOUT): a narrow first column of one-line rows
// (界面, 主机, Harness, AIHub, 工作空间), 界面's and 主机's pages listed beside the page, each column
// scrolling on its own; the dialog 10% larger with its type kept and every dialog's title bar 10% lower (not on a
// phone); dev.29's rows; AIHub's projects folding under each AIHub, 项目 and 用户 the tabs of the AIHub picked, a user a
// line; Harness and a workspace in tabs.

const cell = (id: string, server: string) => ({ id, name: id, state: 'serving', server, limit: 0, effectiveLimit: 8,
  workspaces: [] });
const settingsRead = { cells: [cell('default', 'https://hub.example.test/'), cell('team', 'https://team.example.test/')],
  canAddCells: true, canWriteCells: true };
const project = (name: string) => ({ name, members: [['usr_me', 'maintainer']], repos: [] });
const hubs = (me: string) => ({ cells: [
  { profile: 'default', state: 'serving', server: 'https://hub.example.test', me, projects: [project('alpha'), project('beta')] },
  { profile: 'team', state: 'serving', server: 'https://team.example.test', me, projects: [project('gamma'), project('delta')] },
] });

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

const box = async (locator: Locator) => {
  const found = await locator.boundingBox();
  expect(found, String(locator)).not.toBeNull();
  return found!;
};
/** Whether an element scrolls: more content than it shows, and it lets the content move. */
const scrolls = (locator: Locator) => locator.evaluate(element => {
  const { overflowY } = getComputedStyle(element);
  return element.scrollHeight > element.clientHeight + 1 && (overflowY === 'auto' || overflowY === 'scroll');
});

// A 高清屏 at the default 界面字号 (12): the design's px as they are (screens.ts).
test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });

test('the first column lists seven rows on one line each; 界面 and 主机 list their pages in a 240px column beside the page', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await open(page);
  await expect(nav(page).getByRole('button')).toHaveText(['界面', '主机', 'Harness', 'AIHub', '工作空间', '帮助与反馈']);
  // No group titles, no row on two lines, and nothing to scroll in it at 1280×800.
  await expect(nav(page).locator('.pf-settings-nav-title')).toHaveCount(0);
  for (const row of await nav(page).getByRole('button').all()) expect((await box(row)).height).toBeLessThanOrEqual(32);
  expect(await scrolls(nav(page))).toBe(false);

  await goToSettings(page, '此主机');
  await expect(nav(page).getByRole('button', { name: '主机', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(settings(page).getByRole('heading', { name: '主机', level: 2, exact: true })).toBeVisible();
  const list = settingsList(page, '主机');
  await expect(list.getByRole('button')).toHaveText(['此主机', '健康检查', 'Git 与 GitHub', '对外访问']);
  await expect(list.getByRole('button', { name: '此主机', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(Math.round((await box(list)).width)).toBeLessThanOrEqual(240);
  // The page beside the list, its title an object's (16px) under the row's (19px).
  await expect(settings(page).getByRole('heading', { name: /^此主机/, level: 2 })).toHaveCSS('font-size', '16px');
  await expect(settings(page).getByRole('heading', { name: '主机', level: 2, exact: true })).toHaveCSS('font-size', '19px');
  // A row picked again opens its page shown last.
  await settingsList(page, '主机').getByRole('button', { name: '对外访问', exact: true }).click();
  await nav(page).getByRole('button', { name: '界面', exact: true }).click();
  await expect(settingsList(page, '界面').getByRole('button')).toHaveText(['外观', '使用偏好', '终端']);
  await nav(page).getByRole('button', { name: '主机', exact: true }).click();
  await expect(settingsList(page, '主机').getByRole('button', { name: '对外访问', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

test('the dialog is 10% larger with its type kept; its title bar and every dialog\'s are 10% lower', async ({ page }) => {
  test.setTimeout(60_000);
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await page.goto('/');
  // 主机设置, a dialog of the shared kind (ui/Dialog.tsx): its head 41 → 37px.
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  const signInDialog = page.getByRole('dialog', { name: '主机设置' });
  expect(Math.round((await box(signInDialog.locator('.desktop-dialog-head'))).height)).toBe(37);
  await signInDialog.getByLabel('主机密钥').fill('fixture-secret');
  await signInDialog.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await open(page);
  // 1280×800: min(1161.6, (1280 − 80) × .88) × clamp(…, (800 − 80) × .968, 851.84) = 1056 × 696.96 (was 960 × 633.6).
  const dialog = await box(settings(page));
  expect(Math.round(dialog.width)).toBe(1056);
  expect(Math.round(dialog.height)).toBe(697);
  expect(Math.round((await box(settings(page).locator('.pf-settings-head'))).height)).toBe(38);
  await expect(settings(page)).toHaveCSS('font-size', '13px');
  await expect(settings(page).getByRole('heading', { name: '设置', level: 2, exact: true })).toHaveCSS('font-size', '14px');
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test('a dialog keeps its title bar: 41px', async ({ page }) => {
    test.setTimeout(60_000);
    expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
    await page.goto('/');
    await page.getByRole('button', { name: '设置主机', exact: true }).click();
    expect(Math.round((await box(page.getByRole('dialog', { name: '主机设置' }).locator('.desktop-dialog-head'))).height)).toBe(41);
  });
});

test('each column scrolls on its own: the page beside 界面\'s list scrolls, the list and the first column stay', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await open(page);
  await goToSettings(page, '使用偏好');
  const content = settings(page).locator('.pf-settings-content');
  const detail = settings(page).locator('.pf-settings-general .pf-settings-detail');
  expect(await scrolls(content)).toBe(false);
  expect(await scrolls(detail)).toBe(true);
  const first = settingsList(page, '界面').getByRole('button', { name: '外观', exact: true });
  const [listTop, navTop] = [(await box(first)).y, (await box(nav(page).getByRole('button', { name: '界面', exact: true }))).y];
  await detail.evaluate(element => element.scrollTo(0, element.scrollHeight));
  await expect.poll(() => detail.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  expect((await box(first)).y).toBe(listTop);
  expect((await box(nav(page).getByRole('button', { name: '界面', exact: true }))).y).toBe(navTop);
});

test('dev.29\'s rows: the label and its help on the left, the control at the right end, a line between rows; a fact is a grey line', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await open(page);
  await goToSettings(page, '使用偏好');
  const row = settings(page).locator('.pf-settings-row', { hasText: '显示已过滤的会话' });
  const [label, help, control, whole] = await Promise.all([row.locator('.pf-inline-label'), row.locator('.pf-settings-help'),
    row.locator('.pf-inline-control'), row].map(box));
  expect(help.y).toBeGreaterThanOrEqual(label.y + label.height - 1);
  expect(help.x).toBeLessThanOrEqual(label.x + 1);
  // The switch ends at the row's right edge, beside the label and its help.
  expect(Math.abs(control.x + control.width - (whole.x + whole.width))).toBeLessThanOrEqual(1);
  expect(control.y).toBeLessThan(help.y + help.height);
  await expect(row).toHaveCSS('border-top-width', '1px');
  // A section's title is the body's size at the UI's medium weight (dev.29); the place it writes is the page's, said
  // beside the page's title (UI-COPY A22).
  const sectionTitle = settings(page).getByRole('heading', { name: '侧栏', exact: true, level: 3 });
  await expect(sectionTitle).toHaveCSS('font-size', '13px');
  await expect(sectionTitle).toHaveCSS('font-weight', '500');
  await expect(sectionTitle.locator('xpath=..')).not.toContainText('此主机');
  await expect(settings(page).locator('.pf-settings-page:not([hidden]) .pf-settings-page-scope')).toHaveText('此主机');
  // A fact (a row with no control): a 12px grey label, its value beside it, 28px a line.
  await goToSettings(page, '此主机');
  const fact = settings(page).locator('.pf-settings-row', { has: page.locator('.pf-settings-row-label', { hasText: /^名称$/ }) });
  await expect(fact.locator('.pf-settings-row-label')).toHaveCSS('font-size', '12px');
  expect(Math.round((await box(fact)).height)).toBeLessThanOrEqual(28);
  await expect(fact).toHaveCSS('border-top-width', '0px');
});

test('Harness lists Pi and Claude Code on the left and shows the one picked in four tabs, 子代理 the last', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await open(page);
  await goToSettings(page, 'Harness');
  const harnesses = settings(page).getByRole('navigation', { name: 'Harness 列表', exact: true });
  const [pi, claude] = [harnesses.getByRole('button', { name: 'Pi', exact: true }), harnesses.getByRole('button', { name: 'Claude Code', exact: true })];
  // A list on the left: one above the other, the details to their right.
  expect((await box(claude)).y).toBeGreaterThan((await box(pi)).y);
  const detail = settings(page).getByRole('region', { name: 'Harness 详情', exact: true });
  expect((await box(detail)).x).toBeGreaterThan((await box(pi)).x + 200);
  const tabs = detail.getByRole('tablist', { name: 'Pi 设置', exact: true });
  // 子代理 is each Harness's fourth tab.
  await expect(tabs.getByRole('tab')).toHaveText(['安装与登录', '模型', '默认值', '子代理', '环境变量', 'AGENTS.md']);
  await expect(tabs.getByRole('tab', { name: '安装与登录' })).toHaveAttribute('aria-selected', 'true');
  await expect(detail.getByRole('heading', { name: '安装状态', level: 3 })).toBeVisible();
  await expect(detail.getByRole('heading', { name: '默认值', level: 3 })).toBeHidden();
  await tabs.getByRole('tab', { name: '默认值' }).click();
  await expect(detail.getByRole('heading', { name: '默认值', level: 3 })).toBeVisible();
  await expect(detail.getByRole('heading', { name: '安装状态', level: 3 })).toBeHidden();
  // The other Harness keeps the tab shown.
  await claude.click();
  await expect(detail.getByRole('tablist', { name: 'Claude Code 设置', exact: true }).getByRole('tab', { name: '默认值' }))
    .toHaveAttribute('aria-selected', 'true');
});

test('AIHub: each AIHub\'s projects fold under its row; 详情 and 项目 are the tabs of the AIHub picked', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page, { settings: settingsRead, projects: hubs('usr_me') });
  await open(page);
  await expect(nav(page).getByRole('button', { name: '连接', exact: true })).toHaveCount(0);
  await goToSettings(page, '连接');
  await expect(settings(page).getByRole('heading', { name: 'AIHub', level: 2, exact: true })).toBeVisible();
  // Not an admin of either: no 用户.
  await expect(aihubTabs(page).getByRole('tab')).toHaveText(['详情', '项目']);
  const list = settings(page).getByRole('navigation', { name: 'AIHub 列表', exact: true });
  const projectsOf = (name: string) => list.getByRole('group', { name: `${name} 的项目`, exact: true });
  const fold = (name: string) => list.getByRole('button', { name: `${name} 的项目`, exact: true });
  // The AIHub picked shows its projects; another folds until asked.
  await expect(fold('AIHub default')).toHaveAttribute('aria-expanded', 'true');
  await expect(projectsOf('AIHub default').getByRole('button')).toHaveText([/^alpha/, /^beta/]);
  await expect(fold('AIHub team')).toHaveAttribute('aria-expanded', 'false');
  await expect(projectsOf('AIHub team')).toHaveCount(0);
  await fold('AIHub team').click();
  await expect(projectsOf('AIHub team').getByRole('button')).toHaveText([/^delta/, /^gamma/]);
  await fold('AIHub default').click();
  await expect(projectsOf('AIHub default')).toHaveCount(0);
  // A project picked: its own page and tabs in place of the AIHub's tabs.
  await projectsOf('AIHub team').getByRole('button', { name: /^delta/ }).click();
  await expect(aihubTabs(page)).toHaveCount(0);
  const projectTabs = settings(page).getByRole('tablist', { name: 'delta 设置', exact: true });
  await expect(projectTabs.getByRole('tab')).toHaveText(['概况', '工作流', '管家', '记忆']);
  await expect(projectTabs.getByRole('tab', { name: '概况', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(projectsOf('AIHub team').getByRole('button', { name: /^delta/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(list.getByRole('button', { name: /^team/ })).toHaveAttribute('aria-pressed', 'false');
  await expect(settings(page).getByRole('region', { name: 'AIHub 详情', exact: true }).getByRole('heading', { name: 'delta', exact: true }))
    .toBeVisible();
  // The AIHub's row: its projects to pick from on 项目, its details on 详情.
  await list.getByRole('button', { name: /^team/ }).click();
  await expect(list.getByRole('button', { name: /^team/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(settings(page).getByRole('region', { name: 'AIHub team', exact: true }).getByRole('button', { name: /^gamma/ })).toBeVisible();
  await aihubTab(page, '详情').click();
  await expect(settings(page).getByRole('heading', { name: /^AIHub team/, level: 2 })).toBeVisible();
});

test('an AIHub whose key is an admin\'s has 用户 as its third tab, one line a user', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page, { settings: settingsRead, projects: hubs('usr_root') });
  await open(page);
  await goToSettings(page, '连接');
  await expect(aihubTabs(page).getByRole('tab')).toHaveText(['详情', '项目', '用户']);
  await aihubTab(page, '用户').click();
  const users = settings(page).getByRole('list', { name: '用户列表', exact: true });
  const row = users.getByRole('listitem', { name: '管理员', exact: true });
  await expect(row).toContainText('usr_root · 人 · 管理员');
  // The name and its line on one line: the row as tall as its 发密钥 button and a little.
  const [name, line] = await Promise.all([row.locator('.pf-settings-grow'), row.locator('.pf-settings-grow small')].map(box));
  expect(Math.abs(line.y + line.height / 2 - (name.y + name.height / 2))).toBeLessThanOrEqual(3);
  expect((await box(row)).height).toBeLessThan(40);
  // No choice of AIHub here: the tab is the AIHub's.
  await expect(settings(page).getByRole('group', { name: '选择 AIHub', exact: true })).toHaveCount(0);
});

test('a workspace shows in three tabs: 基本信息, 项目绑定 and 维护', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await open(page);
  await goToSettings(page, '工作空间');
  const detail = settings(page).getByRole('region', { name: '工作空间详情', exact: true });
  const tabs = detail.getByRole('tablist', { name: 'work 设置', exact: true });
  await expect(tabs.getByRole('tab')).toHaveText(['基本信息', '项目绑定', '维护']);
  // A tab holding one section names it: the section's title is left to a screen reader (UI-COPY A24).
  const basics = detail.getByRole('region', { name: '基本信息', exact: true });
  await expect(basics.getByRole('textbox', { name: '名称', exact: true })).toBeVisible();
  expect((await detail.getByRole('heading', { name: '基本信息', level: 3 }).boundingBox())!.width).toBeLessThanOrEqual(1);
  expect((await basics.locator('.pf-settings-section-head').boundingBox())!.height).toBeLessThanOrEqual(1);
  await expect(detail.getByRole('heading', { name: '项目绑定', level: 3 })).toBeHidden();
  // The list beside it has no title of its own: its name is the screen reader's (UI-COPY A23).
  await expect(settings(page).getByRole('navigation', { name: '工作空间列表', exact: true })).toBeVisible();
  await expect(settings(page).getByRole('heading', { name: '工作空间列表' })).toHaveCount(0);
  await tabs.getByRole('tab', { name: '维护' }).click();
  await expect(detail.getByRole('button', { name: '重新初始化', exact: true })).toBeVisible();
  await expect(detail.getByRole('button', { name: '注销工作空间', exact: true })).toBeVisible();
  await expect(detail.getByRole('heading', { name: '基本信息', level: 3 })).toBeHidden();
});

test('「⋯ → 重新初始化」 on a workspace opens its 维护 tab', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  // The row's 「⋯」 shows on hover; the keyboard reaches it as well.
  await page.locator('summary[aria-label="work 工作空间菜单"]').focus();
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: '重新初始化', exact: true }).click();
  await expect(nav(page).getByRole('button', { name: '工作空间', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(settings(page).getByRole('tablist', { name: 'work 设置', exact: true }).getByRole('tab', { name: '维护' }))
    .toHaveAttribute('aria-selected', 'true');
  await expect(settings(page).getByRole('button', { name: '重新初始化', exact: true })).toBeInViewport();
});
