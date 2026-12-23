// carries: apps/desktop/src/renderer/SettingsView.tsx, apps/desktop/src/renderer/settings/nav.tsx, apps/desktop/src/renderer/settings-view.css, packages/ui/src/kit/desktop-surfaces.css, packages/ui/src/kit/settings/ui.tsx, packages/ui/src/kit/settings/inline.css, packages/ui/src/settings/settings/SettingsModels.tsx, packages/ui/src/settings/settings/connections.css, packages/ui/src/hub/SettingsPolyforge.tsx, packages/ui/src/hub/SettingsProjects.tsx, packages/ui/src/hub/ProjectSettings.tsx, packages/ui/src/hub/SettingsUsers.tsx, packages/ui/src/hub/settings-aihub.css, packages/ui/src/workspace/SettingsWorkspaces.tsx
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { aihubRows, aihubTab, aihubTabs, expectSettingsPage, goToSettings, settingsDialog as settings, settingsList, settingsNav as nav } from './settings-nav.ts';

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

test('the desktop menu is two columns: titled groups with their pages, Harness, AIHubs with projects, workspaces; pages have no second column', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page, { projects: hubs('usr_me') });
  await open(page);
  await expect(nav(page).locator('.pf-settings-nav-title')).toHaveText(['界面', '主机', 'Harness', 'AIHub', '工作空间', '其他']);
  await expect(nav(page).getByRole('group', { name: '界面', exact: true }).getByRole('button')).toHaveText(['外观', '使用偏好', '终端']);
  await expect(nav(page).getByRole('group', { name: '主机', exact: true }).getByRole('button')).toHaveText(['此主机', '健康检查', 'Git 与 GitHub', '对外访问']);
  await expect(nav(page).getByRole('group', { name: 'Harness', exact: true }).getByRole('button')).toHaveCount(3);
  await expect(nav(page).getByRole('group', { name: 'AIHub', exact: true }).getByRole('button', { name: '添加 AIHub', exact: true })).toBeVisible();
  for (const row of await nav(page).getByRole('button').all()) expect((await box(row)).height).toBeLessThanOrEqual(36);
  await goToSettings(page, '此主机');
  await expectSettingsPage(page, '此主机');
  await expect(settings(page).getByRole('heading', { name: /^此主机/, level: 2 })).toBeVisible();
  // No second in-page column: the page fills the content column, the menu stays on its left.
  await expect(settings(page).getByRole('navigation', { name: '主机分类', exact: true })).toHaveCount(0);
  const [menuBox, pageBox] = [await box(nav(page)), await box(settings(page).locator('.pf-settings-page:not([hidden])'))];
  expect(pageBox.x).toBeGreaterThan(menuBox.x + menuBox.width);
  expect(await box(settings(page).locator('.pf-settings-content'))).toHaveProperty('width');
  await expect(settings(page).locator('.pf-settings-content')).toHaveCSS('background-color', 'rgb(247, 247, 248)');
  await goToSettings(page, '对外访问');
  expect((await box(nav(page).getByRole('button', { name: '对外访问', exact: true }))).y).toBeGreaterThan(menuBox.y);
  await goToSettings(page, '外观');
  await expect(nav(page).getByRole('button', { name: '外观', exact: true })).toHaveAttribute('aria-current', 'page');
});

test('remembered pages without an object open on the first one; a narrow window collapses the menu above the content', async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page, { clientState: { settingsPage: 'projects' }, settings: settingsRead, projects: hubs('usr_me') });
  await open(page);
  await expect(nav(page).getByRole('button', { name: 'alpha', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(settings(page).getByRole('heading', { name: 'alpha', exact: true, level: 2 })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.context().clearCookies();
  await signIn(page, { clientState: { settingsPage: 'models' } });
  await open(page);
  await expect(nav(page).getByRole('button', { name: 'Pi', exact: true })).toHaveAttribute('aria-current', 'page');
  await page.keyboard.press('Escape');
  await page.context().clearCookies();
  await signIn(page, { clientState: { settingsPage: 'users' }, settings: settingsRead, projects: { cells: [] } });
  await open(page);
  await expect(nav(page).locator('.pf-menu-aihub-row').first()).toHaveAttribute('aria-current', 'page');
  await page.keyboard.press('Escape');
  await page.context().clearCookies();
  await signIn(page, { clientState: { settingsPage: 'projects' }, settings: settingsRead, projects: { cells: [] } });
  await open(page);
  await expect(nav(page).locator('.pf-menu-aihub-row').first()).toHaveAttribute('aria-current', 'page');
  await page.keyboard.press('Escape');

  await page.context().clearCookies();
  await signIn(page);
  await open(page);
  await page.setViewportSize({ width: 600, height: 760 });
  const toggle = nav(page).locator('.pf-settings-menu-toggle');
  await expect(toggle).toBeVisible();
  await expect(nav(page).getByRole('group', { name: '界面', exact: true })).toBeHidden();
  await toggle.click();
  await expect(nav(page).getByRole('button', { name: '终端', exact: true })).toBeVisible();
  await nav(page).getByRole('button', { name: '终端', exact: true }).click();
  await expect(settings(page).getByRole('heading', { name: '终端', level: 2 })).toBeVisible();
  await expect(nav(page).getByRole('group', { name: '界面', exact: true })).toBeHidden();
  expect((await box(toggle)).y).toBeLessThan((await box(settings(page).locator('.pf-settings-content'))).y);
});

test('the menu shows Harness notes, an abnormal AIHub dot and the add rows last; the project list is read once for the menu and pages', async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page, { harnesses: { pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' } },
    settings: { cells: [cell('default', 'https://hub.example.test/'), { ...cell('team', 'https://team.example.test/'), state: 'degraded' }],
      canAddCells: true, canWriteCells: true }, projects: hubs('usr_me'),
    workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [] }, { path: '/fixture/old', name: 'old', bindings: [], disabled: true }],
      unregistered: [{ path: '/fixture/legacy', profile: 'default', projects: ['docs'] }], cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }] } });
  const before = ((await (await page.request.get('/__fixture/trace')).json()) as { pathname: string; method: string }[])
    .filter(call => call.pathname === '/api/settings/projects' && call.method === 'GET').length;
  await open(page);
  const ai = nav(page).getByRole('group', { name: 'AIHub', exact: true });
  await expect(ai.getByRole('button').last()).toHaveText('添加 AIHub');
  await expect(ai.locator('.pf-menu-dot')).toHaveCount(1);
  await expect(ai.locator('.pf-menu-aihub-row').filter({ hasText: 'team' })).toHaveAccessibleDescription('状态异常');
  const antigravity = nav(page).getByRole('group', { name: 'Harness', exact: true }).getByRole('button', { name: 'Antigravity', exact: true });
  await expect(antigravity).toContainText('未安装');
  await expect(antigravity).toHaveAccessibleDescription('未安装');
  await goToSettings(page, '连接');
  await expect(settings(page).getByRole('region', { name: 'AIHub 详情', exact: true }).getByRole('button', { name: 'alpha', exact: true })).toHaveCount(0);
  await nav(page).getByRole('button', { name: 'alpha', exact: true }).click();
  await expect(settings(page).getByRole('heading', { name: 'alpha', exact: true, level: 2 })).toBeVisible();
  await goToSettings(page, '工作空间');
  await nav(page).getByRole('button', { name: /^已停用与未登记/ }).click();
  await expect(nav(page).getByRole('button', { name: /^未登记的映射/ })).toBeVisible();
  const after = ((await (await page.request.get('/__fixture/trace')).json()) as { pathname: string; method: string }[])
    .filter(call => call.pathname === '/api/settings/projects' && call.method === 'GET').length;
  expect(after - before).toBe(1);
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

test('each column scrolls on its own: the content scrolls while the menu stays put', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await page.setViewportSize({ width: 1280, height: 500 });
  await open(page);
  await goToSettings(page, '此主机');
  const content = settings(page).locator('.pf-settings-content');
  const navBox = await box(nav(page));
  expect(await scrolls(content)).toBe(true);
  const [firstTop] = [(await box(nav(page).getByRole('button', { name: '外观', exact: true }))).y];
  await content.evaluate(element => element.scrollTo(0, element.scrollHeight));
  await expect.poll(() => content.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  expect((await box(nav(page).getByRole('button', { name: '外观', exact: true }))).y).toBe(firstTop);
  expect((await box(nav(page))).x).toBe(navBox.x);
});

test('card rows: the label on the left with its help behind 「?」, the control at the right edge, a line between rows', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await open(page);
  await goToSettings(page, '使用偏好');
  const row = settings(page).locator('.pf-set-row', { hasText: '显示已过滤的会话' });
  const [label, control, tip] = await Promise.all([row.locator('.pf-set-row-label'), row.locator('.pf-set-row-control'),
    row.getByRole('button', { name: '说明：仍列出被隐藏规则命中的会话。', exact: true })].map(box));
  expect(label.x).toBeLessThan(control.x);
  // The switch ends at the row's content right edge.
  const contentRight = await row.evaluate(node => { const box = node.getBoundingClientRect(); const style = getComputedStyle(node);
    return box.right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth); });
  expect(Math.abs(control.x + control.width - contentRight)).toBeLessThanOrEqual(1);
  await expect(row).toHaveCSS('border-top-width', '1px');
  expect(tip.x).toBeGreaterThanOrEqual(label.x);
  // A section's title sits above its card; the place it writes is the page's, said beside the page's title (UI-COPY A22).
  const sectionTitle = settings(page).getByRole('heading', { name: '侧栏', exact: true, level: 3 });
  await expect(sectionTitle).toHaveCSS('font-size', '13px');
  await expect(settings(page).locator('.pf-settings-page:not([hidden]) .pf-settings-page-scope')).toHaveText('此主机');
  // A fact row (no input): the value sits at the card's right edge like a control.
  await goToSettings(page, '此主机');
  const fact = settings(page).locator('.pf-set-row', { has: page.locator('.pf-set-row-label', { hasText: /^地址$/ }) });
  await expect(fact.locator('.pf-set-row-control')).toContainText(/127\.0\.0\.1:/);
  expect(Math.round((await box(fact)).height)).toBeGreaterThanOrEqual(44);
});

test('Harness menu rows select Pi or Claude Code in place; the page keeps its tabs and selection', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await open(page);
  await goToSettings(page, 'Harness');
  const menu = settings(page).getByRole('group', { name: 'Harness', exact: true });
  await menu.getByRole('button', { name: 'Pi', exact: true }).click();
  await expect(menu.getByRole('button', { name: 'Pi', exact: true })).toHaveAttribute('aria-current', 'page');
  const detail = settings(page).getByRole('region', { name: 'Harness 详情', exact: true });
  const tabs = detail.getByRole('tablist', { name: 'Pi 设置', exact: true });
  await expect(tabs.getByRole('tab')).toHaveText(['安装与登录', '模型', '默认值', '子代理', '环境变量', 'AGENTS.md']);
  await expect(tabs.getByRole('tab', { name: '安装与登录' })).toHaveAttribute('aria-selected', 'true');
  await expect(detail.getByRole('heading', { name: '安装状态', level: 3 })).toBeVisible();
  await expect(detail.getByRole('heading', { name: '默认值', level: 3 })).toBeHidden();
  await tabs.getByRole('tab', { name: '默认值' }).click();
  await expect(detail.getByRole('heading', { name: '默认值', level: 3 })).toBeVisible();
  await expect(detail.getByRole('heading', { name: '安装状态', level: 3 })).toBeHidden();
  // The other Harness keeps the tab shown; the menu row takes the selection without remounting the page.
  await menu.getByRole('button', { name: 'Claude Code', exact: true }).click();
  await expect(menu.getByRole('button', { name: 'Claude Code', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(detail.getByRole('tablist', { name: 'Claude Code 设置', exact: true }).getByRole('tab', { name: '默认值' }))
    .toHaveAttribute('aria-selected', 'true');
});

test('AIHub menu lists each AIHub with its projects; picking one shows its own page; 用户 is a tab only for admins', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page, { settings: settingsRead, projects: hubs('usr_me') });
  await open(page);
  await expect(nav(page).getByRole('button', { name: '连接', exact: true })).toHaveCount(0);
  await goToSettings(page, '连接');
  await expect(settings(page).getByRole('heading', { name: /^AIHub default/, level: 2 })).toBeVisible();
  await expect(aihubTabs(page)).toHaveCount(0);
  const ai = settings(page).getByRole('group', { name: 'AIHub', exact: true });
  const projectsOf = (name: string) => ai.getByRole('group', { name: `${name} 的项目`, exact: true });
  const fold = (name: string) => ai.getByRole('button', { name: `${name} 的项目`, exact: true });
  await expect(fold('AIHub default')).toHaveAttribute('aria-expanded', 'true');
  await expect(projectsOf('AIHub default').getByRole('button')).toHaveText([/^alpha/, /^beta/]);
  await expect(fold('AIHub team')).toHaveAttribute('aria-expanded', 'false');
  await expect(projectsOf('AIHub team')).toHaveCount(0);
  await fold('AIHub team').click();
  await expect(projectsOf('AIHub team').getByRole('button')).toHaveText([/^delta/, /^gamma/]);
  await fold('AIHub default').click();
  await expect(projectsOf('AIHub default')).toHaveCount(0);
  await projectsOf('AIHub team').getByRole('button', { name: /^delta/ }).click();
  const projectTabs = settings(page).getByRole('tablist', { name: 'delta 设置', exact: true });
  await expect(projectTabs.getByRole('tab')).toHaveText(['概况', '工作流', '管家', '记忆']);
  await expect(projectTabs.getByRole('tab', { name: '概况', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(projectsOf('AIHub team').getByRole('button', { name: /^delta/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(aihubRows(page).filter({ hasText: 'team' })).toHaveAttribute('aria-pressed', 'false');
  await expect(settings(page).getByRole('region', { name: 'AIHub 详情', exact: true }).getByRole('heading', { name: 'delta', exact: true })).toBeVisible();
  await aihubRows(page).filter({ hasText: 'team' }).click();
  await expect(settings(page).getByRole('heading', { name: /^AIHub team/, level: 2 })).toBeVisible();
});

test('an AIHub whose key is an admin\'s has 用户 as its third tab, one line a user', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page, { settings: settingsRead, projects: hubs('usr_root') });
  await open(page);
  await goToSettings(page, '连接');
  await expect(aihubTabs(page).getByRole('tab')).toHaveText(['详情', '用户']);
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

test('a workspace shows in three tabs: 基本信息, 项目绑定 and 维护; its menu row is the selected workspace', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await open(page);
  await goToSettings(page, '工作空间');
  const detail = settings(page).getByRole('region', { name: '工作空间详情', exact: true });
  const tabs = detail.getByRole('tablist', { name: 'work 设置', exact: true });
  await expect(tabs.getByRole('tab')).toHaveText(['基本信息', '项目绑定', '维护']);
  const basics = detail.getByRole('region', { name: '基本信息', exact: true });
  await expect(basics.getByRole('textbox', { name: '名称', exact: true })).toBeVisible();
  await expect(detail.getByRole('heading', { name: '基本信息', level: 3 })).toBeVisible();
  await expect(basics.locator('.pf-set-group-head')).toBeVisible();
  await expect(detail.getByRole('heading', { name: '项目绑定', level: 3 })).toBeHidden();
  await expect(settings(page).getByRole('navigation', { name: '工作空间列表', exact: true })).toHaveCount(0);
  await expect(nav(page).getByRole('group', { name: '工作空间', exact: true }).getByRole('button', { name: 'work', exact: true }))
    .toHaveAttribute('aria-current', 'page');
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
  await expect(nav(page).getByRole('group', { name: '工作空间', exact: true }).getByRole('button', { name: 'work', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(settings(page).getByRole('tablist', { name: 'work 设置', exact: true }).getByRole('tab', { name: '维护' }))
    .toHaveAttribute('aria-selected', 'true');
  await expect(settings(page).getByRole('button', { name: '重新初始化', exact: true })).toBeInViewport();
});

test('AIHub, users, Harness and workspace pages fit at 390 wide without sideways scroll or overlapping row parts', async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page, {
    harnesses: { pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' }, antigravity: { state: 'ready', version: '1.6.1' } },
    settings: { cells: [{ id: 'default', name: 'default', state: 'serving', identity: 'builtin', server: 'http://localhost:8420/',
      limit: 0, effectiveLimit: 8, workspaces: [] }, cell('team', 'https://team.example.test/')], canAddCells: true, canWriteCells: true },
    aihub: { view: { state: 'running' } },
    projects: hubs('usr_root'),
    workspaces: { cells: [{ profile: 'default', state: 'serving', configHash: 'sha-d', builtin: 'running' },
      { profile: 'team', state: 'serving', configHash: 'sha-t' }], candidates: { default: [{ name: 'alpha' }], team: [{ name: 'gamma' }] },
      list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['alpha'] }, { profile: 'team', projects: ['gamma'] }] }],
      unregistered: [{ path: '/fixture/legacy', profile: 'default', projects: ['docs'] }] },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const drawer = page.getByRole('button', { name: '会话导航', exact: true });
  if (await drawer.isVisible()) await drawer.click();
  await open(page);
  const check = async (label: string) => {
    const fit = await settings(page).evaluate(dialog => {
      const content = dialog.querySelector<HTMLElement>('.pf-settings-content')!;
      const bounds = content.getBoundingClientRect();
      const all = [...content.querySelectorAll<HTMLElement>('*')];
      const rows = [...content.querySelectorAll<HTMLElement>('.pf-set-row')].filter(row => row.checkVisibility());
      const overlap = rows.flatMap(row => {
        const l = row.querySelector<HTMLElement>('.pf-set-row-label')?.getBoundingClientRect();
        const c = row.querySelector<HTMLElement>('.pf-set-row-control')?.getBoundingClientRect();
        if (!l || !c) return [];
        const hit = l.right > c.left + 1 && l.left < c.right - 1 && l.bottom > c.top + 1 && l.top < c.bottom - 1;
        return hit ? [(row.textContent ?? '').trim().slice(0, 30)] : [];
      });
      return { dialog: dialog.scrollWidth - dialog.clientWidth, content: content.scrollWidth - content.clientWidth,
        sticking: all.filter(el => { const r = el.getBoundingClientRect(); return r.width > 1 && (r.right > bounds.right + 1 || r.left < bounds.left - 1); })
          .map(el => `${el.tagName.toLowerCase()}.${el.className}`), overlap };
    });
    expect(fit, label).toEqual({ dialog: 0, content: 0, sticking: [], overlap: [] });
  };
  const openMenu = async () => {
    const menu = nav(page);
    const toggle = menu.locator('.pf-settings-menu-toggle');
    if (await toggle.isVisible() && await menu.getAttribute('data-open') !== 'true') await toggle.click();
  };
  await goToSettings(page, '连接');
  await expect(settings(page).getByRole('heading', { name: /^内置 AIHub/, level: 2 })).toBeVisible();
  await check('连接 builtin');
  await openMenu();
  await nav(page).locator('.pf-menu-aihub-row').filter({ hasText: 'team' }).click();
  await expect(settings(page).getByRole('heading', { name: /^AIHub team/, level: 2 })).toBeVisible();
  await check('连接 team');
  await aihubTab(page, '用户').click();
  await expect(settings(page).getByRole('region', { name: /^用户（\d+）$/ })).toBeVisible();
  await check('用户');
  await openMenu();
  await nav(page).locator('.pf-menu-add[data-settings-page="cells"]').click();
  await expect(settings(page).getByRole('group', { name: '添加 AIHub', exact: true })).toBeVisible();
  await check('添加 AIHub');
  await page.keyboard.press('Escape');
  await goToSettings(page, 'Harness');
  for (const tab of ['安装与登录', '模型', '默认值'] as const) {
    await settings(page).getByRole('tab', { name: tab, exact: true }).click();
    await check(`Harness ${tab}`);
  }
  await goToSettings(page, '工作空间');
  await expect(settings(page).getByRole('region', { name: '工作空间详情', exact: true })).toBeVisible();
  await check('工作空间 基本信息');
  await settings(page).getByRole('tab', { name: '项目绑定', exact: true }).click();
  await check('工作空间 项目绑定');
  await settings(page).getByRole('tab', { name: '维护', exact: true }).click();
  await check('工作空间 维护');
  await openMenu();
  await nav(page).getByRole('group', { name: '工作空间', exact: true }).getByRole('button', { name: /^已停用与未登记/ }).click();
  await openMenu();
  await nav(page).getByRole('button', { name: /^未登记的映射/ }).click();
  await expect(settings(page).getByRole('region', { name: '/fixture/legacy', exact: true })).toBeVisible();
  await check('工作空间 未登记');
});
