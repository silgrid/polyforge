// carries: apps/client/src/renderer/NativeHostUpdateCard.tsx, apps/client/src/renderer/native-host-update-card.css
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import { build } from 'vite';

const entry = 'test/native-host-update-card-fixture.html';
const releases = 'https://github.com/silgrid/polyforge/releases';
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

const name = '原生主机：发现新版本';

test('light card follows the reference hierarchy and stays inset at the lower left', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 446, height: 306 });
  await page.goto(`${url}?show`);
  const card = page.getByRole('region', { name });
  const title = card.getByRole('heading', { name: '发现新版本' });
  const body = card.getByText('版本 0.121.0 已可更新，重启后生效。', { exact: true });
  const notes = card.getByRole('link', { name: '查看更新日志' });
  const later = card.getByRole('button', { name: '稍后' });
  const update = card.getByRole('button', { name: '更新并重启' });
  await expect(card).toBeVisible();
  await expect(notes).toHaveAttribute('href', releases);
  await expect(notes).toHaveAttribute('target', '_blank');
  await expect(notes).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(card).toHaveCSS('border-radius', '16px');
  await expect(card).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(card).toHaveCSS('border-color', 'rgb(221, 221, 223)');
  await expect(card).not.toHaveCSS('box-shadow', 'none');
  await expect(title).toHaveCSS('font-weight', '700');
  await expect(body).toHaveCSS('color', 'rgb(97, 97, 105)');
  await expect(notes).toHaveCSS('color', 'rgb(36, 91, 206)');
  await expect(later).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(update).toHaveCSS('background-color', 'rgb(36, 36, 40)');
  await expect(update).toHaveCSS('color', 'rgb(255, 255, 255)');
  const [c, t, b, n, l, u] = await Promise.all([card, title, body, notes, later, update].map(el => el.boundingBox()));
  expect(c!.x).toBeCloseTo(10, -1);
  expect(c!.x + c!.width).toBeCloseTo(441, -1);
  expect(c!.y).toBeCloseTo(18, -1);
  expect(c!.y + c!.height).toBeCloseTo(293, -1);
  expect(t!.x).toBeCloseTo(36, -1);
  expect(t!.x - c!.x).toBeCloseTo(25, 0);
  expect(t!.y - c!.y).toBeCloseTo(25, 0);
  await expect(title).toHaveCSS('font-size', '28px');
  for (const element of [body, notes, later, update]) await expect(element).toHaveCSS('font-size', '24px');
  await expect(update).toHaveCSS('border-radius', '16px');
  expect(u!.x).toBeCloseTo(247, -1);
  expect(u!.y).toBeCloseTo(220, -1);
  expect(u!.width).toBeCloseTo(169, -1);
  expect(u!.height).toBeCloseTo(57, -1);
  expect([b!.x, n!.x]).toEqual([t!.x, t!.x]);
  expect(b!.height).toBe(2 * parseFloat(await body.evaluate(el => getComputedStyle(el).lineHeight)));
  expect(b!.y).toBeGreaterThan(t!.y + t!.height);
  expect(n!.y).toBeGreaterThan(b!.y + b!.height);
  expect(l!.y).toBeGreaterThan(n!.y + n!.height);
  expect(l!.y).toBeCloseTo(u!.y, 0);
  expect(u!.x).toBeGreaterThan(l!.x + l!.width);
  expect(c!.x + c!.width - u!.x - u!.width).toBeCloseTo(25, 0);
  await page.screenshot({ path: testInfo.outputPath('light-reference-crop.png'), style: 'main { visibility: hidden }' });
});

test('a long dev build fits a narrow dark window; only a real channel with notes gets a link', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 260, height: 340 });
  await page.goto(`${url}?show&candidate=dev&theme=dark`);
  const card = page.getByRole('region', { name });
  const description = card.getByText(/0\.1234567890.*20261211T0930.*重启后生效/);
  await expect(description).toBeVisible();
  await expect(card.getByText('来源：本地构建')).toBeVisible();
  await expect(card.getByRole('link')).toHaveCount(0);
  await expect(card).toHaveCSS('background-color', 'rgb(26, 26, 28)');
  await expect(card.getByRole('heading')).toHaveCSS('color', 'rgb(232, 232, 235)');
  await expect(card.getByRole('heading')).toHaveCSS('font-size', '22px');
  await expect(description).toHaveCSS('font-size', '16px');
  const wrapping = await description.evaluate(el => ({ lines: el.clientHeight / parseFloat(getComputedStyle(el).lineHeight),
    content: el.scrollWidth, width: el.clientWidth }));
  expect(wrapping.lines).toBeGreaterThan(2);
  expect(wrapping.content).toBe(wrapping.width);
  const bounds = (await card.boundingBox())!;
  expect(bounds.x + bounds.width).toBeLessThan(260);
  expect(bounds.y).toBeGreaterThan(0);
  expect(await card.evaluate(el => el.scrollHeight === el.clientHeight && el.scrollWidth === el.clientWidth)).toBe(true);
  const later = (await card.getByRole('button', { name: '稍后' }).boundingBox())!;
  const update = (await card.getByRole('button', { name: '更新并重启' }).boundingBox())!;
  expect(update.height).toBeGreaterThanOrEqual(40);
  expect(later.y).toBeCloseTo(update.y, 0);
  expect(update.x + update.width).toBeLessThan(bounds.x + bounds.width);
  expect(update.y + update.height).toBeLessThan(bounds.y + bounds.height);
  await page.screenshot({ path: testInfo.outputPath('dark-narrow-dev.png'), style: 'main { visibility: hidden }' });
  await page.goto(`${url}?show&candidate=rc`);
  await expect(card.getByText(/版本 0\.3\.0-rc\.5 /)).toBeVisible();
  await expect(card.getByText('来源：rc 频道')).toBeVisible();
  await expect(card.getByRole('link')).toHaveCount(0);
});

test('no candidate is quiet; arrival does not steal focus or block outside work; Later only dismisses', async ({ page }) => {
  await page.goto(url);
  const card = page.getByRole('region', { name });
  const show = page.getByRole('button', { name: '显示' });
  const outside = page.getByRole('button', { name: '卡片外', exact: true });
  const updates = page.getByLabel('升级调用次数');
  await expect(show).toBeVisible();
  await expect(card).toHaveCount(0);
  await show.focus();
  await page.keyboard.press('Enter');
  await expect(card).toBeVisible();
  await expect(show).toBeFocused();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('[inert], [aria-modal="true"]')).toHaveCount(0);
  await expect(updates).toHaveText('0');
  await outside.click();
  await expect(page.getByLabel('卡片外操作次数')).toHaveText('1');
  await expect(card).toBeVisible();
  await page.keyboard.press('Tab');
  const notes = card.getByRole('link', { name: '查看更新日志' });
  await expect(notes).toBeFocused();
  await expect(notes).toHaveCSS('outline-style', 'solid');
  await page.keyboard.press('Tab');
  const later = card.getByRole('button', { name: '稍后' });
  await expect(later).toBeFocused();
  await expect(later).toHaveCSS('outline-width', '2px');
  await page.keyboard.press('Enter');
  await expect(card).toHaveCount(0);
  await expect(updates).toHaveText('0');
});

test('the primary runs only on activation and once while pending; failure does not auto-retry', async ({ page }) => {
  await page.goto(`${url}?show`);
  const card = page.getByRole('region', { name });
  const update = card.getByRole('button', { name: '更新并重启' });
  const updates = page.getByLabel('升级调用次数');
  await expect(update).toBeEnabled();
  await update.hover();
  await expect(updates).toHaveText('0');
  await update.click();
  await expect(update).toBeDisabled();
  await expect(card.getByRole('button', { name: '稍后' })).toBeDisabled();
  await update.dispatchEvent('click');
  await page.keyboard.press('Enter');
  await expect(updates).toHaveText('1');
  await page.getByText('模拟拒绝', { exact: true }).dispatchEvent('click');
  await expect(card.getByRole('status')).toHaveText('未能确认启动升级，请先查看主机状态。');
  await expect(update).toBeEnabled();
  await expect(updates).toHaveText('1');
  await expect(update).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(update).toBeFocused();
  await expect(update).toHaveCSS('outline-style', 'solid');
  await page.keyboard.press('Space');
  await expect(updates).toHaveText('2');
  await page.getByText('模拟接受', { exact: true }).dispatchEvent('click');
  await expect(card).toHaveCount(0);
  await expect(updates).toHaveText('2');
});
