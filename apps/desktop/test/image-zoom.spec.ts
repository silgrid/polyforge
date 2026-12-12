// carries: apps/desktop/src/renderer/ImageZoom.tsx, apps/desktop/src/renderer/image-zoom.ts, apps/desktop/src/renderer/image-zoom.css, apps/desktop/src/renderer/SessionAttachments.tsx, apps/desktop/src/renderer/session-attachments.css, apps/desktop/src/renderer/SafeSessionMarkdown.tsx, apps/desktop/src/renderer/session-markdown.css, apps/desktop/src/renderer/SessionMessage.tsx
// A session image zooms (owner 2026-12-04), on a desktop at 1280 and 1440: a pasted image and a reply's pictures open
// whole in the window; the wheel zooms around the pointer, a double click switches fit and the image's own pixels, a
// drag pans without losing it; Esc, × and a click beside it close, focus back on the image; 「下载」 saves it under its
// name and 「打开原图」 opens it in a new window. Screenshots go to PF_IMGZOOM_SHOTS when it is set
// (lanes/D29/IMGZOOM/shots).
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { fraction, imageBox, routeReply, tiledPng } from './image-zoom-fixture.ts';

const shots = process.env.PF_IMGZOOM_SHOTS;
const photo = tiledPng(1600, 1000);
const small = tiledPng(400, 300);
/** The stage's padding (image-zoom.css): the frame the image fits into. */
const inset = { top: 64, side: 16, bottom: 16 };

async function shoot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}-${page.viewportSize()!.width}.png`) });
}

async function openSession(page: Page) {
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密码').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
}

/** The fit: whole in the frame, proportions kept, one side on the frame's, centred. */
async function expectFit(page: Page, dialog: Locator, natural: { width: number; height: number }) {
  const { width, height } = page.viewportSize()!;
  const frame = { width: width - 2 * inset.side, height: height - inset.top - inset.bottom };
  const scale = Math.min(1, frame.width / natural.width, frame.height / natural.height);
  const box = await imageBox(dialog);
  expect(box.width).toBeCloseTo(natural.width * scale, 0);
  expect(box.height).toBeCloseTo(natural.height * scale, 0);
  expect(box.x + box.width / 2).toBeCloseTo(width / 2, 0);
  expect(box.y + box.height / 2).toBeCloseTo(inset.top + frame.height / 2, 0);
  return box;
}

/** Saves through 「下载」: the suggested name and the bytes. */
async function download(page: Page, dialog: Locator) {
  const started = page.waitForEvent('download');
  await dialog.getByRole('button', { name: '下载', exact: true }).click();
  const file = await started;
  return { name: file.suggestedFilename(), bytes: readFileSync((await file.path())!) };
}

/** Opens through 「打开原图」: the new window's address and its image's own width. */
async function openOriginal(page: Page, dialog: Locator) {
  const opened = page.context().waitForEvent('page');
  await dialog.getByRole('button', { name: '打开原图', exact: true }).click();
  const original = await opened;
  await original.waitForLoadState();
  const width = await original.evaluate(() => document.images[0]?.naturalWidth);
  const url = original.url();
  await original.close();
  return { url, width };
}

for (const [width, height] of [[1280, 800], [1440, 900]]) {
  test.describe(`${width} wide`, () => {
    test.use({ viewport: { width, height } });

    test('a pasted image opens whole, zooms by the wheel and a double click, pans within bounds, saves, and closes three ways',
      async ({ page, request }) => {
        expect((await request.post('/__fixture/reset')).ok()).toBe(true);
        await openSession(page);
        await page.locator('.session-attachments input[type=file]').setInputFiles({ name: 'diagram.png', mimeType: 'image/png', buffer: photo });
        const trigger = page.getByRole('list', { name: '待发送附件' }).getByRole('button', { name: '放大查看：diagram.png', exact: true });
        // Keyboard: the image is a button in the tab order; Enter opens it, the close button takes focus.
        expect(await trigger.evaluate(element => (element as HTMLElement).tabIndex)).toBe(0);
        await trigger.focus();
        await page.keyboard.press('Enter');
        const dialog = page.getByRole('dialog', { name: '图片预览：diagram.png' });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByRole('button', { name: '关闭', exact: true })).toBeFocused();
        const fit = await expectFit(page, dialog, { width: 1600, height: 1000 });
        await shoot(page, 'desktop-open');

        // The wheel away zooms in; the image point under the pointer stays under it.
        const pointer = { x: fit.x + fit.width * 0.3, y: fit.y + fit.height * 0.4 };
        await page.mouse.move(pointer.x, pointer.y);
        for (let turn = 0; turn < 3; turn++) await page.mouse.wheel(0, -200);
        await expect.poll(async () => (await imageBox(dialog)).width).toBeGreaterThan(fit.width * 2);
        const wheeled = await imageBox(dialog);
        expect(fraction(wheeled, pointer).x).toBeCloseTo(0.3, 2);
        expect(fraction(wheeled, pointer).y).toBeCloseTo(0.4, 2);
        await shoot(page, 'desktop-zoomed');

        // A double click goes back to the fit, the next one to twice the fit (or the image's own pixels, when larger)
        // around the pointer.
        await page.mouse.dblclick(pointer.x, pointer.y);
        await expect.poll(async () => (await imageBox(dialog)).width).toBeCloseTo(fit.width, 0);
        const centre = { x: fit.x + fit.width / 2, y: fit.y + fit.height / 2 };
        await page.mouse.dblclick(centre.x, centre.y);
        const closer = Math.max(1, 2 * fit.width / 1600);
        await expect.poll(async () => (await imageBox(dialog)).width).toBeCloseTo(1600 * closer, 0);
        const own = await imageBox(dialog);
        expect(own.height).toBeCloseTo(1000 * closer, 0);
        expect(fraction(own, centre).x).toBeCloseTo(0.5, 2);

        // A drag pans by its distance; dragged far, the image stops with its edge on the frame's and still covers it.
        await page.mouse.move(centre.x, centre.y);
        await page.mouse.down();
        await page.mouse.move(centre.x + 100, centre.y + 50, { steps: 5 });
        await page.mouse.up();
        const panned = await imageBox(dialog);
        expect(panned.x - own.x).toBeCloseTo(100, 0);
        expect(panned.y - own.y).toBeCloseTo(50, 0);
        const drag = async (dx: number, dy: number) => {
          await page.mouse.move(centre.x, centre.y);
          await page.mouse.down();
          await page.mouse.move(centre.x + dx, centre.y + dy, { steps: 4 });
          await page.mouse.up();
          return imageBox(dialog);
        };
        const farRight = await drag(3000, 3000);
        expect(farRight.x).toBeCloseTo(inset.side, 0);
        expect(farRight.y).toBeCloseTo(inset.top, 0);
        const farLeft = await drag(-3000, -3000);
        expect(farLeft.x + farLeft.width).toBeCloseTo(width - inset.side, 0);
        expect(farLeft.y + farLeft.height).toBeCloseTo(height - inset.bottom, 0);
        // A drag is no click: the zoom stays open.
        await expect(dialog).toBeVisible();

        // 「下载」 saves the pasted image's bytes under its name; 「打开原图」 opens it in a new window.
        const saved = await download(page, dialog);
        expect(saved.name).toBe('diagram.png');
        expect(saved.bytes.equals(photo)).toBe(true);
        const original = await openOriginal(page, dialog);
        expect(original.url).toMatch(/^blob:http:\/\/127\.0\.0\.1:\d+\//);
        expect(original.width).toBe(1600);

        // Esc closes, focus back on the image.
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
        await expect(trigger).toBeFocused();
        // ×, after a click.
        await trigger.click();
        await expect(dialog).toBeVisible();
        await dialog.getByRole('button', { name: '关闭', exact: true }).click();
        await expect(dialog).toBeHidden();
        await expect(trigger).toBeFocused();
        // A click beside the image; a click on the image itself keeps the zoom open.
        await trigger.click();
        const opened = await expectFit(page, dialog, { width: 1600, height: 1000 });
        await page.mouse.click(opened.x + opened.width / 2, opened.y + opened.height / 2);
        await page.waitForTimeout(350);
        await expect(dialog).toBeVisible();
        await page.mouse.click(inset.side / 2 + 4, height / 2);
        await expect(dialog).toBeHidden();
        await expect(trigger).toBeFocused();
        // The pending attachment is untouched.
        await expect(page.getByRole('list', { name: '待发送附件' })).toContainText('diagram.png');
      });

    test('a reply\'s data image and a picture in the session\'s directory zoom and save; a web address stays a placeholder',
      async ({ page, request }) => {
        expect((await request.post('/__fixture/reset')).ok()).toBe(true);
        const reply = ['架构如下：', '', `![架构图](data:image/png;base64,${small.toString('base64')})`, '', '结果：', '',
          '![图表](./out/chart.png)', '', '![外链](https://example.test/a.png)', '',
          `[![徽标](data:image/png;base64,${small.toString('base64')})](https://example.test/)`].join('\n');
        await routeReply(page, reply, { 'out/chart.png': photo });
        await openSession(page);
        const history = page.getByRole('region', { name: '会话历史' });
        await expect(history.getByText('[图片：外链]')).toBeVisible();
        const sketch = history.getByRole('button', { name: '放大查看：架构图', exact: true });
        const chart = history.getByRole('button', { name: '放大查看：图表', exact: true });
        await expect(chart.locator('img')).toHaveJSProperty('naturalWidth', 1600);
        // An image inside a link is the link's: shown, no zoom button within it.
        await expect(history.getByRole('link').getByRole('img', { name: '徽标' })).toBeVisible();
        await expect(history.getByRole('link').getByRole('button')).toHaveCount(0);
        await shoot(page, 'desktop-reply');

        await sketch.click();
        const sketchDialog = page.getByRole('dialog', { name: '图片预览：架构图' });
        // A small image is not blown up: its own size, centred.
        await expectFit(page, sketchDialog, { width: 400, height: 300 });
        const sketchSaved = await download(page, sketchDialog);
        expect(sketchSaved.name).toBe('架构图.png');
        expect(sketchSaved.bytes.equals(small)).toBe(true);
        await page.keyboard.press('Escape');
        await expect(sketchDialog).toBeHidden();
        await expect(sketch).toBeFocused();

        await chart.click();
        const chartDialog = page.getByRole('dialog', { name: '图片预览：图表' });
        await expectFit(page, chartDialog, { width: 1600, height: 1000 });
        const chartSaved = await download(page, chartDialog);
        expect(chartSaved.name).toBe('chart.png');
        expect(chartSaved.bytes.equals(photo)).toBe(true);
        const original = await openOriginal(page, chartDialog);
        expect(original.url).toMatch(/^blob:/);
        expect(original.width).toBe(1600);
        await chartDialog.getByRole('button', { name: '关闭', exact: true }).click();
        await expect(chartDialog).toBeHidden();
        await expect(chart).toBeFocused();
      });
  });
}

test('a reply\'s picture that the host cannot read stays a placeholder', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  await routeReply(page, '![缺图](gone.png)');
  await openSession(page);
  await expect(page.getByRole('region', { name: '会话历史' }).getByText('[图片：缺图]')).toBeVisible();
});
