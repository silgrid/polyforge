// carries: packages/ui/src/session/PanePicker.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/session/session-panes.css
// A split pane's empty state: 「新建会话」 beside 「选择会话」. With several workspaces, hovering it (or a click, or the
// keyboard) lists the host's workspaces with their projects, and a pick starts a session there, with the default Harness,
// in this pane; with one it starts there at once; with none it leads to 设置 › 工作空间.
import { expect, test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';
import { expectSettingsPage, settingsDialog } from './settings-nav.ts';

const two = { list: [
  { path: '/fixture/work', name: 'work', bindings: [] },
  { path: '/fixture/shop', name: 'shop', bindings: [{ profile: 'default', projects: ['polyforge', 'docs'] }] },
  { path: '/fixture/paused', name: 'paused', bindings: [], disabled: true },
] };

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

/** Pi 历史 on the left, an empty pane on the right, selected. */
async function splitEmpty(page: Page) {
  const left = page.locator('.conversation-pane').first();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'Pi 历史' }).click();
  await left.locator('summary[aria-label="窗格布局"]').click();
  await left.getByRole('button', { name: '左右分屏', exact: true }).click();
  const right = page.locator('.conversation-pane').nth(1);
  await expect(right).toHaveAttribute('data-selected', 'true');
  await expect(right.getByRole('heading', { name: '在此窗格打开会话' })).toBeVisible();
  return { left, right, button: right.getByRole('button', { name: '新建会话', exact: true }) };
}

const created = (page: Page) => page.waitForRequest(request => new URL(request.url()).pathname === '/api/agent/new');
const body = (request: Request) => request.postDataJSON() as { cwd: string; harness: string };

test.use({ viewport: { width: 1440, height: 980 } });

test('hovering lists the workspaces with their projects; a pick starts a session there in this pane', async ({ page, request }, testInfo) => {
  expect((await request.post('/__fixture/reset', { data: { workspaces: two } })).ok()).toBe(true);
  await signIn(page);
  const { left, right, button } = await splitEmpty(page);
  await expect(right.getByRole('button', { name: '选择会话', exact: true })).toBeVisible();
  await expect(button).toHaveAttribute('aria-haspopup', 'menu');
  const menu = page.getByRole('menu', { name: '选择工作空间新建会话' });
  await expect(menu).toBeHidden();
  await button.hover();
  await expect(menu).toBeVisible();
  await expect(button).toHaveAttribute('aria-expanded', 'true');
  // A disabled workspace is not offered; each row names its projects.
  await expect(menu.getByRole('menuitem')).toHaveText(['work未配置项目', 'shopdefault·polyforge default·docs']);
  const box = (await button.boundingBox())!;
  const shown = (await menu.boundingBox())!;
  expect(shown.y).toBeGreaterThanOrEqual(box.y + box.height);
  await page.screenshot({ path: testInfo.outputPath('pane-new-session-menu.png') });
  // The pointer leaving closes it; coming back opens it again.
  await page.mouse.move(5, 970);
  await expect(menu).toBeHidden();
  await button.hover();
  await expect(menu).toBeVisible();
  const start = created(page);
  await menu.getByRole('menuitem', { name: /shop/ }).click();
  expect(body(await start)).toMatchObject({ cwd: '/fixture/shop', harness: 'pi' });
  await expect(menu).toBeHidden();
  await expect(right).toHaveAttribute('data-session', 'fixture-1');
  await expect(left).toHaveAttribute('data-session', 'seed-pi');
  await expect(right.getByRole('textbox', { name: '消息', exact: true })).toBeFocused();
});

test('the keyboard opens the menu, moves through it, closes it and picks from it', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { workspaces: two } })).ok()).toBe(true);
  await signIn(page);
  const { right, button } = await splitEmpty(page);
  const menu = page.getByRole('menu', { name: '选择工作空间新建会话' });
  const items = menu.getByRole('menuitem');
  await button.focus();
  await page.keyboard.press('Enter');
  await expect(menu).toBeVisible();
  await expect(items.first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(items.first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(button).toBeFocused();
  // Esc closed only the menu: the pane and the page are as they were.
  await expect(right).toHaveAttribute('data-session', '');
  await page.keyboard.press('ArrowDown');
  await expect(items.first()).toBeFocused();
  await page.keyboard.press('End');
  await expect(items.nth(1)).toBeFocused();
  const start = created(page);
  await page.keyboard.press('Enter');
  expect(body(await start)).toMatchObject({ cwd: '/fixture/shop', harness: 'pi' });
  await expect(right).toHaveAttribute('data-session', 'fixture-1');
});

test('a click pins the menu and a second click closes it; a press outside closes it', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { workspaces: two } })).ok()).toBe(true);
  await signIn(page);
  const { button } = await splitEmpty(page);
  const menu = page.getByRole('menu', { name: '选择工作空间新建会话' });
  await button.click();
  await expect(menu).toBeVisible();
  // Pinned: the pointer leaving keeps it.
  await page.mouse.move(700, 970);
  await page.waitForTimeout(400);
  await expect(menu).toBeVisible();
  await button.click();
  await expect(menu).toBeHidden();
  await button.click();
  await expect(menu).toBeVisible();
  await page.mouse.click(1200, 900);
  await expect(menu).toBeHidden();
});

test('one workspace: the button starts the session there at once, without a menu', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await signIn(page);
  const { right, button } = await splitEmpty(page);
  await expect(button).not.toHaveAttribute('aria-haspopup', /.*/);
  await expect(button).toHaveAttribute('title', '在 work 新建会话');
  await button.hover();
  await expect(page.getByRole('menu')).toHaveCount(0);
  const start = created(page);
  await button.press('Enter');
  expect(body(await start)).toMatchObject({ cwd: '/fixture/work', harness: 'pi' });
  await expect(right).toHaveAttribute('data-session', 'fixture-1');
});

test('no workspace: the menu says so and leads to 设置 › 工作空间', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { workspaces: { list: [] } } })).ok()).toBe(true);
  await signIn(page);
  const { right, button } = await splitEmpty(page);
  await button.click();
  const menu = page.getByRole('menu', { name: '还没有工作空间' });
  await expect(menu).toContainText('这台主机还没有工作空间');
  await menu.getByRole('menuitem', { name: '去设置添加工作空间' }).click();
  await expect(settingsDialog(page)).toBeVisible();
  await expectSettingsPage(page, '工作空间');
  await expect(right).toHaveAttribute('data-session', '');
});
