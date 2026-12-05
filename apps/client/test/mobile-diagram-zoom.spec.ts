// carries: apps/client/src/renderer/ImageZoom.tsx, apps/client/src/renderer/image-zoom.ts, apps/client/src/renderer/image-zoom.css, apps/client/src/renderer/MarkdownDiagram.tsx, apps/client/src/renderer/markdown-diagram.css, apps/client/src/renderer/svg-sanitize.ts, apps/client/src/renderer/FileView.tsx, apps/client/src/renderer/mobile-shell.ts
// A reply's ```svg picture zooms in the Android app, an .svg file in a phone's browser, once per phone width
// (playwright.config.ts phone-*), with real touches (Chromium's touch events through CDP): a tap opens the picture
// across the width, a vector at every zoom (an edge stays one or two screen pixels wide); a double tap zooms and goes
// back, one finger pans, two fingers pinch around their midpoint; a tap beside it, × and the app's back close it.
// Screenshots go to PF_DIAGZOOM_SHOTS when it is set (lanes/DIAGZOOM/shots).
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { CDPSession, Locator, Page } from '@playwright/test';
import { file, listing, preview, routeFiles } from './file-explorer-fixture.ts';
import { edgeRamp, fraction, imageBox, routeReply } from './image-zoom-fixture.ts';

declare global {
  interface Window { __pfBack?: () => boolean }
}

const shots = process.env.PF_DIAGZOOM_SHOTS;
type Point = { x: number; y: number };
type Box = { x: number; y: number; width: number; height: number };
// 100 × 50, a dark bar on white from 40% to 60% of its width; its script goes (svg-sanitize.ts).
const sketch = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><script>window.__svgRan = 1</script>'
  + '<rect width="100" height="50" fill="#ffffff"/><rect x="40" y="10" width="20" height="30" fill="#000000"/></svg>';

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

const centreOf = (box: Box) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
const width = async (dialog: Locator) => (await imageBox(dialog)).width;
/** The bar's left edge: sharp on the screen, as a vector drawn again at this size is. */
async function expectSharp(page: Page, box: Box) {
  const edge = await edgeRamp(page, { x: box.x + box.width * 0.4, y: box.y + box.height / 2 });
  expect(edge.contrast).toBeGreaterThan(200);
  expect(edge.ramp).toBeLessThanOrEqual(2);
}

test.beforeEach(async ({ request }) => { expect((await request.post('/__fixture/reset')).ok()).toBe(true); });

/** The Android app's shell: its back button calls the page's listener (window.__pfBack). */
const androidShell = (page: Page) => page.addInitScript(() => {
  Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({
    platform: 'android', version: '0.1.0-test',
    onBack(listener: () => boolean) {
      window.__pfBack = listener;
      return () => { if (window.__pfBack === listener) window.__pfBack = undefined; };
    },
  }) });
});

async function connect(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'Pi 历史' }).click();
}

test('in the Android app a reply\'s SVG picture opens on a tap, a vector at every zoom; double tap, one finger and two fingers; tap beside and back close',
  async ({ page }) => {
    await androidShell(page);
    await routeReply(page, `草图：\n\n\`\`\`svg\n${sketch}\n\`\`\``);
    await connect(page);
    const trigger = page.getByRole('region', { name: '会话历史' }).getByRole('button', { name: '放大查看：SVG 图', exact: true });
    await trigger.tap();
    const dialog = page.getByRole('dialog', { name: '图片预览：SVG 图' });
    await expect(dialog).toBeVisible();

    // Across the width inside the 16 px margins; the close button a finger's size; no download in the app.
    const viewport = page.viewportSize()!;
    const fit = await imageBox(dialog);
    expect(fit.width).toBeCloseTo(viewport.width - 32, 0);
    expect(fit.height).toBeCloseTo((viewport.width - 32) / 2, 0);
    expect((await dialog.getByRole('button', { name: '关闭', exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expect(dialog.getByRole('button', { name: '下载', exact: true })).toHaveCount(0);
    expect(await dialog.getByRole('img', { name: 'SVG 图', exact: true }).evaluate(host =>
      [[...host.shadowRoot!.children].filter(child => child.localName === 'svg').length, host.shadowRoot!.querySelectorAll('script').length,
        host.closest('dialog')!.querySelectorAll('img, canvas').length])).toEqual([1, 0, 0]);
    await expectSharp(page, fit);
    await shoot(page, 'mobile-diagram-open');

    const cdp = await page.context().newCDPSession(page);
    const touch = fingers(cdp);
    // A double tap zooms to twice the fit around the finger, still sharp.
    const centre = centreOf(fit);
    await page.touchscreen.tap(centre.x, centre.y);
    await page.touchscreen.tap(centre.x, centre.y);
    await expect.poll(() => width(dialog)).toBeCloseTo(fit.width * 2, 0);
    const doubled = await imageBox(dialog);
    await expectSharp(page, doubled);
    // One finger pans sideways by its distance; up and down the picture is lower than the frame, so it stays centred.
    await touch('touchStart', [centre]);
    for (let step = 1; step <= 5; step++) await touch('touchMove', [{ x: centre.x - 12 * step, y: centre.y - 8 * step }]);
    await touch('touchEnd', []);
    const panned = await imageBox(dialog);
    expect(panned.x - doubled.x).toBeCloseTo(-60, 0);
    expect(panned.y).toBeCloseTo(doubled.y, 0);
    await page.touchscreen.tap(centre.x, centre.y);
    await page.touchscreen.tap(centre.x, centre.y);
    await expect.poll(() => width(dialog)).toBeCloseTo(fit.width, 0);

    // Two fingers spread to three times their distance: three times the size around the point between them.
    const [left, right] = [{ x: centre.x - 30, y: centre.y }, { x: centre.x + 30, y: centre.y }];
    await touch('touchStart', [left, right]);
    for (let step = 1; step <= 4; step++) {
      await touch('touchMove', [{ x: left.x - 15 * step, y: left.y }, { x: right.x + 15 * step, y: right.y }]);
    }
    await touch('touchEnd', []);
    const pinched = await imageBox(dialog);
    expect(pinched.width / fit.width).toBeCloseTo(3, 1);
    expect(fraction(pinched, centre).x).toBeCloseTo(0.5, 2);
    await expectSharp(page, pinched);
    await shoot(page, 'mobile-diagram-pinched');

    // A tap beside the picture closes, focus back on it; the app's back closes it too, before anything else.
    await page.touchscreen.tap(8, viewport.height - 8);
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
    await trigger.tap();
    await expect(dialog).toBeVisible();
    expect(await page.evaluate(() => window.__pfBack!())).toBe(true);
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('region', { name: '会话历史' })).toBeVisible();
    expect(await page.evaluate(() => (window as Window & { __svgRan?: number }).__svgRan)).toBeUndefined();
  });

// The phone apps offer no files panel (mobile-shell.spec.ts): a phone's browser does.
test('in a phone\'s browser an .svg file in the files panel opens on a tap, a vector across the width; × closes it', async ({ page }) => {
  await routeFiles(page, async ({ id, endpoint, path }) => {
    if (id !== 'seed-pi' || path === null) return;
    if (endpoint === 'files' && path === '') return listing('', [file('sketch.svg')]);
    if (endpoint === 'file-preview' && path === 'sketch.svg') return preview(path, sketch);
  });
  await connect(page);
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true }).click();
  const explorer = page.getByRole('complementary', { name: '文件', exact: true });
  await explorer.getByRole('tab', { name: 'work', exact: true }).click();
  await explorer.getByRole('button', { name: 'sketch.svg', exact: true }).click();
  const trigger = explorer.locator('.file-view').getByRole('button', { name: '放大查看：sketch.svg', exact: true });
  await trigger.tap();
  const dialog = page.getByRole('dialog', { name: '图片预览：sketch.svg' });
  await expect(dialog).toBeVisible();
  const fit = await imageBox(dialog);
  expect(fit.width).toBeCloseTo(page.viewportSize()!.width - 32, 0);
  await expectSharp(page, fit);
  await shoot(page, 'mobile-svg-file-open');
  await dialog.getByRole('button', { name: '关闭', exact: true }).tap();
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});
