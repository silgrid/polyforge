// carries: apps/desktop/src/renderer/FileView.tsx, apps/desktop/src/renderer/ImageZoom.tsx, apps/desktop/src/renderer/file-view.css, apps/desktop/src/renderer/file-types.ts, apps/desktop/src/renderer/code-highlight.ts, apps/desktop/src/renderer/code-highlight.css, apps/desktop/src/renderer/MarkdownDiagram.tsx, apps/desktop/src/renderer/svg-sanitize.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { file, image, listing, preview, routeFiles } from './file-explorer-fixture.ts';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10" onload="window.__svgRan = 1">' +
  '<script>window.__svgRan = 2</script><rect width="20" height="10" fill="#245bce"/></svg>';
const samples: Record<string, string> = {
  'notes.md': '# 发布清单\n\n- 核对升级章节\n\n```ts\nconst ready = true;\n```\n',
  'app.ts': 'export const answer: number = 42; // 已核对\n',
  'data.json': '{"id":12345678901234567890,"ratio":2.50,"ok":true,"tags":["a","b"],"empty":{},"none":[]}',
  'bad.json': '{"id": 1,',
  'icon.svg': svg,
  'broken.svg': '<svg viewBox="0 0 10 10"><rect width="10" height="10"></svg>',
  'big.ts': Array.from({ length: 1_200 }, (_, index) => `const line${index} = ${index};`).join('\n'),
  'empty.txt': '',
  'plain.txt': '第一行\n第二行',
  'wide.ts': `const short = 1;\nconst wide = '${'w'.repeat(200)}';\n`,
};

const explorer = (page: Page) => page.getByRole('complementary', { name: '文件', exact: true });
const view = (page: Page) => explorer(page).locator('.file-view');
const code = (page: Page) => view(page).locator('.file-code-body');
const mode = (page: Page, name: string) => view(page).getByRole('group', { name: '显示方式' }).getByRole('button', { name, exact: true });

async function open(page: Page, name: string) {
  await explorer(page).getByRole('tab', { name: 'work', exact: true }).click();
  await explorer(page).getByRole('button', { name, exact: true }).click();
  await expect(explorer(page).getByRole('tab', { name, exact: true })).toHaveAttribute('aria-selected', 'true');
}

test.use({ viewport: { width: 1440, height: 980 } });
test.beforeEach(async ({ page, request }) => {
  // One column (the tree a tab): a right panel dragged to 389px, below the 520px split the default opens with.
  expect((await request.post('/__fixture/reset', { data: { clientState: { rightSidebarWidth: 389 } } })).ok()).toBe(true);
  await routeFiles(page, async ({ id, endpoint, path }) => {
    if (id !== 'seed-pi' || path === null) return;
    if (endpoint === 'files' && path === '') {
      return listing('', [...Object.keys(samples), 'logo.png', 'huge.png', 'blob.bin', 'gone.txt', 'cut.json', 'denied.txt', 'down.txt'].sort().map(file));
    }
    if (endpoint === 'file-image' && path === 'logo.png') return image(path, 'image/png', png);
    if (endpoint === 'file-image' && path === 'huge.png') return { status: 413, json: { error: 'Image preview is limited to 5 MiB.', size: 6 * 1024 * 1024 } };
    if (endpoint === 'file-preview' && path === 'blob.bin') return { status: 415, json: { error: 'Preview requires UTF-8 text.', size: 2_048 } };
    if (endpoint === 'file-preview' && path === 'cut.json') return preview(path, '{"a": [1, 2', true, 300 * 1024);
    if (endpoint === 'file-preview' && path === 'denied.txt') return { status: 403, json: { error: 'Cannot access session file path.' } };
    if (endpoint === 'file-preview' && path === 'down.txt') return { status: 503, json: { error: 'Session file reads require Linux procfs.' } };
    if (endpoint === 'file-preview' && path in samples) return preview(path, samples[path]);
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'Pi 历史' }).click();
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true }).click();
});

test('Markdown renders by default and switches to highlighted source', async ({ page }) => {
  await open(page, 'notes.md');
  await expect(view(page).getByRole('heading', { name: '发布清单' })).toBeVisible();
  await expect(view(page).getByRole('listitem')).toHaveText('核对升级章节');
  await expect(mode(page, '预览')).toHaveAttribute('aria-pressed', 'true');
  await mode(page, '源码').click();
  await expect(code(page)).toHaveAttribute('data-highlighted', 'true');
  await expect(code(page).locator('.token.title').first()).toContainText('发布清单');
  await expect(view(page).locator('.file-code-gutter')).toHaveText('1\n2\n3\n4\n5\n6\n7');
  await expect(view(page).getByRole('heading', { name: '发布清单' })).toHaveCount(0);
});

test('code is highlighted by a grammar chunk loaded on first use', async ({ page }) => {
  const scripts: string[] = [];
  page.on('request', request => { if (request.resourceType() === 'script') scripts.push(new URL(request.url()).pathname); });
  await open(page, 'plain.txt');
  await expect(view(page).locator('.file-view-text')).toHaveText('第一行\n第二行');
  // Plain text needs no highlighter: nothing of it has been fetched yet.
  expect(scripts.filter(path => /\/(core|typescript)-[\w-]+\.js$/.test(path))).toEqual([]);
  await open(page, 'app.ts');
  await expect(code(page)).toHaveAttribute('data-highlighted', 'true');
  await expect(code(page).locator('.token.keyword').first()).toHaveText('export');
  await expect(code(page).locator('.token.number')).toHaveText('42');
  await expect(code(page).locator('.token.comment')).toHaveText('// 已核对');
  await expect(code(page)).toHaveText('export const answer: number = 42; // 已核对\n');
  expect(scripts.some(path => /\/core-[\w-]+\.js$/.test(path))).toBe(true);
  expect(scripts.some(path => /\/typescript-[\w-]+\.js$/.test(path))).toBe(true);
  // Token colours are theme variables: a keyword is --blue (light #245bce).
  await expect(code(page).locator('.token.keyword').first()).toHaveCSS('color', 'rgb(36, 91, 206)');
});

test('more than 1,000 lines are shown as plain numbered text', async ({ page }) => {
  await open(page, 'big.ts');
  await expect(view(page).getByText('文件超过 1,000 行或 10 万字符，未做语法高亮。')).toBeVisible();
  await expect(code(page)).not.toHaveAttribute('data-highlighted', 'true');
  await expect(code(page).locator('.token')).toHaveCount(0);
  expect((await view(page).locator('.file-code-gutter').textContent())?.split('\n')).toHaveLength(1_200);
});

test('code scrolled sideways passes under the line numbers, which stay on top of it', async ({ page }) => {
  await open(page, 'wide.ts');
  await expect(code(page)).toHaveAttribute('data-highlighted', 'true');
  const body = view(page).locator('.file-view-body');
  await body.evaluate(element => { element.scrollLeft = 60; });
  await expect.poll(() => body.evaluate(element => element.scrollLeft)).toBe(60);
  // Halfway across the gutter on the wide line (the second, 18px rows below 6px padding): the numbers, not the code.
  const onTop = await view(page).locator('.file-code').evaluate(element => {
    const gutter = element.querySelector('.file-code-gutter')!.getBoundingClientRect();
    const hit = document.elementFromPoint(gutter.left + gutter.width / 2, gutter.top + 6 + 18 * 1.5);
    return hit?.closest('.file-code-gutter') ? 'gutter' : hit?.className;
  });
  expect(onTop).toBe('gutter');
});

test('JSON is re-indented keeping its literals; invalid or cut-off JSON shows the original', async ({ page }) => {
  await open(page, 'data.json');
  await expect(mode(page, '格式化')).toHaveAttribute('aria-pressed', 'true');
  expect(await code(page).textContent()).toBe([
    '{', '  "id": 12345678901234567890,', '  "ratio": 2.50,', '  "ok": true,', '  "tags": [', '    "a",', '    "b"', '  ],',
    '  "empty": {},', '  "none": []', '}',
  ].join('\n'));
  await mode(page, '原文').click();
  expect(await code(page).textContent()).toBe(samples['data.json']);

  await open(page, 'bad.json');
  await expect(view(page).getByText('JSON 无法解析，显示原文。')).toBeVisible();
  expect(await code(page).textContent()).toBe(samples['bad.json']);

  await open(page, 'cut.json');
  await expect(view(page).getByText('已显示前 256 KB，共 300 KB。')).toBeVisible();
  await expect(view(page).getByRole('group', { name: '显示方式' })).toHaveCount(0);
  expect(await code(page).textContent()).toBe('{"a": [1, 2');
});

test('images show from a data: URL; an SVG shows inline as the session\'s SVG fences do, its script gone', async ({ page }) => {
  await open(page, 'logo.png');
  const logo = view(page).getByRole('img', { name: 'logo.png' });
  await expect(logo).toHaveAttribute('src', `data:image/png;base64,${png.toString('base64')}`);
  await expect(view(page).locator('figcaption')).toHaveText(`1×1 · ${png.length} B`);
  expect(await logo.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(1);
  // A click zooms it (ImageZoom.tsx, image-zoom.spec.ts); Esc closes, focus back on it.
  const zoom = view(page).getByRole('button', { name: '放大查看：logo.png', exact: true });
  await zoom.click();
  await expect(page.getByRole('dialog', { name: '图片预览：logo.png' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: '图片预览：logo.png' })).toBeHidden();
  await expect(zoom).toBeFocused();

  await open(page, 'icon.svg');
  const icon = view(page).getByRole('img', { name: 'icon.svg' });
  await expect(icon.locator('rect')).toHaveAttribute('fill', '#245bce');
  expect(await icon.evaluate(host => [host.shadowRoot!.querySelectorAll('script').length,
    host.shadowRoot!.querySelector('svg')!.getAttributeNames().filter(name => name.startsWith('on')).length,
    host.shadowRoot!.querySelector('svg')!.getBoundingClientRect().width])).toEqual([0, 0, 20]);
  expect(await page.evaluate(() => (window as Window & { __svgRan?: number }).__svgRan)).toBeUndefined();
  await expect(view(page).locator('figcaption')).toHaveText(`${Buffer.byteLength(svg)} B`);
  // A click zooms it too (diagram-zoom.spec.ts): the same sanitised SVG, the window wide (20 × 10 in 1408 × 900), no
  // bitmap; Esc closes, focus back on it.
  const svgZoom = view(page).getByRole('button', { name: '放大查看：icon.svg', exact: true });
  await svgZoom.click();
  const svgDialog = page.getByRole('dialog', { name: '图片预览：icon.svg' });
  const zoomed = svgDialog.getByRole('img', { name: 'icon.svg', exact: true });
  await expect(zoomed).not.toHaveAttribute('data-loading');
  const zoomedBox = (await zoomed.boundingBox())!;
  expect([Math.round(zoomedBox.width), Math.round(zoomedBox.height)]).toEqual([1408, 704]);
  expect(await zoomed.evaluate(host => [host.shadowRoot!.querySelectorAll('script').length,
    host.shadowRoot!.querySelector('svg')!.getAttributeNames().filter(name => name.startsWith('on')).length,
    host.closest('dialog')!.querySelectorAll('img, canvas').length])).toEqual([0, 0, 0]);
  await expect(zoomed.locator('rect')).toHaveAttribute('fill', '#245bce');
  await page.keyboard.press('Escape');
  await expect(svgDialog).toBeHidden();
  await expect(svgZoom).toBeFocused();
  await mode(page, '源码').click();
  await expect(code(page).locator('.token.tag').first()).toBeVisible();
  await expect(view(page).getByRole('img')).toHaveCount(0);

  // One that is no SVG document stays source, under the reason.
  await open(page, 'broken.svg');
  await expect(view(page).locator('.file-view-note')).toHaveText('SVG 无法解析，显示源码。');
  await expect(code(page)).toHaveText(samples['broken.svg']);
});

test('binary, oversized, empty and missing files explain themselves and keep 插入草稿', async ({ page }) => {
  await open(page, 'blob.bin');
  await expect(view(page).getByText('二进制文件（2 KB），不预览。')).toBeVisible();
  await open(page, 'huge.png');
  await expect(view(page).getByText('图片过大（6 MB），未预览。')).toBeVisible();
  await open(page, 'empty.txt');
  await expect(view(page).getByText('此文件为空。')).toBeVisible();
  await open(page, 'gone.txt');
  await expect(view(page).getByRole('alert')).toHaveText('文件不存在。');
  // The host's English refusals read in the page's language too.
  await open(page, 'denied.txt');
  await expect(view(page).getByRole('alert')).toHaveText('无权读取此文件。');
  await open(page, 'down.txt');
  await expect(view(page).getByRole('alert')).toHaveText('主机暂时无法读取文件（HTTP 503），请稍后重试。');
  await open(page, 'gone.txt');
  await expect(explorer(page).getByRole('tab', { name: 'gone.txt', exact: true })).toBeVisible();
  await view(page).getByRole('button', { name: '插入草稿', exact: true }).click();
  await expect(page.locator('.conversation-pane[data-session="seed-pi"]').getByRole('textbox', { name: '消息', exact: true }))
    .toHaveValue('@gone.txt ');
});
