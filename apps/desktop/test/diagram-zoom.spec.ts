// carries: apps/desktop/src/renderer/ImageZoom.tsx, apps/desktop/src/renderer/image-zoom.ts, apps/desktop/src/renderer/image-zoom.css, apps/desktop/src/renderer/MarkdownDiagram.tsx, apps/desktop/src/renderer/markdown-diagram.css, apps/desktop/src/renderer/svg-sanitize.ts, apps/desktop/src/renderer/mermaid-render.ts
// A reply's ```svg and ```mermaid pictures zoom (owner 2026-12-05), on a desktop at 1280: a click (or Enter) on the
// picture opens it in the image zoom, the whole window wide however small it is; it is the sanitised SVG itself, drawn
// again at every zoom (a vector edge stays one or two pixels wide), never a bitmap; the wheel zooms around the
// pointer; Esc, × and a click beside it close, focus back on the picture. 「SVG」 in the card's head still saves it.
// Screenshots go to PF_DIAGZOOM_SHOTS when it is set (lanes/DIAGZOOM/shots).
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { edgeRamp, fraction, imageBox, routeReply } from './image-zoom-fixture.ts';

const shots = process.env.PF_DIAGZOOM_SHOTS;
/** The stage's padding (image-zoom.css): the frame the picture fits into. */
const inset = { top: 64, side: 16, bottom: 16 };
const fence = (language: string, code: string) => ['```' + language, code, '```'].join('\n');
// 200 × 100, a dark bar on white from 40% to 60% of its width; its script and event attributes go (svg-sanitize.ts).
const sketch = '<svg viewBox="0 0 200 100" onload="window.__svgRan = 1"><script>window.__svgRan = 2</script>'
  + '<rect width="200" height="100" fill="#ffffff"/><rect x="80" y="20" width="40" height="60" fill="#000000" onclick="window.__svgRan = 3"/></svg>';
const flow = 'graph LR\n  A[提交] --> B[集成分支] --> C[发布]';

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
  return page.getByRole('region', { name: '会话历史' });
}

/** What the zoom shows: the sanitised SVG in the picture's shadow root, no bitmap of it anywhere in the dialog. */
const drawing = (dialog: Locator, name: string) => dialog.getByRole('img', { name, exact: true }).evaluate(host => {
  const root = host.shadowRoot!;
  const all = [...root.querySelectorAll('*')];
  return {
    svg: [...root.children].filter(child => child.localName === 'svg').length,
    script: root.querySelectorAll('script').length,
    events: all.flatMap(node => [...node.attributes].map(attribute => attribute.name)).filter(name => name.startsWith('on')),
    bitmaps: host.closest('dialog')!.querySelectorAll('img, canvas, image').length + root.querySelectorAll('img, canvas, image').length,
    drawn: root.querySelector('svg')!.getBoundingClientRect().width,
  };
});

test.use({ viewport: { width: 1280, height: 800 } });

test('a reply\'s SVG picture opens the window wide, stays a vector at every zoom, zooms by the wheel, and closes three ways',
  async ({ page, request }) => {
    expect((await request.post('/__fixture/reset')).ok()).toBe(true);
    await routeReply(page, ['草图：', '', fence('svg', sketch), '', '流程：', '', fence('mermaid', flow)].join('\n'));
    const history = await openSession(page);
    const trigger = history.getByRole('button', { name: '放大查看：SVG 图', exact: true });
    // The picture itself is the button, still the accessible image; 「SVG」 stays in the card's head.
    await expect(trigger.getByRole('img', { name: 'SVG 图', exact: true }).locator('rect').last()).toHaveAttribute('fill', '#000000');
    await expect(history.getByRole('button', { name: '下载文件 (SVG)', exact: true }).first()).toBeVisible();
    expect(await trigger.evaluate(element => (element as HTMLElement).tabIndex)).toBe(0);

    // Keyboard: Enter opens it, the close button takes focus.
    await trigger.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: '图片预览：SVG 图' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: '关闭', exact: true })).toBeFocused();
    // A picture offers no 打开原图 or 下载 of its own: the card's 「SVG」 saves it.
    await expect(dialog.getByRole('button', { name: '下载', exact: true })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '打开原图', exact: true })).toHaveCount(0);

    // The fit: 200 × 100 blown up to the frame's width, centred.
    const frame = { width: 1280 - 2 * inset.side, height: 800 - inset.top - inset.bottom };
    const fit = await imageBox(dialog);
    expect(fit.width).toBeCloseTo(frame.width, 0);
    expect(fit.height).toBeCloseTo(frame.width / 2, 0);
    expect(fit.x + fit.width / 2).toBeCloseTo(640, 0);
    expect(fit.y + fit.height / 2).toBeCloseTo(inset.top + frame.height / 2, 0);
    const fitted = await drawing(dialog, 'SVG 图');
    expect(fitted).toEqual({ svg: 1, script: 0, events: [], bitmaps: 0, drawn: fitted.drawn });
    expect(fitted.drawn).toBeCloseTo(fit.width, 0);
    // The bar's left edge, six times its own size: sharp, as a vector redrawn at this size is.
    const edge = (box: { x: number; y: number; width: number; height: number }) => ({ x: box.x + box.width * 0.4, y: box.y + box.height / 2 });
    const sharpAtFit = await edgeRamp(page, edge(fit));
    expect(sharpAtFit.contrast).toBeGreaterThan(200);
    expect(sharpAtFit.ramp).toBeLessThanOrEqual(2);
    await shoot(page, 'desktop-diagram-open');

    // The wheel away zooms in around the pointer; the edge, now over twelve times its own size, is as sharp.
    const pointer = { x: fit.x + fit.width * 0.45, y: fit.y + fit.height * 0.5 };
    await page.mouse.move(pointer.x, pointer.y);
    for (let turn = 0; turn < 3; turn++) await page.mouse.wheel(0, -200);
    await expect.poll(async () => (await imageBox(dialog)).width).toBeGreaterThan(fit.width * 2);
    const zoomed = await imageBox(dialog);
    expect(fraction(zoomed, pointer).x).toBeCloseTo(0.45, 2);
    expect(fraction(zoomed, pointer).y).toBeCloseTo(0.5, 2);
    expect((await drawing(dialog, 'SVG 图')).drawn).toBeCloseTo(zoomed.width, 0);
    const sharpZoomed = await edgeRamp(page, edge(zoomed));
    expect(sharpZoomed.contrast).toBeGreaterThan(200);
    expect(sharpZoomed.ramp).toBeLessThanOrEqual(2);
    await shoot(page, 'desktop-diagram-zoomed');
    // A click on the picture neither closes it nor runs anything of the source's.
    await page.mouse.click(pointer.x, pointer.y);
    await page.waitForTimeout(350);
    await expect(dialog).toBeVisible();
    expect(await page.evaluate(() => (window as Window & { __svgRan?: number }).__svgRan)).toBeUndefined();

    // Esc closes, focus back on the picture; ×; a click beside it.
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
    await trigger.click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
    await trigger.click();
    await expect(dialog).toBeVisible();
    await page.mouse.click(inset.side / 2, 400);
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();

    // The mermaid picture zooms the same: its drawing, sanitised, the window wide.
    const chart = history.getByRole('button', { name: '放大查看：mermaid 图', exact: true });
    await expect(chart.getByRole('img').locator('text').filter({ hasText: '发布' })).toHaveCount(1, { timeout: 15_000 });
    await chart.click();
    const chartDialog = page.getByRole('dialog', { name: '图片预览：mermaid 图' });
    await expect(chartDialog.getByRole('img').locator('text').filter({ hasText: '发布' })).toHaveCount(1);
    const opened = await imageBox(chartDialog);
    expect(Math.max(opened.width / frame.width, opened.height / frame.height)).toBeCloseTo(1, 2);
    const chartDrawing = await drawing(chartDialog, 'mermaid 图');
    expect([chartDrawing.svg, chartDrawing.script, chartDrawing.events, chartDrawing.bitmaps]).toEqual([1, 0, [], 0]);
    await shoot(page, 'desktop-mermaid-open');
    await page.keyboard.press('Escape');
    await expect(chartDialog).toBeHidden();
    await expect(chart).toBeFocused();
  });
