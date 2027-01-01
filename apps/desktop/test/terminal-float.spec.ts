// carries: packages/ui/src/files/WorkspaceShell.tsx, packages/ui/src/files/workspace-shell.css, packages/ui/src/kit/SidebarResize.tsx, packages/ui/src/kit/mobile-shell.ts, packages/ui/src/kit/ContextMenu.tsx, packages/ui/src/kit/SidePanelTabs.tsx, packages/ui/src/kit/client-state.ts, apps/desktop/src/renderer/terminal-height.ts, apps/desktop/src/renderer/reload-place.ts, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/pages/SessionNavigation.tsx, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { Locator, Page, Request } from '@playwright/test';
import { routeFiles } from './file-explorer-fixture.ts';
import { signIn } from './page-fixture.ts';
import { goToSettings } from './settings-nav.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const topTools = (page: Page) => page.getByRole('group', { name: '工作区工具' });
const terminalButton = (page: Page) => rail(page).locator('.shell-rail-footer').getByRole('button', { name: '终端', exact: true });
const terminalSlot = (page: Page) => page.locator('#workspace-terminal');
const shell = (page: Page) => page.getByRole('complementary', { name: '终端', exact: true });
const collapse = (page: Page) => shell(page).getByRole('button', { name: '收起终端（进程继续运行）', exact: true });
const grip = (page: Page) => page.getByRole('separator', { name: '调整终端高度' });
const composer = (page: Page) => page.locator('.conversation-pane[data-selected="true"]').getByRole('textbox', { name: '消息', exact: true });
const box = async (locator: Locator) => (await locator.boundingBox())!;

function watchShell(page: Page) {
  const events: { action: string; body: Record<string, unknown> }[] = [];
  page.on('request', (request: Request) => {
    const match = /^\/api\/stream\/[\w-]+\/(shell|close)$/.exec(new URL(request.url()).pathname);
    if (match) events.push({ action: match[1]!, body: request.postDataJSON() as Record<string, unknown> });
  });
  return {
    opened: () => events.filter(item => item.action === 'shell' && item.body.type === 'open').map(item => item.body),
    attached: () => events.filter(item => item.action === 'shell' && item.body.type === 'attach').map(item => item.body),
    closed: () => events.filter(item => item.action === 'close').map(item => item.body),
  };
}

test.use({ viewport: { width: 1280, height: 800 } });

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
});

test('the terminal button stands right of 端口, under it on a folded rail, and is gone from the top bar', async ({ page }) => {
  await signIn(page);
  await expect(topTools(page).getByRole('button', { name: '终端', exact: true })).toHaveCount(0);
  const foot = rail(page).locator('.shell-rail-footer');
  const ports = foot.getByRole('button', { name: '端口', exact: true });
  const term = terminalButton(page);
  await expect(term).toBeVisible();
  await expect(term).toHaveAttribute('title', '终端');
  const [portsBox, termBox] = await Promise.all([box(ports), box(term)]);
  expect(termBox.x).toBeGreaterThan(portsBox.x + portsBox.width - 1);
  expect(Math.abs(termBox.y - portsBox.y)).toBeLessThanOrEqual(1);

  await rail(page).getByRole('button', { name: '收起侧栏', exact: true }).click();
  const [foldedPorts, foldedTerm] = await Promise.all([box(ports), box(term)]);
  expect(foldedTerm.y).toBeGreaterThan(foldedPorts.y + foldedPorts.height - 1);
  expect(Math.abs(foldedTerm.x - foldedPorts.x)).toBeLessThanOrEqual(1);
});

test('the terminal opens at 30% of the screen, pushes the conversation and the open right panel up, and slides in only where motion is wanted', async ({ page, request }) => {
  const longHistory = Array.from({ length: 24 }, (_, index) => [
    { role: 'user', content: [{ type: 'text', text: `第 ${index + 1} 问` }], timestamp: Date.now() - 60_000 + index * 2 },
    { role: 'assistant', content: [{ type: 'text', text: `第 ${index + 1} 答` }], timestamp: Date.now() - 60_000 + index * 2 + 1 },
  ]).flat();
  expect((await request.post('/__fixture/reset', { data: {
    sessions: [{ id: 'long-chat', name: '长对话', cwd: '/fixture/work', context: longHistory }],
  } })).ok()).toBe(true);
  await signIn(page);
  await rail(page).getByRole('button', { name: '长对话', exact: false }).click();
  const lastReply = page.getByText('第 24 答', { exact: true });
  await expect(lastReply).toBeVisible();
  await expect(page.locator('#workstation-panels')).toBeVisible();

  await terminalButton(page).click();
  await expect(shell(page).getByRole('status')).toHaveText('已连接');
  const termRect = await box(terminalSlot(page));
  expect(Math.abs(termRect.height - Math.round(800 * 0.3))).toBeLessThanOrEqual(2);

  const compRect = await box(composer(page));
  const panelRect = await box(page.locator('#workstation-panels'));
  expect(compRect.y + compRect.height).toBeLessThanOrEqual(termRect.y + 1);
  expect(panelRect.y + panelRect.height).toBeLessThanOrEqual(termRect.y + 1);
  await expect(lastReply).toBeInViewport();
  const replyRect = await box(lastReply);
  expect(replyRect.y + replyRect.height).toBeLessThanOrEqual(termRect.y + 1);

  await expect(terminalSlot(page)).toHaveCSS('animation-name', 'shell-terminal-up');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(terminalSlot(page)).toHaveCSS('animation-name', 'none');
});

test('a dragged height stays after closing and after a reload, and stops under the top bar', async ({ page }) => {
  await signIn(page);
  await terminalButton(page).click();
  await expect(shell(page).getByRole('status')).toHaveText('已连接');
  await expect.poll(async () => Math.round((await box(terminalSlot(page))).y + (await box(terminalSlot(page))).height)).toBe(800);
  const before = (await box(terminalSlot(page))).height;
  const handle = await box(grip(page));
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2 - 120, { steps: 6 });
  await page.mouse.up();
  const afterDrag = Math.round((await box(terminalSlot(page))).height);
  expect(afterDrag).toBeGreaterThanOrEqual(before + 100);

  await grip(page).focus();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowDown');
  const afterKeys = Math.round((await box(terminalSlot(page))).height);
  expect(afterKeys).toBe(afterDrag + 16);

  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.terminalShare).toBeGreaterThan(0.4);
  await collapse(page).click();
  await expect(shell(page)).toBeHidden();
  await expect(terminalButton(page)).toBeFocused();
  await terminalButton(page).click();
  await expect(shell(page)).toBeVisible();
  expect(Math.round((await box(terminalSlot(page))).height)).toBe(afterKeys);

  await page.reload();
  await expect(shell(page)).toBeVisible();
  await expect(shell(page).getByRole('status')).toHaveText('已连接');
  await expect.poll(async () => Math.round((await box(terminalSlot(page))).height)).toBe(afterKeys);
  await expect.poll(async () => Math.round((await box(terminalSlot(page))).y + (await box(terminalSlot(page))).height)).toBe(800);

  await grip(page).focus();
  await page.keyboard.press('End');
  const topbar = await box(page.locator('.shell-topbar'));
  await expect.poll(async () => (await box(terminalSlot(page))).y).toBeLessThanOrEqual(topbar.y + topbar.height + 2);
  const maxed = await box(terminalSlot(page));
  expect(maxed.y).toBeGreaterThanOrEqual(topbar.y + topbar.height - 1);

  await page.keyboard.press('Home');
  await expect.poll(async () => Math.round((await box(terminalSlot(page))).height)).toBe(110);
});

test('closing the terminal, another page and another session leave its program running', async ({ page }) => {
  const traffic = watchShell(page);
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await terminalButton(page).click();
  await expect(shell(page).getByRole('status')).toHaveText('已连接');
  await shell(page).locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('echo still-here');
  await expect(shell(page).locator('.xterm-rows')).toContainText('echo still-here');

  await collapse(page).click();
  await expect(shell(page)).toBeHidden();
  await rail(page).getByRole('button', { name: '记忆', exact: true }).click();
  await expect(page.getByRole('main', { name: '记忆', exact: true })).toBeVisible();
  await rail(page).getByRole('button', { name: 'Claude 历史', exact: false }).click();
  await page.setViewportSize({ width: 700, height: 800 });
  await page.setViewportSize({ width: 1280, height: 800 });

  await terminalButton(page).click();
  await expect(shell(page).locator('.xterm-rows')).toContainText('echo still-here');
  expect(traffic.opened()).toHaveLength(1);
  expect(traffic.closed()).toEqual([]);
});

test('Esc and a press outside leave the terminal open, a reload brings it back open', async ({ page }) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await expect(page.getByRole('complementary', { name: '运行中的工作流', exact: true })).toBeVisible();
  await terminalButton(page).click();
  await expect(shell(page).getByRole('status')).toHaveText('已连接');

  await page.keyboard.press('Escape');
  await expect(shell(page)).toBeVisible();
  await shell(page).getByRole('tab', { name: /^终端 1/ }).focus();
  await page.keyboard.press('Escape');
  await expect(shell(page)).toBeVisible();
  await expect(page.getByRole('complementary', { name: '运行中的工作流', exact: true })).toBeVisible();

  await composer(page).click();
  await expect(shell(page)).toBeVisible();

  await page.reload();
  await expect(shell(page)).toBeVisible();
  await expect(shell(page).getByRole('status')).toHaveText('已连接');
});

test('在终端打开 opens the terminal beside the files', async ({ page }) => {
  await routeFiles(page);
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await topTools(page).getByRole('button', { name: '文件', exact: true }).click();
  const files = page.getByRole('complementary', { name: '文件', exact: true });
  await expect(files.getByRole('button', { name: 'docs', exact: true })).toBeVisible();
  await files.getByRole('button', { name: 'docs', exact: true }).click({ button: 'right' });
  await page.getByRole('menu').getByRole('menuitem', { name: '在终端打开', exact: true }).click();
  await expect(shell(page)).toBeVisible();
  await expect(files).toBeVisible();
  await expect(shell(page).getByRole('tab', { name: /^终端 1/ })).toHaveAttribute('title', /\/fixture\/work\/docs/);
});

test('a saved right panel that was the terminal opens the page as if nothing was saved', async ({ page, request }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  expect((await request.post('/__fixture/reset', { data: {
    clientState: { conversationPanel: 'shell', workItemsPanel: 'shell' },
  } })).ok()).toBe(true);
  await signIn(page);
  await expect(page.getByRole('complementary', { name: '运行中的工作流', exact: true })).toBeVisible();
  await expect(shell(page)).toBeHidden();

  await rail(page).getByRole('button', { name: '工单入口', exact: true }).click();
  await expect(page.getByRole('main', { name: '工作', exact: true })).toBeVisible();
  await expect(page.locator('#workstation-panels')).toBeHidden();
  await expect(shell(page)).toBeHidden();
  expect(errors).toEqual([]);
});

test('in a 900 px window the right panel over the conversation ends above the terminal, and at 700 px the top bar, the page and the terminal take the whole width', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 760 });
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await topTools(page).getByRole('button', { name: '运行中的工作流', exact: true }).click();
  await expect(page.locator('#workstation-panels')).toBeVisible();
  await terminalButton(page).click();
  await expect(shell(page).getByRole('status')).toHaveText('已连接');
  const panelRect = await box(page.locator('#workstation-panels'));
  const termRect = await box(terminalSlot(page));
  expect(panelRect.y + panelRect.height).toBeLessThanOrEqual(termRect.y + 1);

  await page.setViewportSize({ width: 700, height: 760 });
  for (const part of [page.locator('.shell-topbar'), page.locator('.shell-main'), terminalSlot(page)]) {
    await expect.poll(async () => (await box(part)).width).toBe(700);
  }
  const [mainRect, narrowRect] = [await box(page.locator('.shell-main')), await box(terminalSlot(page))];
  expect(mainRect.y + mainRect.height).toBeLessThanOrEqual(narrowRect.y + 1);
});

test('a reconnecting or reattached terminal leaves the focus in the message being written', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { shellReattach: true } })).ok()).toBe(true);
  const traffic = watchShell(page);
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await terminalButton(page).click();
  await expect(shell(page).getByRole('status')).toHaveText('已连接');

  const input = composer(page);
  await input.click();
  await page.keyboard.type('正在写消息');
  await expect(input).toHaveValue('正在写消息');

  const beforeAttach = traffic.attached().length;
  expect((await request.post('/__fixture/drop', { data: {} })).ok()).toBe(true);
  await expect.poll(() => traffic.attached().length).toBeGreaterThan(beforeAttach);
  await expect(shell(page).getByRole('status')).toHaveText('已连接');
  await expect(input).toBeFocused();
  await page.keyboard.type('，没有被打断');
  await expect(input).toHaveValue('正在写消息，没有被打断');

  const reloadAttach = traffic.attached().length;
  await page.reload();
  await expect(shell(page)).toBeVisible();
  await expect.poll(() => traffic.attached().length).toBeGreaterThan(reloadAttach);
  await expect(shell(page).getByRole('status')).toHaveText('已连接');
  await expect(shell(page).locator('.xterm-helper-textarea')).not.toBeFocused();
});

test('在终端打开 with four terminals says so, and a new connection opens no more of them', async ({ page }) => {
  test.setTimeout(60_000);
  await routeFiles(page);
  const traffic = watchShell(page);
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await topTools(page).getByRole('button', { name: '文件', exact: true }).click();
  const files = page.getByRole('complementary', { name: '文件', exact: true });
  await expect(files.getByRole('button', { name: 'docs', exact: true })).toBeVisible();

  await terminalButton(page).click();
  await expect(shell(page).getByRole('tab')).toHaveCount(1);
  for (let count = 2; count <= 4; count++) {
    await shell(page).getByRole('button', { name: '新建终端', exact: true }).click();
    await expect(shell(page).getByRole('tab')).toHaveCount(count);
  }
  await collapse(page).click();
  await expect(shell(page)).toBeHidden();

  await files.getByRole('button', { name: 'docs', exact: true }).click({ button: 'right' });
  await page.getByRole('menu').getByRole('menuitem', { name: '在终端打开', exact: true }).click();
  await expect(shell(page)).toBeVisible();
  await expect(page.locator('.desktop-toast')).toContainText('每个页面最多 4 个终端，先关掉一个再打开。');
  await expect(shell(page).getByRole('tab')).toHaveCount(4);

  await shell(page).getByRole('button', { name: '关闭终端 4（结束其中的进程）', exact: true }).click();
  await expect(shell(page).getByRole('tab')).toHaveCount(3);
  await files.getByRole('button', { name: 'docs', exact: true }).click({ button: 'right' });
  await page.getByRole('menu').getByRole('menuitem', { name: '在终端打开', exact: true }).click();
  await expect(shell(page).getByRole('tab')).toHaveCount(4);
  await collapse(page).click();

  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await goToSettings(page, '此主机');
  await settings.getByRole('button', { name: '退出此浏览器', exact: true }).click();
  await page.getByRole('dialog', { name: '退出此浏览器？' }).getByRole('button', { name: '退出', exact: true }).click();
  await expect(page.getByRole('heading', { name: '连接主机' })).toBeVisible();

  await page.evaluate(() => sessionStorage.clear());
  const openedBefore = traffic.opened().length;
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  const connectDialog = page.getByRole('dialog', { name: '主机设置', exact: true });
  await connectDialog.getByLabel('主机密钥', { exact: true }).fill('fixture-secret');
  await connectDialog.getByRole('button', { name: '连接', exact: true }).click();
  await expect(connectDialog).toHaveCount(0);
  await expect(rail(page).getByRole('button', { name: 'Pi 历史', exact: false })).toBeVisible();
  await page.waitForTimeout(300);
  expect(traffic.opened().length).toBe(openedBefore);
});
