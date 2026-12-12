// carries: apps/desktop/src/renderer/NativeHostUpdateCard.tsx, apps/desktop/src/renderer/native-host-update-card.css
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import { build } from 'vite';

const entry = 'test/native-host-update-card-fixture.html';
let url: string;
let server: Server;

test.beforeAll(async () => {
  const result = await build({ configFile: false, logLevel: 'warn', build: {
    write: false, rollupOptions: { input: entry },
  } });
  if (Array.isArray(result) || !('output' in result)) throw new Error('Expected a single fixture build');
  const files = new Map(result.output.map(file => [`/${file.fileName}`, file.type === 'chunk' ? file.code : file.source]));
  const mime: Record<string, string> = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', woff2: 'font/woff2' };
  server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0];
    const file = files.get(path);
    res.writeHead(file === undefined ? 404 : 200, { 'Content-Type': mime[path.split('.').at(-1)!] ?? 'application/octet-stream' });
    res.end(file);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/${entry}`;
});
test.afterAll(async () => {
  if (!server?.listening) return;
  await new Promise<void>(resolve => server.close(() => resolve()));
});

test.beforeEach(async ({ context }) => {
  const origin = new URL(url).origin;
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
});

test('the card offers the prepared version, and a click shows the upgrade progress with the verification countdown', async ({ page }) => {
  await page.goto(url);
  const card = page.getByRole('region', { name: '主机有新版本' });
  await expect(card.getByText('主机有新版本 0.3.0-rc.6（rc 频道），点击更新。', { exact: true })).toBeVisible();
  await card.getByRole('button', { name: '更新' }).click();
  await expect(page.getByLabel('升级调用次数')).toHaveText('1');
  const running = page.getByRole('region', { name: '主机更新' });
  await expect(running.getByRole('status')).toHaveText('验证中，还剩 3 秒');
  await expect(running.getByRole('progressbar', { name: '主机更新进度' })).toHaveAttribute('aria-valuenow', String(10 / 11));
});
