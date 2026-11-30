// carries: v0.3.0/client/src/renderer/WorkspaceShell.tsx v0.3.0/client/src/renderer/workspace-shell.css v0.3.0/workstation/service/workspace-shell.ts
import { expect, test } from '@playwright/test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { fixturePassword, serveWorkspaceShellFixture } from '../../workstation/service/test/fixtures/workspace-shell.ts';

const supported = process.platform === 'linux' && existsSync('/usr/bin/python3') && existsSync('/bin/bash');
const fixtureHtml = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><div id="root"></div>' +
  '<script type="module" src="/test/workspace-shell-fixture.tsx"></script></html>';

test('Shell opens a real PTY on demand and closes it when the selected session or panel changes', async ({ page }) => {
  test.skip(!supported, 'Requires the Linux PTY runtime.');
  const root = await mkdtemp(join(tmpdir(), 'workspace-shell-browser-'));
  const first = join(root, 'fixture-one');
  const second = join(root, 'fixture-two');
  let vite: Awaited<ReturnType<typeof createServer>> | undefined;
  let server: Awaited<ReturnType<typeof serveWorkspaceShellFixture>> | undefined;
  try {
    await Promise.all([mkdir(first), mkdir(second)]);
    vite = await createServer({ configFile: false, server: { middlewareMode: true, ws: false, watch: null } });
    const frontend = vite;
    server = await serveWorkspaceShellFixture(root, root, new Map([['one', first], ['two', second]]), (req, res) => {
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(fixtureHtml);
      } else frontend.middlewares(req, res);
    });
    const routes: string[] = [];
    const payloads: object[] = [];
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (!/\/shell$/.test(path)) return;
      routes.push(path);
      payloads.push(request.postDataJSON());
    });
    const ids = Object.fromEntries(server.ids);
    const firstPath = `/api/sessions/${ids.one}/shell`;
    const secondPath = `/api/sessions/${ids.two}/shell`;
    await page.addInitScript(sessions => Object.assign(window, { shellFixtureIds: sessions }), ids);
    await page.goto(server.origin);
    const login = await page.evaluate(async password => {
      const response = await fetch('/api/web-auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
      return response.status;
    }, fixturePassword);
    expect(login).toBe(200);
    await expect(page.getByRole('complementary', { name: 'Shell' })).toBeVisible();
    await expect(page.getByText('命令以工作站系统账户的权限运行', { exact: false })).toBeVisible();
    await expect(page.locator('.xterm')).toHaveCount(0);
    expect(routes).toEqual([]);
    await page.getByRole('button', { name: '启动终端' }).click();
    await expect(page.getByRole('status')).toHaveText('已连接');
    await expect(page.locator('.xterm-accessibility')).toContainText('fixture-one');
    expect(routes).toEqual([firstPath]);
    expect(Object.keys(payloads[0]).sort()).toEqual(['cols', 'rows']);
    async function command(text: string) {
      await page.locator('.xterm-helper-textarea').focus();
      await page.keyboard.type(text);
      await page.keyboard.press('Enter');
    }
    await command("printf 'FIXTURE_%s\\n' COMPLETE");
    await expect(page.locator('.xterm-accessibility')).toContainText('FIXTURE_COMPLETE');
    // The job prints the marker once it owns the terminal; a Bash builtin's output can precede that hand-off.
    await command("sh -c 'printf \"SLEEP_%s\\n\" ON; exec sleep 30'");
    await expect(page.locator('.xterm-accessibility')).toContainText('SLEEP_ON');
    await page.keyboard.press('Control+c');
    await command("printf 'INTERRUPT_%s\\n' OK");
    await expect(page.locator('.xterm-accessibility')).toContainText('INTERRUPT_OK');
    const firstClosed = page.waitForEvent('requestfailed', request => new URL(request.url()).pathname === firstPath);
    await page.getByRole('button', { name: '会话二' }).click();
    await firstClosed;
    await expect(page.locator('.xterm')).toHaveCount(0);
    await page.getByRole('button', { name: '启动终端' }).click();
    await expect(page.getByRole('status')).toHaveText('已连接');
    await expect(page.locator('.xterm-accessibility')).toContainText('fixture-two');
    await expect(page.locator('.xterm-accessibility')).not.toContainText('FIXTURE_COMPLETE');
    await command('exit 7');
    await expect(page.getByRole('status')).toHaveText('终端已退出（7）。');
    await page.getByRole('button', { name: '重新启动' }).click();
    await expect(page.getByRole('status')).toHaveText('已连接');
    const secondClosed = page.waitForEvent('requestfailed', request => new URL(request.url()).pathname === secondPath);
    await page.getByRole('button', { name: '关闭 Shell 栏' }).click();
    await secondClosed;
    await expect(page.getByRole('complementary', { name: 'Shell' })).toHaveCount(0);
  } finally {
    await server?.close();
    await vite?.close();
    await rm(root, { recursive: true, force: true });
  }
});
