// carries: packages/ui/src/files/WorkspaceShell.tsx, packages/ui/src/files/workspace-shell.css, packages/ui/src/kit/SidebarResize.tsx, packages/ui/src/kit/mobile-shell.ts, packages/ui/src/kit/ContextMenu.tsx, packages/ui/src/kit/SidePanelTabs.tsx, packages/ui/src/kit/client-state.ts, apps/desktop/src/renderer/terminal-height.ts, apps/desktop/src/renderer/reload-place.ts, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/pages/SessionNavigation.tsx, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { fakeAndroidApp, pressBack } from './fake-bridges.ts';
import { routeFiles } from './file-explorer-fixture.ts';
import { longPress } from './finger-target.ts';
import { signIn } from './page-fixture.ts';
import { androidApp } from './phone-fixture.ts';

test.describe.configure({ timeout: 60_000 });

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const navButton = (page: Page) => page.getByRole('button', { name: '会话导航', exact: true });
const topTools = (page: Page) => page.getByRole('group', { name: '工作区工具' });
const terminalSlot = (page: Page) => page.locator('#workspace-terminal');
const shell = (page: Page) => page.getByRole('complementary', { name: '终端', exact: true });
const grip = (page: Page) => page.getByRole('separator', { name: '调整终端高度' });
const box = async (locator: Locator) => (await locator.boundingBox())!;
const keyboard = (page: Page, height: number) => page.evaluate(value => (window as unknown as { polyforgeAndroid: { onmessage(event: { data: string }): void } })
  .polyforgeAndroid.onmessage({ data: JSON.stringify({ t: 'keyboard', height: value }) }), height);

async function openSession(page: Page) {
  await navButton(page).tap();
  await rail(page).getByRole('button', { name: /^Pi 历史/ }).tap();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
}

async function openTerminalFromDrawer(page: Page) {
  await navButton(page).tap();
  const drawer = rail(page);
  await expect(drawer).toBeVisible();
  await drawer.locator('.shell-rail-footer').getByRole('button', { name: '终端', exact: true }).tap();
  await expect(drawer).toBeHidden();
  await expect(shell(page).getByRole('status')).toHaveText('已连接');
}

async function touchDrag(page: Page, target: Locator, dy: number) {
  const rect = await box(target);
  const start = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
  for (let step = 1; step <= 6; step++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: start.x, y: start.y + (dy * step) / 6 }] });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

async function sheetAt60(page: Page) {
  expect((await page.request.post('/__fixture/reset', { data: { clientState: { terminalShare: 0.35 } } })).ok()).toBe(true);
  await signIn(page);
  await openSession(page);
  const viewport = page.viewportSize()!;
  const main = page.locator('.shell-main');
  const topbar = page.locator('.shell-topbar');
  const [mainBefore, topbarBefore] = [await box(main), await box(topbar)];
  expect(mainBefore.width).toBe(viewport.width);
  expect(topbarBefore.width).toBe(viewport.width);

  await navButton(page).tap();
  const foot = rail(page).locator('.shell-rail-footer');
  const [ports, term] = await Promise.all([
    box(foot.getByRole('button', { name: '端口', exact: true })),
    box(foot.getByRole('button', { name: '终端', exact: true })),
  ]);
  expect(term.x).toBeGreaterThan(ports.x + ports.width - 1);
  await foot.getByRole('button', { name: '终端', exact: true }).tap();
  await expect(rail(page)).toBeHidden();
  await expect(shell(page).getByRole('status')).toHaveText('已连接');

  const sheet = await box(terminalSlot(page));
  expect(Math.round(sheet.width)).toBe(viewport.width);
  expect(Math.abs(sheet.height - Math.round(viewport.height * 0.6))).toBeLessThanOrEqual(2);
  expect(await box(main)).toEqual(mainBefore);
  expect(await box(topbar)).toEqual(topbarBefore);

  const hit = await page.evaluate(({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest('#workspace-terminal')),
    { x: sheet.x + sheet.width / 2, y: sheet.y + sheet.height / 2 });
  expect(hit).toBe(true);

  await touchDrag(page, grip(page), 80);
  const shorter = Math.round((await box(terminalSlot(page))).height);
  expect(shorter).toBeLessThan(sheet.height - 50);

  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state).toMatchObject({
    terminalShare: 0.35,
    phoneTerminalShare: expect.any(Number),
  });
  const saved = (await (await page.request.get('/api/client-state')).json()).state as { phoneTerminalShare: number };
  expect(saved.phoneTerminalShare).toBeLessThan(0.55);
}

async function keyboardAndMenu(page: Page) {
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await androidApp(page);
  await signIn(page);
  await openSession(page);
  await openTerminalFromDrawer(page);
  const viewport = page.viewportSize()!;
  const kbHeight = 300;
  const ceiling = viewport.height - kbHeight;

  await keyboard(page, kbHeight);
  await expect.poll(async () => Math.round((await box(terminalSlot(page))).y + (await box(terminalSlot(page))).height)).toBeLessThanOrEqual(ceiling + 1);
  const keybar = await box(shell(page).getByRole('toolbar', { name: '按键条' }));
  expect(keybar.y + keybar.height).toBeLessThanOrEqual(ceiling + 1);

  await shell(page).locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('echo KB_VISIBLE');
  const line = shell(page).locator('.xterm-rows').getByText('KB_VISIBLE');
  await expect(line).toBeVisible();
  const lineRect = await box(line);
  expect(lineRect.y + lineRect.height).toBeLessThanOrEqual(keybar.y + 1);

  await touchDrag(page, grip(page), 320);
  await expect.poll(async () => Math.round((await box(terminalSlot(page))).height)).toBe(200);
  await longPress(page, shell(page).locator('.xterm-screen'), { x: 80, y: 40 });
  const menu = shell(page).getByRole('menu', { name: '终端菜单' });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem')).toHaveCount(6);
  const menuRect = await box(menu);
  expect(menuRect.y).toBeGreaterThanOrEqual(0);
  expect(menuRect.y + menuRect.height).toBeLessThanOrEqual(ceiling + 1);
  expect(menuRect.x).toBeGreaterThanOrEqual(0);
  expect(menuRect.x + menuRect.width).toBeLessThanOrEqual(viewport.width);
}

test('the terminal is a sheet of 60%', async ({ page }) => sheetAt60(page));
test('the terminal is a sheet of 60% @phone-390-only', async ({ page }) => sheetAt60(page));

test('with the keyboard up the key bar and the line being typed stay in sight', async ({ page }) => keyboardAndMenu(page));
test('with the keyboard up the key bar and the line being typed stay in sight @phone-390-only', async ({ page }) => keyboardAndMenu(page));

test('back closes the terminal before the file and the files under it @phone-390-only', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await fakeAndroidApp(page);
  await routeFiles(page);
  await signIn(page);
  await openSession(page);

  await topTools(page).getByRole('button', { name: '文件', exact: true }).tap();
  const files = page.getByRole('complementary', { name: '文件', exact: true });
  await files.getByRole('button', { name: 'README.md', exact: true }).tap();
  await expect(files.getByText('真实预览内容')).toBeVisible();

  await openTerminalFromDrawer(page);
  expect(await pressBack(page)).toBe(true);
  await expect(shell(page)).toBeHidden();
  await expect(navButton(page)).toBeFocused();
  await expect(files.getByText('真实预览内容')).toBeVisible();

  expect(await pressBack(page)).toBe(true);
  await expect(files.getByRole('navigation', { name: '项目文件树' })).toBeVisible();
  await openTerminalFromDrawer(page);
  await expect(shell(page).getByRole('tab')).toHaveCount(1);
  const more = files.getByRole('button', { name: 'docs 的操作', exact: true });
  const menu = page.getByRole('menu', { name: 'docs 的操作' });
  const openHere = menu.getByRole('menuitem', { name: '在终端打开', exact: true });
  await more.tap();
  await expect(menu).toBeVisible();
  expect(await pressBack(page)).toBe(true);
  await expect(menu).toHaveCount(0);
  await expect(shell(page)).toBeVisible();

  await more.tap();
  const item = await box(openHere);
  expect(item.y + item.height).toBeGreaterThan((await box(terminalSlot(page))).y);
  await openHere.tap();
  await expect(menu).toHaveCount(0);
  await expect(shell(page).getByRole('tab')).toHaveCount(2);
  expect(await pressBack(page)).toBe(true);
  await expect(shell(page)).toBeHidden();
  await expect(navButton(page)).toBeFocused();
  await expect(files).toBeVisible();
  expect(await pressBack(page)).toBe(true);
  await expect(files).toBeHidden();
});

test('a question arriving under the sheet and a drag of its edge leave the focus in the terminal @phone-390-only', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await fakeAndroidApp(page);
  await signIn(page);
  await openSession(page);

  await page.locator('.conversation-pane[data-selected="true"]').getByRole('textbox', { name: '消息', exact: true }).fill('开始运行');
  await page.getByRole('button', { name: '发送', exact: true }).tap();
  await expect(page.locator('[data-streaming]')).toBeVisible();

  await openTerminalFromDrawer(page);
  const input = shell(page).locator('.workspace-shell-run:not([hidden]) .xterm-helper-textarea');
  await expect(input).toBeFocused();

  expect((await request.post('/__fixture/dialog', { data: {
    id: 'seed-pi',
    dialog: { id: 'under-sheet', method: 'confirm', title: '确认继续？', message: '来自下面的提问' },
  } })).ok()).toBe(true);
  await expect(page.getByText('确认继续？', { exact: true })).toBeVisible();
  await expect(input).toBeFocused();

  const before = (await box(terminalSlot(page))).height;
  await touchDrag(page, grip(page), -60);
  expect(Math.round((await box(terminalSlot(page))).height)).toBeGreaterThan(before + 30);
  await expect(input).toBeFocused();
});
