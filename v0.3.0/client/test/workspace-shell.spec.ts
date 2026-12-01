// carries: v0.3.0/client/src/renderer/WorkspaceShell.tsx v0.3.0/client/src/renderer/workspace-shell.css v0.3.0/workstation/service/workspace-shell.ts v0.3.0/workstation/service/event-stream.ts v0.3.0/client/src/shared/page-stream.ts v0.3.0/client/src/renderer/settings/SettingsVersionPopover.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { fixturePassword, serveWorkspaceShellFixture } from '../../workstation/service/test/fixtures/workspace-shell.ts';

const supported = process.platform === 'linux' && existsSync('/usr/bin/python3') && existsSync('/bin/bash');
const fixtureHtml = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><div id="root"></div>' +
  '<script type="module" src="/test/workspace-shell-fixture.tsx"></script></html>';

/** A real station with two sessions (fixture-one, fixture-two) and its own HOME, serving the fixture page. */
async function station(page: Page) {
  const root = await mkdtemp(join(tmpdir(), 'workspace-shell-browser-'));
  const first = join(root, 'fixture-one');
  const second = join(root, 'fixture-two');
  const home = join(root, 'home');
  await Promise.all([mkdir(first), mkdir(second), mkdir(home)]);
  // A terminal without a session starts in the service's HOME.
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  // Its own dependency cache, scanned at startup: another spec's Vite cannot make this page reload halfway.
  const vite = await createServer({ configFile: false, cacheDir: '.cache/vite-workspace-shell', logLevel: 'warn',
    optimizeDeps: { entries: ['test/workspace-shell-fixture.tsx'] }, server: { middlewareMode: true, ws: false, watch: null } });
  const server = await serveWorkspaceShellFixture(root, root, new Map([['one', first], ['two', second]]), (req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(fixtureHtml);
    } else vite.middlewares(req, res);
  });
  // Terminal requests on the page's event stream: [action, body] in order.
  const requests: [string, Record<string, unknown>][] = [];
  let streams = 0;
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path === '/api/stream') streams++;
    const action = /^\/api\/stream\/[\w-]+\/(shell|close)$/.exec(path)?.[1];
    if (action) requests.push([action, request.postDataJSON()]);
    if (path === '/api/workstation/terminals') requests.push([request.method(), {}]);
  });
  const ids = Object.fromEntries(server.ids);
  await page.addInitScript(sessions => Object.assign(window, { shellFixtureIds: sessions }), ids);
  await page.goto(server.origin);
  const login = await page.evaluate(async password => {
    const response = await fetch('/api/web-auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
    return response.status;
  }, fixturePassword);
  expect(login).toBe(200);
  const shell = page.getByRole('complementary', { name: 'Shell' });
  return {
    root, first, second, home, ids, requests, shell,
    streams: () => streams,
    opened: () => requests.filter(([action, body]) => action === 'shell' && body.type === 'open').map(([, body]) => body),
    closes: () => requests.filter(([action]) => action === 'close').map(([, body]) => body.channel),
    tab: (n: number) => shell.getByRole('tab', { name: new RegExp(`^终端 ${n}\\b`) }),
    /** The shown terminal's screen-reader text. */
    screen: shell.locator('.workspace-shell-run:not([hidden]) .xterm-accessibility'),
    status: shell.locator('.workspace-shell-run:not([hidden])').getByRole('status'),
    async command(text: string) {
      await shell.locator('.workspace-shell-run:not([hidden]) .xterm-helper-textarea').focus();
      await page.keyboard.type(text);
      await page.keyboard.press('Enter');
    },
    async close() {
      await server.close();
      await vite.close();
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('Shell starts a terminal in HOME when shown; tabs run side by side and keep running while hidden or another session is selected', async ({ page }, info) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  const f = await station(page);
  try {
    await expect(f.shell).toBeVisible();
    await expect(f.shell.getByText('连接主机后可使用终端。')).toBeVisible();
    expect(f.requests).toEqual([]);
    await page.getByRole('button', { name: '连接' }).click();
    // Shown and connected: 「终端 1」 starts by itself, in HOME (the open names no session).
    await expect(f.tab(1)).toHaveAttribute('aria-selected', 'true');
    await expect(f.status).toHaveText('已连接');
    expect(f.opened().map(body => Object.keys(body).sort())).toEqual([['channel', 'cols', 'rows', 'type']]);
    await expect(f.tab(1)).toHaveAttribute('title', 'Fixture · 主目录 · 运行中');
    await f.command('pwd');
    await expect(f.screen).toContainText(f.home);

    // 「+」 starts another in HOME; each tab has its own terminal.
    await f.shell.getByRole('button', { name: '新建终端', exact: true }).click();
    await expect(f.tab(2)).toHaveAttribute('aria-selected', 'true');
    await expect(f.status).toHaveText('已连接');
    await f.command("printf 'SECOND_%s\\n' TAB");
    await expect(f.screen).toContainText('SECOND_TAB');
    await f.tab(1).click();
    await expect(f.screen).toContainText(f.home);
    await expect(f.screen).not.toContainText('SECOND_TAB');

    // Collapsing the panel or selecting another session leaves them running: nothing closes, nothing reopens.
    await f.shell.getByRole('button', { name: '关闭 Shell 栏' }).click();
    await expect(f.shell).toBeHidden();
    await page.getByRole('button', { name: '会话二' }).click();
    await page.getByRole('button', { name: '打开 Shell' }).click();
    await expect(f.tab(1)).toHaveAttribute('aria-selected', 'true');
    await expect(f.screen).toContainText(f.home);
    expect(f.closes()).toEqual([]);
    expect(f.opened()).toHaveLength(2);

    // 「+」's menu starts one in the selected session's directory.
    await f.shell.locator('summary[aria-label="新建终端的位置"]').click();
    await f.shell.getByRole('menuitem', { name: '在会话目录新建终端' }).click();
    await expect(f.tab(3)).toHaveAttribute('aria-selected', 'true');
    await expect(f.status).toHaveText('已连接');
    expect(f.opened().at(-1)?.session).toBe(f.ids.two);
    await f.command('pwd');
    await expect(f.screen).toContainText(f.second);

    // Four at most: 「+」 and the menu wait for a closed tab.
    await f.shell.getByRole('button', { name: '新建终端', exact: true }).click();
    await expect(f.tab(4)).toHaveAttribute('aria-selected', 'true');
    const add = f.shell.getByRole('button', { name: '新建终端', exact: true });
    await expect(add).toBeDisabled();
    await expect(add).toHaveAttribute('title', '每个窗口最多 4 个终端');
    await f.shell.locator('summary[aria-label="新建终端的位置"]').click();
    await expect(f.shell.getByRole('menuitem', { name: '在会话目录新建终端' })).toBeDisabled();
    await page.screenshot({ path: info.outputPath('shell-four-tabs.png') });
    await page.keyboard.press('Escape');
    const fourth = f.opened().at(-1)!.channel;
    await f.shell.getByRole('button', { name: '关闭终端 4（结束其中的进程）' }).click();
    await expect.poll(() => f.closes()).toEqual([fourth]);
    await expect(f.tab(4)).toHaveCount(0);
    await expect(add).toBeEnabled();

    // An ended terminal keeps its tab until it is restarted, in the same place, on a new channel.
    await f.tab(3).click();
    await f.command('exit 7');
    await expect(f.status).toHaveText('终端已退出（7）。');
    await expect(f.tab(3).locator('.workspace-shell-dot')).toHaveAttribute('data-status', 'exited');
    await f.shell.getByRole('button', { name: '重新启动' }).click();
    await expect(f.status).toHaveText('已连接');
    expect(f.opened().at(-1)?.session).toBe(f.ids.two);
    expect(new Set(f.opened().map(body => body.channel)).size).toBe(f.opened().length);
    // Every terminal ran on the page's one event stream.
    expect(f.streams()).toBe(1);
  } finally {
    await f.close();
  }
});

test('an update asks before it closes the running terminals; closing the last tab leaves 「新建终端」', async ({ page }, info) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  // The desktop client's bridge: each update notes how many terminals still ran when it started.
  await page.addInitScript(() => {
    const updates: number[] = [];
    Object.assign(window, { fixtureUpdates: updates, polyforgeLocalWorkstation: { async update() {
      const response = await fetch('/api/workstation/terminals');
      updates.push((await response.json()).running);
    } } });
  });
  const f = await station(page);
  const updates = () => page.evaluate(() => (window as unknown as { fixtureUpdates: number[] }).fixtureUpdates);
  try {
    await page.getByRole('button', { name: '连接' }).click();
    await expect(f.status).toHaveText('已连接');
    await page.locator('nav button[aria-haspopup="dialog"]').click();
    const version = page.getByRole('dialog', { name: '当前版本' });
    await expect(version.getByRole('status')).toHaveText('可更新到 0.3.0-dev.20');
    await version.getByRole('button', { name: '更新', exact: true }).click();
    await expect(version.getByRole('alert')).toHaveText('有 1 个终端在运行，更新会关闭它们。');
    await page.screenshot({ path: info.outputPath('update-confirm.png') });
    // 取消 leaves them running and starts nothing.
    await version.getByRole('button', { name: '取消', exact: true }).click();
    await expect(version.getByRole('alert')).toHaveCount(0);
    expect(await updates()).toEqual([]);
    expect(f.requests.filter(([action]) => action === 'DELETE')).toEqual([]);
    await expect(f.status).toHaveText('已连接');

    await version.getByRole('button', { name: '更新', exact: true }).click();
    await version.getByRole('button', { name: '关闭终端并更新', exact: true }).click();
    // The host closed them before the update began.
    await expect.poll(updates).toEqual([0]);
    expect(f.requests.filter(([action]) => action === 'GET' || action === 'DELETE').map(([action]) => action)).toEqual(['GET', 'GET', 'DELETE', 'GET']);
    await expect(f.status).toHaveText('主机更新前已关闭终端。');
    await expect(f.tab(1).locator('.workspace-shell-dot')).toHaveAttribute('data-status', 'exited');
    // Nothing runs any more: the next update starts at once.
    await version.getByRole('button', { name: '更新', exact: true }).click();
    await expect.poll(updates).toEqual([0, 0]);
    await expect(version.getByRole('alert')).toHaveCount(0);
    await page.keyboard.press('Escape');

    // The last tab closed: no terminal starts by itself, even when Shell is shown again.
    await f.shell.getByRole('button', { name: '关闭终端 1（结束其中的进程）' }).click();
    await expect(f.shell.getByRole('tab')).toHaveCount(0);
    await f.shell.getByRole('button', { name: '关闭 Shell 栏' }).click();
    await page.getByRole('button', { name: '打开 Shell' }).click();
    await expect(f.shell.getByText('没有打开的终端', { exact: false })).toBeVisible();
    expect(f.opened()).toHaveLength(1);
    await f.shell.locator('.workspace-shell-empty').getByRole('button', { name: '新建终端' }).click();
    await expect(f.tab(2)).toHaveAttribute('aria-selected', 'true');
    await expect(f.status).toHaveText('已连接');
  } finally {
    await f.close();
  }
});
