// carries: apps/desktop/src/renderer/HistoryImages.tsx, apps/desktop/src/renderer/history-images.ts, apps/desktop/src/renderer/history-images.css, apps/desktop/src/renderer/SessionMessage.tsx, apps/desktop/src/renderer/SessionTools.tsx
// The history's pictures in the Android app, once per phone width (playwright.config.ts phone-*): a sent message's
// picture and a tool result's open whole across the width on a tap, the app's back closes them; a row an older host
// wrote keeps 「[图片]」. Screenshots go to PF_HISTIMG_SHOTS when it is set (lanes/D29/HISTIMG/shots).
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { resetWithImages, routeImageHistory } from './history-images-fixture.ts';
import { imageBox } from './image-zoom-fixture.ts';

declare global {
  interface Window { __pfBack?: () => boolean }
}

const shots = process.env.PF_HISTIMG_SHOTS;

async function shoot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}-${page.viewportSize()!.width}.png`) });
}

test('in the Android app the history\'s pictures open on a tap across the width and close on back; an older row keeps its marker',
  async ({ page, request }) => {
    await resetWithImages(request);
    await page.addInitScript(() => {
      Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({
        platform: 'android', version: '0.1.0-test',
        onBack(listener: () => boolean) {
          window.__pfBack = listener;
          return () => { if (window.__pfBack === listener) window.__pfBack = undefined; };
        },
      }) });
    });
    await routeImageHistory(page);
    await page.goto('/');
    await page.getByRole('button', { name: '设置主机', exact: true }).click();
    await page.getByLabel('主机密码').fill('fixture-secret');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await page.getByRole('button', { name: '会话导航', exact: true }).click();
    await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'Pi 历史' }).click();
    const thread = page.getByRole('region', { name: '会话历史' });
    const viewport = page.viewportSize()!;

    await expect(thread.locator('article.session-message[data-role="user"]').filter({ hasText: '旧主机记下的图' })
      .locator('.session-message-text')).toHaveText('旧主机记下的图\n[图片]');
    const sent = thread.getByRole('list', { name: '消息图片' }).getByRole('button', { name: '放大查看：消息图片 1', exact: true });
    await expect.poll(() => sent.locator('img').evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(800);
    // The thumbnail stays inside the screen, its trigger as wide as the picture (no box beside it).
    const thumb = (await sent.boundingBox())!;
    expect(thumb.x).toBeGreaterThanOrEqual(0);
    expect(thumb.x + thumb.width).toBeLessThanOrEqual(viewport.width);
    expect(thumb.width).toBeCloseTo((await sent.locator('img').boundingBox())!.width, 0);
    await shoot(page, 'mobile-history');
    await sent.tap();
    const dialog = page.getByRole('dialog', { name: '图片预览：消息图片 1' });
    await expect(dialog).toBeVisible();
    const fit = await imageBox(dialog);
    expect(fit.width).toBeCloseTo(viewport.width - 32, 0);
    expect(fit.height).toBeCloseTo((viewport.width - 32) * 500 / 800, 0);
    // This app has no saveFile (before dev.30): no 「保存」, nor the browser's 「下载」.
    for (const name of ['保存', '下载']) await expect(dialog.getByRole('button', { name, exact: true })).toHaveCount(0);
    await shoot(page, 'mobile-sent-zoom');
    expect(await page.evaluate(() => window.__pfBack!())).toBe(true);
    await expect(dialog).toBeHidden();

    await thread.locator('.session-process-toggle').last().tap();
    const card = thread.locator('details.session-tool[data-tool-key="c0ffee00-0000-4000-8000-0000000000a1"]');
    await card.locator('summary').tap();
    const shot = card.getByRole('list', { name: '工具结果图片' }).getByRole('button', { name: '放大查看：工具结果图片 1', exact: true });
    await expect.poll(() => shot.locator('img').evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(600);
    await shot.tap();
    const toolDialog = page.getByRole('dialog', { name: '图片预览：工具结果图片 1' });
    await expect(toolDialog).toBeVisible();
    expect((await imageBox(toolDialog)).width).toBeCloseTo(Math.min(600, viewport.width - 32), 0);
    await shoot(page, 'mobile-tool-zoom');
    expect(await page.evaluate(() => window.__pfBack!())).toBe(true);
    await expect(toolDialog).toBeHidden();
    await expect(thread).toBeVisible();
  });
