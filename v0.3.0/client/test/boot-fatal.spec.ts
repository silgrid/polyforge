// carries: v0.3.0/client/src/renderer/boot-guard.js, v0.3.0/client/src/renderer/boot-status.tsx, v0.3.0/client/src/renderer/main.tsx, v0.3.0/client/src/renderer/index.html, v0.3.0/client/scripts/vite-boot-guard.mjs, v0.3.0/client/vite.web.config.ts, v0.3.0/client/test/serve-fixture.mjs, v0.3.0/client/test/boot-marker.mjs
// The host page's fatal-start marker (README「页面启动标记」): a normal start is ready and never fatal; each way the page
// can fail to start sets data-pf-fatal=<code>, window.__pfFatal and the 「页面无法启动」 screen, once.
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';
import { bootGuard } from '../scripts/vite-boot-guard.mjs';
import { readBoot, waitForBoot } from './boot-marker.mjs';

const screen = (page: Page) => page.getByRole('alert').filter({ hasText: 'Polyforge 页面无法启动' });
const bundle = /\/assets\/index-[\w-]+\.js$/;

test('a normal start marks the page ready and never fatal, and later errors do not make it fatal', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/');
  expect(await waitForBoot(page)).toEqual({ boot: 'ready', fatal: null, detail: null });
  await expect(page.getByRole('button', { name: '设置主机', exact: true })).toBeVisible();
  // An error or a rejection after the first screen is a bug of one feature, not a page that did not start.
  await page.evaluate(() => {
    setTimeout(() => { throw new Error('late failure'); });
    void Promise.reject(new Error('late rejection'));
  });
  await expect.poll(() => errors.length).toBe(2);
  expect(await readBoot(page)).toEqual({ boot: 'ready', fatal: null, detail: null });
  await expect(screen(page)).toHaveCount(0);
  // A reload starts the same way.
  await page.reload();
  expect(await waitForBoot(page)).toEqual({ boot: 'ready', fatal: null, detail: null });
});

test('a bundle that does not load: asset-load, with the address and a reload button', async ({ page }) => {
  await page.route(bundle, route => route.abort());
  await page.goto('/');
  const state = await waitForBoot(page);
  expect(state).toMatchObject({ boot: 'fatal', fatal: 'asset-load', detail: { code: 'asset-load' } });
  expect(state.detail!.message).toMatch(/^无法加载 http:\/\/127\.0\.0\.1:\d+\/assets\/index-[\w-]+\.js$/);
  expect(Date.parse(state.detail!.at)).not.toBeNaN();
  await expect(screen(page)).toBeVisible();
  await expect(screen(page)).toContainText('asset-load');
  await expect(page.locator('#root')).toBeHidden();
  // 「重新加载」 loads the page again: with the bundle back it starts.
  await page.unroute(bundle);
  await screen(page).getByRole('button', { name: '重新加载', exact: true }).click();
  expect(await waitForBoot(page)).toEqual({ boot: 'ready', fatal: null, detail: null });
  await expect(screen(page)).toHaveCount(0);
});

test('a stylesheet that does not load: asset-load', async ({ page }) => {
  await page.route(/\/assets\/index-[\w-]+\.css$/, route => route.fulfill({ status: 404, body: 'gone' }));
  await page.goto('/');
  const state = await waitForBoot(page);
  expect(state).toMatchObject({ boot: 'fatal', fatal: 'asset-load' });
  expect(state.detail!.message).toMatch(/\/assets\/index-[\w-]+\.css$/);
  await expect(screen(page)).toBeVisible();
});

test('an uncaught error while the bundle starts: boot-error with its message', async ({ page }) => {
  await page.route(bundle, route => route.fulfill({ contentType: 'text/javascript', body: 'throw new Error("启动失败的模块");' }));
  await page.goto('/');
  expect(await waitForBoot(page)).toMatchObject({ boot: 'fatal', fatal: 'boot-error', detail: { code: 'boot-error', message: '启动失败的模块' } });
  await expect(screen(page)).toContainText('启动失败的模块');
});

test('an unhandled rejection while the bundle starts: boot-error', async ({ page }) => {
  await page.route(bundle, route => route.fulfill({ contentType: 'text/javascript', body: 'Promise.reject(new Error("启动被拒绝"));' }));
  await page.goto('/');
  expect(await waitForBoot(page)).toMatchObject({ boot: 'fatal', fatal: 'boot-error', detail: { message: '启动被拒绝' } });
  await expect(screen(page)).toBeVisible();
});

test('the first fatal wins: a second failure does not replace the marker or add a screen', async ({ page }) => {
  await page.route(bundle, route => route.fulfill({ contentType: 'text/javascript',
    body: 'setTimeout(() => { throw new Error("第二个"); }); throw new Error("第一个");' }));
  await page.goto('/');
  expect(await waitForBoot(page)).toMatchObject({ fatal: 'boot-error', detail: { message: '第一个' } });
  await page.waitForTimeout(100);
  expect(await readBoot(page)).toMatchObject({ fatal: 'boot-error', detail: { message: '第一个' } });
  await expect(screen(page)).toHaveCount(1);
});

test('a render error that empties the page: render, through main.tsx and the real index.html', async ({ page }, testInfo) => {
  // The page's own index.html and main.tsx on a Vite dev server, with App.tsx swapped for a component that throws while
  // rendering: the error boundary in main.tsx reports it.
  const root = resolve('src/renderer');
  const throwing = resolve('test/boot-fatal-app.tsx');
  const vite = await createServer({
    configFile: false, root, cacheDir: join(testInfo.project.outputDir, 'boot-fatal-vite-cache'), logLevel: 'warn',
    optimizeDeps: { entries: [join(root, 'main.tsx')] },
    server: { middlewareMode: true, ws: false, watch: null }, appType: 'spa',
    plugins: [react(), bootGuard(), { name: 'throwing-app', enforce: 'pre',
      resolveId: (id, importer) => id === './App.tsx' && importer?.endsWith('/main.tsx') ? throwing : undefined }],
  });
  const server = createHttpServer(vite.middlewares).listen(0, '127.0.0.1');
  await new Promise(listening => server.once('listening', listening));
  try {
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    const state = await waitForBoot(page);
    expect(state).toMatchObject({ boot: 'fatal', fatal: 'render', detail: { code: 'render', message: '渲染时出错的组件' } });
    await expect(screen(page)).toBeVisible();
  } finally {
    server.closeAllConnections();
    await new Promise(closed => server.close(closed));
    await vite.close();
  }
});
