// carries: packages/ui/src/kit/ImageZoom.tsx, packages/ui/src/kit/image-zoom.ts, packages/ui/src/kit/image-zoom.css, packages/ui/src/kit/MarkdownDiagram.tsx, packages/ui/src/kit/markdown-diagram.css, packages/ui/src/kit/svg-sanitize.ts, packages/ui/src/kit/visual-sanitize.ts, packages/ui/src/kit/mermaid-render.ts
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { edgeRamp, fraction, imageBox, routeReply } from './image-zoom-fixture.ts';
import { signIn } from './page-fixture.ts';
import { flowVisual, wideTableVisual } from './visual-fixtures.ts';

const shots = process.env.PF_DIAGZOOM_SHOTS;
const inset = { top: 64, side: 16, bottom: 16 };
const fence = (language: string, code: string) => ['```' + language, code, '```'].join('\n');
const sketch = '<svg viewBox="0 0 200 100" onload="window.__svgRan = 1"><script>window.__svgRan = 2</script>'
  + '<rect width="200" height="100" fill="#ffffff"/><rect x="80" y="20" width="40" height="60" fill="#000000" onclick="window.__svgRan = 3"/></svg>';
const flow = 'graph LR\n  A[提交] --> B[集成分支] --> C[发布]';

async function shoot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}-${page.viewportSize()!.width}.png`) });
}

async function openSession(page: Page) {
  await signIn(page);
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  return page.getByRole('region', { name: '会话历史' });
}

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
    await expect(trigger.getByRole('img', { name: 'SVG 图', exact: true }).locator('rect').last()).toHaveAttribute('fill', '#000000');
    await expect(history.getByRole('button', { name: '下载文件 (SVG)', exact: true }).first()).toBeVisible();
    expect(await trigger.evaluate(element => (element as HTMLElement).tabIndex)).toBe(0);

    await trigger.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: '图片预览：SVG 图' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: '关闭', exact: true })).toBeFocused();
    await expect(dialog.getByRole('button', { name: '下载', exact: true })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '打开原图', exact: true })).toHaveCount(0);

    const frame = { width: 1280 - 2 * inset.side, height: 800 - inset.top - inset.bottom };
    const fit = await imageBox(dialog);
    expect(fit.width).toBeCloseTo(frame.width, 0);
    expect(fit.height).toBeCloseTo(frame.width / 2, 0);
    expect(fit.x + fit.width / 2).toBeCloseTo(640, 0);
    expect(fit.y + fit.height / 2).toBeCloseTo(inset.top + frame.height / 2, 0);
    const fitted = await drawing(dialog, 'SVG 图');
    expect(fitted).toEqual({ svg: 1, script: 0, events: [], bitmaps: 0, drawn: fitted.drawn });
    expect(fitted.drawn).toBeCloseTo(fit.width, 0);
    const edge = (box: { x: number; y: number; width: number; height: number }) => ({ x: box.x + box.width * 0.4, y: box.y + box.height / 2 });
    const sharpAtFit = await edgeRamp(page, edge(fit));
    expect(sharpAtFit.contrast).toBeGreaterThan(200);
    expect(sharpAtFit.ramp).toBeLessThanOrEqual(2);
    await shoot(page, 'desktop-diagram-open');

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
    await page.mouse.click(pointer.x, pointer.y);
    await page.waitForTimeout(350);
    await expect(dialog).toBeVisible();
    expect(await page.evaluate(() => (window as Window & { __svgRan?: number }).__svgRan)).toBeUndefined();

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

test('a visual diagram enlarges in a wide reflowing dialog where details open and wide tables scroll', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  await routeReply(page, [fence('visual', flowVisual), '', fence('visual', wideTableVisual)].join('\n'));
  const history = await openSession(page);
  const first = history.locator('.session-diagram[data-language="visual"]').first();
  await expect(first.locator('.visual-picture-host')).toBeVisible();

  await first.locator('.visual-picture-host').click();
  await expect(page.getByRole('dialog', { name: '放大查看' })).toHaveCount(0);

  await first.locator('.visual-picture').hover();
  const enlarge = first.getByRole('button', { name: '放大', exact: true });
  await enlarge.click();
  const dialog = page.getByRole('dialog', { name: '放大查看' });
  await expect(dialog).toBeVisible();
  const box = (await dialog.boundingBox())!;
  expect(box.width).toBeGreaterThan(800);
  expect(box.width).toBeLessThanOrEqual(1041);
  expect(box.height).toBeLessThanOrEqual(800 * 0.9 + 1);

  const zoomedHost = dialog.locator('.visual-zoom-host');
  const zoomedSize = (await zoomedHost.boundingBox())!;
  expect(zoomedSize.height).toBeGreaterThan(40);
  expect(await zoomedHost.evaluate(host => host.shadowRoot!.querySelectorAll('marker, linearGradient').length)).toBe(2);

  await zoomedHost.locator('summary').click();
  await expect(zoomedHost.locator('details')).toHaveAttribute('open', '');

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(enlarge).toBeFocused();

  const second = history.locator('.session-diagram[data-language="visual"]').last();
  const chatTable = await second.locator('.visual-picture-host').evaluate(host => {
    const wrap = host.shadowRoot!.querySelector('.pf-visual-table')!;
    wrap.scrollLeft = 100;
    return { client: wrap.clientWidth, scroll: wrap.scrollWidth, left: wrap.scrollLeft };
  });
  expect(chatTable.scroll).toBeGreaterThan(chatTable.client);
  expect(chatTable.left).toBeGreaterThan(0);

  await second.locator('.visual-picture').hover();
  await second.getByRole('button', { name: '放大', exact: true }).click();
  await expect(dialog).toBeVisible();
  const dialogTable = await dialog.locator('.visual-zoom-host').evaluate(host => {
    const wrap = host.shadowRoot!.querySelector('.pf-visual-table')!;
    wrap.scrollLeft = 100;
    return { client: wrap.clientWidth, scroll: wrap.scrollWidth, left: wrap.scrollLeft };
  });
  expect(dialogTable.client).toBeGreaterThan(600);
  expect(dialogTable.scroll).toBeGreaterThan(dialogTable.client);
  expect(dialogTable.left).toBeGreaterThan(0);
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(dialog).toBeHidden();
});
