// carries: packages/ui/src/kit/SidePanelTabs.tsx, packages/ui/src/kit/side-panel-tabs.css, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/app-shell.css, packages/ui/src/session/session-panes.css, apps/desktop/src/renderer/RunPane.tsx, apps/desktop/src/renderer/jobs-pane.css, apps/desktop/src/renderer/WorkspaceShell.tsx, apps/desktop/src/renderer/workspace-shell.css, packages/ui/src/files/FileExplorer.tsx, packages/ui/src/files/file-explorer.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { routeFiles } from './file-explorer-fixture.ts';

const tool = (page: Page, name: string) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name, exact: true });
const panel = (page: Page, name: string) => page.getByRole('complementary', { name, exact: true });
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const height = (page: Page, selector: string) => page.locator(selector).first().evaluate(element => element.getBoundingClientRect().height);
const headers = {
  // The files panel opens in two columns at 1440 (owner 12-04): its tab header sits beside the tree's own header.
  jobs: '.jobs-pane > header', files: '.shell-files-panel header.side-tabs-head', messages: '.team-messages > header', shell: '.workspace-shell > header',
} as const;
const labels = { jobs: '运行态', files: '文件', messages: '团队消息', shell: '终端' } as const;

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
  await expect(page.locator('.conversation-pane[data-session="seed-pi"]')).toBeVisible();
}

test.use({ viewport: { width: 1440, height: 980 } });
test.beforeEach(async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack' } })).ok()).toBe(true);
  await routeFiles(page);
});

test('the session tab bar and every side panel header share one 32px height', async ({ page }) => {
  await signIn(page);
  // The toolbar row is 42px (dev.23: 44 → 42, app-shell.css --shell-toolbar-height).
  expect(await height(page, '.shell-topbar')).toBe(42);
  expect(await height(page, '.pane-tabbar')).toBe(32);
  for (const which of ['jobs', 'files', 'messages', 'shell'] as const) {
    if (await tool(page, labels[which]).getAttribute('aria-expanded') !== 'true') await tool(page, labels[which]).click();
    await expect(panel(page, labels[which])).toBeVisible();
    expect(await height(page, headers[which]), which).toBe(32);
    // Header and session tab bar end on one line.
    const [bar, head] = await Promise.all(['.pane-tabbar', headers[which]].map(selector =>
      page.locator(selector).first().evaluate(element => element.getBoundingClientRect().bottom)));
    expect(head, which).toBe(bar);
    if (which !== 'files') continue;
    // The tree's header beside the file tabs: the same height, on the same line.
    expect(await height(page, '.file-ide-tree-head')).toBe(32);
    expect(await page.locator('.file-ide-tree-head').evaluate(element => element.getBoundingClientRect().bottom)).toBe(bar);
  }
});

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true });
  test('the tab bar and the side panel headers grow to 42px together', async ({ page }) => {
    await signIn(page);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    expect(await height(page, '.pane-tabbar')).toBe(42);
    expect(await height(page, headers.jobs)).toBe(42);
    await tool(page, '文件').click();
    expect(await height(page, headers.files)).toBe(42);
    expect(await height(page, '.file-ide-tree-head')).toBe(42);
  });
});

test('each category has its own row of tabs; Shell keeps its terminal across categories and sessions', async ({ page }) => {
  const shellRequests: { type?: string; channel?: string; session?: string }[] = [];
  const closed: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (/^\/api\/stream\/[\w-]+\/shell$/.test(path)) shellRequests.push(request.postDataJSON());
    if (/^\/api\/stream\/[\w-]+\/close$/.test(path)) closed.push(request.postDataJSON().channel);
  });
  await signIn(page);
  const jobs = panel(page, '运行态');
  await expect(jobs.getByRole('tablist', { name: '运行态' }).getByRole('tab')).toHaveText([/^运行态/]);
  await expect(jobs.getByRole('tab', { name: /^运行态/ })).toHaveAttribute('aria-selected', 'true');

  await tool(page, '文件').click();
  await expect(jobs).toBeHidden();
  // Two columns at the default width: the tree beside a row of file tabs, none open yet.
  await expect(panel(page, '文件').getByRole('navigation', { name: '项目文件树' })).toBeVisible();
  await expect(panel(page, '文件').getByRole('tablist', { name: '文件标签' }).getByRole('tab')).toHaveCount(0);

  await tool(page, '终端').click();
  const shell = panel(page, '终端');
  // Shown for the first time, Shell starts 「终端 1」 in HOME by itself (the open names no session).
  await expect(shell.getByRole('tablist', { name: '终端' }).getByRole('tab')).toHaveText([/^终端 1/]);
  await expect(shell.getByRole('status')).toHaveText('已连接');
  await expect(shell.locator('.xterm-rows')).toContainText('~ $');
  const opened = shellRequests.filter(body => body.type === 'open');
  expect(opened).toHaveLength(1);
  expect(opened[0].session).toBeUndefined();
  await shell.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('echo kept');
  await expect(shell.locator('.xterm-rows')).toContainText('echo kept');

  // Another category, a collapsed panel and another session leave the terminal running.
  await tool(page, '文件').click();
  await expect(shell).toBeHidden();
  await tool(page, '终端').click();
  await expect(shell.locator('.xterm-rows')).toContainText('echo kept');
  await shell.getByRole('button', { name: '关闭终端栏', exact: true }).click();
  await expect(shell).toBeHidden();
  await rail(page).getByRole('button', { name: 'Claude 历史' }).click();
  await tool(page, '终端').click();
  await expect(shell.locator('.xterm-rows')).toContainText('echo kept');
  await expect(shell.getByRole('status')).toHaveText('已连接');
  expect(shellRequests.filter(body => body.type === 'open')).toHaveLength(1);
  expect(closed).not.toContain(opened[0].channel);
  // Closing its tab ends the terminal; nothing starts by itself, 「新建终端」 waits.
  await shell.getByRole('button', { name: '关闭终端 1（结束其中的进程）', exact: true }).click();
  await expect.poll(() => closed).toContain(opened[0].channel);
  const start = shell.locator('.workspace-shell-empty').getByRole('button', { name: '新建终端', exact: true });
  // Hovering keeps the button's own dark tint and light text (style.css's light hover used to win).
  await start.hover();
  await expect(start).toHaveCSS('background-color', 'rgb(48, 62, 82)');
  await expect(start).toHaveCSS('color', 'rgb(226, 234, 247)');
  expect(shellRequests.filter(body => body.type === 'open')).toHaveLength(1);
});
