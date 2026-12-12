// carries: apps/desktop/src/renderer/HistoryImages.tsx, apps/desktop/src/renderer/history-images.ts, apps/desktop/src/renderer/history-images.css, apps/desktop/src/renderer/SessionMessage.tsx, apps/desktop/src/renderer/SessionTools.tsx, packages/contract/src/wire/client/wire.ts, packages/contract/src/wire/client/contract.ts
// The history's pictures (owner 2026-12-04), on a desktop at 1280: an image sent with a message shows in the history
// after a reload and zooms (ImageZoom.tsx); a tool result's picture shows in its card and zooms; a row an older host
// wrote keeps 「[图片]」, and an image left out over a limit says why. Screenshots go to PF_HISTIMG_SHOTS when it is set
// (lanes/D29/HISTIMG/shots).
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { resetWithImages, routeImageHistory, sentPhoto } from './history-images-fixture.ts';
import { imageBox } from './image-zoom-fixture.ts';

const shots = process.env.PF_HISTIMG_SHOTS;
test.use({ viewport: { width: 1280, height: 800 } });

async function shoot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}-${page.viewportSize()!.width}.png`) });
}

const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });

async function openPi(page: Page) {
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密码').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
}

/** The picture behind `trigger` has loaded at its own width. */
async function expectLoaded(trigger: Locator, width: number) {
  const image = trigger.locator('img');
  await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(width);
}

/** Opens the zoom from `trigger`: the whole picture in the window, then closes it by Esc, focus back on the picture. */
async function zoom(page: Page, trigger: Locator, label: string, natural: { width: number; height: number }) {
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: `图片预览：${label}` });
  await expect(dialog).toBeVisible();
  const box = await imageBox(dialog);
  // The stage's frame (image-zoom.css): 16 px at the sides, 64 px over it for the toolbar, 16 px under it.
  const { width, height } = page.viewportSize()!;
  const scale = Math.min(1, (width - 32) / natural.width, (height - 80) / natural.height);
  expect(box.width).toBeCloseTo(natural.width * scale, 0);
  expect(box.height).toBeCloseTo(natural.height * scale, 0);
  return dialog;
}

test('an image sent with a message shows in the history after a reload, and zooms and saves as the image it was', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  await openPi(page);
  await page.locator('.session-attachments input[type=file]').setInputFiles({ name: 'diagram.png', mimeType: 'image/png', buffer: sentPhoto });
  await page.getByRole('textbox', { name: '消息' }).fill('看这张图');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  // The host's message names the kept picture: it shows while the turn runs.
  const sent = thread(page).getByRole('list', { name: '消息图片' }).last();
  await expect(sent.getByRole('button', { name: '放大查看：消息图片 1', exact: true })).toBeVisible();
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);

  await page.reload();
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  const prompt = thread(page).locator('article.session-message[data-role="user"]').filter({ hasText: '看这张图' });
  await expect(prompt.locator('.session-message-text')).toHaveText('看这张图');
  // The text has no marker: the picture itself stands for it.
  await expect(prompt).not.toContainText('[图片]');
  const trigger = prompt.getByRole('list', { name: '消息图片' }).getByRole('button', { name: '放大查看：消息图片 1', exact: true });
  await expectLoaded(trigger, 800);
  // A thumbnail, on the prompt's side.
  const thumb = (await trigger.boundingBox())!;
  const block = (await prompt.boundingBox())!;
  expect(thumb.height).toBeLessThanOrEqual(162);
  expect(Math.abs(thumb.x + thumb.width - (block.x + block.width))).toBeLessThanOrEqual(1);
  await shoot(page, 'desktop-sent');
  const dialog = await zoom(page, trigger, '消息图片 1', { width: 800, height: 500 });
  await shoot(page, 'desktop-sent-zoom');
  const started = page.waitForEvent('download');
  await dialog.getByRole('button', { name: '下载', exact: true }).click();
  const file = await started;
  expect(file.suggestedFilename()).toMatch(/^图片-[0-9a-f]{8}\.png$/);
  expect(readFileSync((await file.path())!).equals(sentPhoto)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});

test('a tool result\'s picture shows in its card and zooms; an older row keeps its marker and a left-out one says why', async ({ page, request }) => {
  await resetWithImages(request);
  await routeImageHistory(page);
  await openPi(page);
  // The row an older host wrote: its marker, no picture.
  const old = thread(page).locator('article.session-message[data-role="user"]').filter({ hasText: '旧主机记下的图' });
  await expect(old.locator('.session-message-text')).toHaveText('旧主机记下的图\n[图片]');
  await expect(old.getByRole('list', { name: '消息图片' })).toHaveCount(0);
  // A kept one beside one left out over the 5 MiB limit.
  const prompt = thread(page).locator('article.session-message[data-role="user"]').filter({ hasText: '看这张图' });
  const list = prompt.getByRole('list', { name: '消息图片' });
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await expect(list.getByRole('listitem').nth(1)).toHaveText('图片未保存：超过单张 5 MB');
  await expectLoaded(list.getByRole('button', { name: '放大查看：消息图片 1', exact: true }), 800);

  await thread(page).locator('.session-process-toggle').last().click();
  const card = thread(page).locator('details.session-tool[data-tool-key="c0ffee00-0000-4000-8000-0000000000a1"]');
  await card.locator('summary').click();
  const trigger = card.getByRole('list', { name: '工具结果图片' }).getByRole('button', { name: '放大查看：工具结果图片 1', exact: true });
  await expectLoaded(trigger, 600);
  expect((await trigger.boundingBox())!.width).toBeCloseTo((await trigger.locator('img').boundingBox())!.width, 0);
  await trigger.scrollIntoViewIfNeeded();
  await shoot(page, 'desktop-tool');
  const dialog = await zoom(page, trigger, '工具结果图片 1', { width: 600, height: 400 });
  await shoot(page, 'desktop-tool-zoom');
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  // An image the host no longer has (its session moved, say) falls back to the marker.
  await page.route(/\/images\//, route => route.fulfill({ status: 404, json: { error: 'Image not found.' } }));
  await page.reload();
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  const gone = thread(page).locator('article.session-message[data-role="user"]').filter({ hasText: '看这张图' })
    .getByRole('list', { name: '消息图片' }).getByRole('listitem').first();
  await expect(gone).toHaveText('[图片]');
});
