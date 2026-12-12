// carries: apps/desktop/src/renderer/ImageZoom.tsx, apps/desktop/src/renderer/image-zoom.ts, apps/desktop/src/renderer/image-zoom.css, apps/desktop/src/renderer/SafeSessionMarkdown.tsx, apps/desktop/src/renderer/mobile-shell.ts, apps/desktop/src/renderer/save-file.ts
// A reply's image zooms in the Android app, once per phone width (playwright.config.ts phone-*), with real touches
// (Chromium's touch events through CDP, which the page reads as pointer events): a tap opens it whole across the
// width, a double tap zooms and goes back, one finger pans, two fingers pinch around their midpoint, a tap beside it
// and the app's back close it. The app opens no window of the image's own, so 「打开原图」 stays out; 「保存」 hands the
// image to the app's saveFile (dev.30 M-NAV, M-BRIDGE's save-file.ts) and shows only where the app offers it. Screenshots
// go to PF_IMGZOOM_SHOTS when it is set (lanes/D29/IMGZOOM/shots).
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { CDPSession, Locator, Page } from '@playwright/test';
import { fraction, imageBox, routeReply, tiledPng } from './image-zoom-fixture.ts';

declare global {
  interface Window { __pfBack?: () => boolean }
}

const shots = process.env.PF_IMGZOOM_SHOTS;
const photo = tiledPng(1600, 1000);
type Point = { x: number; y: number };

async function shoot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}-${page.viewportSize()!.width}.png`) });
}

/** Fingers on the screen: `points` held down (none lifts them all). */
function fingers(cdp: CDPSession) {
  return (type: 'touchStart' | 'touchMove' | 'touchEnd', points: Point[]) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map((point, id) => ({ ...point, id })) });
}

/** A finger from `from` to `to` in `steps` moves. */
async function swipe(touch: ReturnType<typeof fingers>, from: Point, to: Point, steps = 5) {
  await touch('touchStart', [from]);
  for (let step = 1; step <= steps; step++) {
    await touch('touchMove', [{ x: from.x + (to.x - from.x) * step / steps, y: from.y + (to.y - from.y) * step / steps }]);
  }
  await touch('touchEnd', []);
}

const centreOf = (box: { x: number; y: number; width: number; height: number }) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
const width = async (dialog: Locator) => (await imageBox(dialog)).width;

test('in the Android app a reply\'s image opens on a tap; double tap, one finger and two fingers zoom and pan; tap beside and back close',
  async ({ page, request }) => {
    expect((await request.post('/__fixture/reset')).ok()).toBe(true);
    await page.addInitScript(() => {
      Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({
        platform: 'android', version: '0.1.0-test',
        onBack(listener: () => boolean) {
          window.__pfBack = listener;
          return () => { if (window.__pfBack === listener) window.__pfBack = undefined; };
        },
      }) });
    });
    await routeReply(page, `结果如下：\n\n![图表](data:image/png;base64,${photo.toString('base64')})`);
    await page.goto('/');
    await page.getByRole('button', { name: '设置主机', exact: true }).click();
    await page.getByLabel('主机密码').fill('fixture-secret');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await page.getByRole('button', { name: '会话导航', exact: true }).click();
    await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'Pi 历史' }).click();
    const trigger = page.getByRole('region', { name: '会话历史' }).getByRole('button', { name: '放大查看：图表', exact: true });
    await trigger.tap();
    const dialog = page.getByRole('dialog', { name: '图片预览：图表' });
    await expect(dialog).toBeVisible();

    // Whole across the width, inside the 16 px margins; the close button a finger's size; no download in the app.
    const viewport = page.viewportSize()!;
    const fit = await imageBox(dialog);
    expect(fit.width).toBeCloseTo(viewport.width - 32, 0);
    expect(fit.height).toBeCloseTo((viewport.width - 32) * 1000 / 1600, 0);
    const close = dialog.getByRole('button', { name: '关闭', exact: true });
    expect((await close.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    // This app has no saveFile (before dev.30): nothing to save with, nor a window for the original.
    for (const name of ['保存', '下载', '打开原图']) await expect(dialog.getByRole('button', { name, exact: true })).toHaveCount(0);
    await shoot(page, 'mobile-open');

    const cdp = await page.context().newCDPSession(page);
    const touch = fingers(cdp);
    // A double tap zooms to the image's own pixels around the finger, the next one back to the fit.
    const centre = centreOf(fit);
    await page.touchscreen.tap(centre.x, centre.y);
    await page.touchscreen.tap(centre.x, centre.y);
    await expect.poll(() => width(dialog)).toBeCloseTo(1600, 0);
    // One finger pans by its distance.
    const own = await imageBox(dialog);
    await swipe(touch, centre, { x: centre.x - 60, y: centre.y - 40 });
    const panned = await imageBox(dialog);
    expect(panned.x - own.x).toBeCloseTo(-60, 0);
    expect(panned.y - own.y).toBeCloseTo(-40, 0);
    await page.touchscreen.tap(centre.x, centre.y);
    await page.touchscreen.tap(centre.x, centre.y);
    await expect.poll(() => width(dialog)).toBeCloseTo(fit.width, 0);

    // Two fingers spread to twice their distance: twice the size, the point between them staying between them.
    const [left, right] = [{ x: centre.x - 40, y: centre.y }, { x: centre.x + 40, y: centre.y }];
    await touch('touchStart', [left, right]);
    for (let step = 1; step <= 4; step++) {
      await touch('touchMove', [{ x: left.x - 10 * step, y: left.y }, { x: right.x + 10 * step, y: right.y }]);
    }
    await touch('touchEnd', []);
    const pinched = await imageBox(dialog);
    expect(pinched.width / fit.width).toBeCloseTo(2, 1);
    expect(fraction(pinched, centre).x).toBeCloseTo(0.5, 2);
    expect(fraction(pinched, centre).y).toBeCloseTo(0.5, 2);
    await expect(dialog).toBeVisible();
    await shoot(page, 'mobile-pinched');

    // A tap beside the image closes, focus back on it.
    await page.touchscreen.tap(8, viewport.height - 8);
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
    // The app's back closes it too, before anything else.
    await trigger.tap();
    await expect(dialog).toBeVisible();
    expect(await page.evaluate(() => window.__pfBack!())).toBe(true);
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('region', { name: '会话历史' })).toBeVisible();
  });

test('in a phone app that saves files the image offers 「保存」, a finger\'s size, which hands it to the app; still no 「打开原图」',
  async ({ page, request }) => {
    expect((await request.post('/__fixture/reset')).ok()).toBe(true);
    await page.addInitScript(() => {
      const saves: unknown[] = [];
      (window as unknown as { __saves: unknown[] }).__saves = saves;
      Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({
        platform: 'android', version: '0.3.0-test',
        onBack(listener: () => boolean) {
          window.__pfBack = listener;
          return () => { if (window.__pfBack === listener) window.__pfBack = undefined; };
        },
        async saveFile(source: { bytes?: Blob }, name: string, mime: string) {
          saves.push({ type: source.bytes?.type, size: source.bytes?.size, name, mime });
          return { ok: true };
        },
      }) });
    });
    let downloads = 0;
    page.on('download', () => { downloads++; });
    await routeReply(page, `结果如下：\n\n![图表](data:image/png;base64,${photo.toString('base64')})`);
    await page.goto('/');
    await page.getByRole('button', { name: '设置主机', exact: true }).click();
    await page.getByLabel('主机密码').fill('fixture-secret');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await page.getByRole('button', { name: '会话导航', exact: true }).click();
    await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'Pi 历史' }).click();
    await page.getByRole('region', { name: '会话历史' }).getByRole('button', { name: '放大查看：图表', exact: true }).tap();
    const dialog = page.getByRole('dialog', { name: '图片预览：图表' });
    const save = dialog.getByRole('button', { name: '保存', exact: true });
    await expect(save).toBeVisible();
    await expect(save).toHaveAttribute('title', '保存图片');
    const box = (await save.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
    await expect(dialog.getByRole('button', { name: '打开原图', exact: true })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '下载', exact: true })).toHaveCount(0);
    await shoot(page, 'mobile-save');
    // The app saves it (save-file.ts): its bytes, name and type go to saveFile, nothing to the browser's downloads.
    await save.tap();
    const saves = () => page.evaluate(() => (window as unknown as { __saves: unknown[] }).__saves);
    await expect.poll(saves).toEqual([{ type: 'image/png', size: photo.length, name: '图表.png', mime: 'image/png' }]);
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    expect(downloads).toBe(0);
  });
