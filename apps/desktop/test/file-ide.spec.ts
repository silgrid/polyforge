// carries: packages/ui/src/files/FileExplorer.tsx, packages/ui/src/files/FileView.tsx, packages/ui/src/files/file-explorer.css, packages/ui/src/files/file-view.css, packages/ui/src/files/file-ide-layout.ts, packages/ui/src/kit/open-in-files.ts, packages/ui/src/kit/sidebar-width.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/kit/client-state.ts, packages/files/src/files.ts
// The files panel as an IDE (owner 12-04): a wide panel shows the tree on the left and the open file on the right, a
// draggable divider between and a tree that hides; a narrow panel and a phone keep one column (the tree a tab). The right
// panel grows to 60% of the viewport while the conversations keep 340px. The page's 「在文件浏览器里打开」 entry
// (open-in-files.ts, lanes/D29/FILEIDE/interface.md) opens a file, unfolds the tree to it and marks a line. Real file
// routes over real files (packages/files/src/files.ts); screenshots go to PF_FILEIDE_SHOTS when it is set.
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { build } from 'vite';
import { readSessionFiles, sessionFileDownload } from '../../../packages/files/src/index.ts';
import { HttpError } from '../../station/src/http.ts';
import type { OpenInFilesRequest, OpenInFilesResult } from '@polyforge/ui/kit/browser';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture } from './fixture.mjs';

const shots = process.env.PF_FILEIDE_SHOTS;
const cookie = 'pi_web_session=fixture.token';
let server: Server;
let origin: string;
let root: string;
let work: string;

const explorer = (page: Page) => page.getByRole('complementary', { name: '文件', exact: true });
const tree = (page: Page) => explorer(page).getByRole('navigation', { name: '项目文件树', exact: true });
const row = (page: Page, name: string) => explorer(page).getByRole('button', { name, exact: true });
const tabs = (page: Page) => explorer(page).getByRole('tablist', { name: '文件标签', exact: true });
const tab = (page: Page, name: string) => tabs(page).getByRole('tab', { name, exact: true });
const fileView = (page: Page) => explorer(page).locator('.file-view');
const filesTool = (page: Page) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true });
const panelHandle = (page: Page) => page.getByRole('separator', { name: '调整右栏宽度', exact: true });
const treeHandle = (page: Page) => explorer(page).getByRole('separator', { name: '调整文件树宽度', exact: true });
const width = async (page: Page, selector: string) => (await page.locator(selector).boundingBox())!.width;
const openInFiles = (page: Page, request: OpenInFilesRequest) => page.evaluate(value =>
  (window as unknown as { __openInFiles: (request: OpenInFilesRequest) => Promise<OpenInFilesResult> }).__openInFiles(value), request);

function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function shoot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}.png`) });
}

/** A dragged right panel width saved on the host before the page loads (client-state `rightSidebarWidth`). */
async function savedPanelWidth(page: Page, width: number) {
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: { clientState: { rightSidebarWidth: width } } })).ok()).toBe(true);
}

async function signIn(page: Page, { phone = false } = {}) {
  await page.goto(origin);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  if (phone) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'Pi 历史' }).click();
  await expect(page.locator('.conversation-pane[data-selected="true"]')).toHaveAttribute('data-session', 'seed-pi');
  await filesTool(page).click();
  await expect(row(page, 'docs')).toBeVisible();
}

/** Drags the right panel's handle all the way left: the panel at its widest. */
async function widestPanel(page: Page) {
  const box = (await panelHandle(page).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(0, box.y + box.height / 2, { steps: 4 });
  await page.mouse.up();
}

const code = Array.from({ length: 120 }, (_, index) => `export const value${index + 1} = ${index + 1};`).join('\n');

test.use({ viewport: { width: 1440, height: 900 } });
test.beforeAll(async ({}, info) => {
  test.setTimeout(180_000);
  const assets = join(info.project.outputDir, 'file-ide-fixture', 'assets');
  const probe = resolve('test/open-in-files-probe.tsx');
  await build({ configFile: false, root: resolve('src/renderer'), base: './', logLevel: 'warn', build: { outDir: assets, emptyOutDir: true },
    plugins: [react(), { name: 'open-in-files-probe', enforce: 'pre',
      resolveId: (id, importer) => id === '@polyforge/ui/kit/browser' && importer?.endsWith('/App.tsx') ? probe : undefined }] });
  server = createFixture({ assets });
  const fallback = server.listeners('request')[0] as (request: IncomingMessage, response: ServerResponse) => void;
  server.removeListener('request', fallback);
  server.on('request', async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', origin);
    const files = /^\/api\/sessions\/seed-pi\/(files|file-preview|file-image|file-download)$/.exec(url.pathname);
    try {
      if (files) {
        // As station.ts: no-store on every answer (a cached one-byte read would skip the host).
        res.setHeader('cache-control', 'no-store');
        const verify = () => { if (!(req.headers.cookie ?? '').includes(cookie)) throw new HttpError(401, '主机登录已失效，请重新登录。', { accepted: false }); };
        verify();
        if (files[1] === 'file-download') {
          await sessionFileDownload(root, () => ({ cwd: work }))(req, res, url, { token: 'fixture', verify, origin: new URL(origin) });
        } else {
          json(res, await readSessionFiles(root, work, url.search, files[1] as 'files' | 'file-preview' | 'file-image'));
        }
        return;
      }
      fallback.call(server, req, res);
    } catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      json(res, { error: error instanceof Error ? error.message : 'Fixture failed.', ...(error instanceof HttpError ? error.extra : {}) },
        error instanceof HttpError ? error.status : 500);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test server port');
  origin = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  if (!server) return;
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
});

test.beforeEach(async ({ page }) => {
  root = mkdtempSync(join(tmpdir(), 'pf-file-ide-'));
  work = join(root, 'work');
  mkdirSync(join(work, 'src', 'app'), { recursive: true });
  mkdirSync(join(work, 'docs'), { recursive: true });
  writeFileSync(join(work, 'src', 'app', 'main.ts'), `${code}\n`);
  writeFileSync(join(work, 'src', 'app', 'util.ts'), 'export const util = 1;\n');
  writeFileSync(join(work, 'docs', 'guide.md'), '# 指南\n\n第一段。\n\n## 第二节\n\n第二段。\n');
  writeFileSync(join(work, 'notes.txt'), Array.from({ length: 80 }, (_, index) => `第 ${index + 1} 行笔记`).join('\n'));
  // Read-only text (FILEEDIT: mixed line breaks are not edited), shown and marked as plain text.
  writeFileSync(join(work, 'mixed.log'), `第 1 行日志\r\n${Array.from({ length: 79 }, (_, index) => `第 ${index + 2} 行日志`).join('\n')}`);
  writeFileSync(join(work, 'README.md'), '# 说明\n');
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: {} })).ok()).toBe(true);
});

test.afterEach(() => { rmSync(root, { recursive: true, force: true }); });

for (const [viewport, panel] of [[1280, 560], [1440, 560], [2560, 922]] as const) {
  test(`the files panel opens in two columns at ${viewport} without a drag (owner 12-04)`, async ({ page }) => {
    await page.setViewportSize({ width: viewport, height: 900 });
    await signIn(page);
    // The default right panel: 36% of the viewport, at least 560px, within its maximum.
    expect(await width(page, '.shell-panel-slot')).toBe(panel);
    expect(await width(page, '.shell-center')).toBeGreaterThanOrEqual(340);
    await expect(tree(page)).toBeVisible();
    await expect(tab(page, 'work')).toHaveCount(0);
    await row(page, 'README.md').click();
    await expect(tree(page)).toBeVisible();
    await expect(fileView(page)).toContainText('说明');
    await shoot(page, `after-${viewport}-default`);
  });
}

test('at 1024 the default panel is one column, as a dragged narrow width is', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 800 });
  await signIn(page);
  // 1024 − 184 − 5 − 340 = 495: below the split's 520px.
  expect(await width(page, '.shell-panel-slot')).toBe(495);
  await expect(tab(page, 'work')).toBeVisible();
  await expect(treeHandle(page)).toHaveCount(0);
  await shoot(page, 'after-1024-default');
});

test('a saved panel width comes before the default: 389px at 1440 stays one column', async ({ page }) => {
  await savedPanelWidth(page, 389);
  await signIn(page);
  expect(await width(page, '.shell-panel-slot')).toBe(389);
  await expect(tab(page, 'work')).toBeVisible();
  await expect(treeHandle(page)).toHaveCount(0);
});

test('a wide panel shows the tree beside the open file; a tree click opens its tab and marks its row', async ({ page }) => {
  await signIn(page);
  await widestPanel(page);
  // 60% of 1440, the center keeping more than 340px.
  expect(await width(page, '.shell-panel-slot')).toBe(864);
  expect(await width(page, '.shell-center')).toBeGreaterThanOrEqual(340);
  await expect(tree(page)).toBeVisible();
  await expect(tab(page, 'work')).toHaveCount(0);
  await expect(explorer(page).getByText('在左侧文件树中选择文件。', { exact: true })).toBeVisible();

  await row(page, 'docs').click();
  await row(page, 'guide.md').click();
  await expect(tab(page, 'guide.md')).toHaveAttribute('aria-selected', 'true');
  await expect(fileView(page).getByRole('heading', { name: '指南' })).toBeVisible();
  // Side by side: the tree stays, the file right of it.
  await expect(tree(page)).toBeVisible();
  const treeBox = (await tree(page).boundingBox())!;
  const viewBox = (await fileView(page).boundingBox())!;
  expect(treeBox.x + treeBox.width).toBeLessThanOrEqual(viewBox.x);
  await expect(row(page, 'guide.md')).toHaveAttribute('aria-current', 'true');

  await row(page, 'src').click();
  await row(page, 'app').click();
  await row(page, 'main.ts').click();
  await expect(tab(page, 'main.ts')).toHaveAttribute('aria-selected', 'true');
  await expect(row(page, 'main.ts')).toHaveAttribute('aria-current', 'true');
  await expect(row(page, 'guide.md')).not.toHaveAttribute('aria-current', 'true');
  await tab(page, 'guide.md').click();
  await expect(row(page, 'guide.md')).toHaveAttribute('aria-current', 'true');
  await shoot(page, 'after-1440-split');

  // Closing the last file leaves the tree and the hint.
  await explorer(page).getByRole('button', { name: '关闭 guide.md', exact: true }).click();
  await explorer(page).getByRole('button', { name: '关闭 main.ts', exact: true }).click();
  await expect(tree(page)).toBeVisible();
  await expect(explorer(page).getByText('在左侧文件树中选择文件。', { exact: true })).toBeVisible();
});

test('the divider drags the tree within its bounds; the tree hides and comes back; both outlive a reload', async ({ page }) => {
  await signIn(page);
  await widestPanel(page);
  const section = '.file-ide-tree';
  // 30% of the 864px panel.
  expect(await width(page, section)).toBe(259);
  const box = (await treeHandle(page).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 100, box.y + box.height / 2, { steps: 4 });
  await page.mouse.up();
  expect(await width(page, section)).toBe(359);
  // The file keeps 360px: the tree stops at 864 − 360.
  await treeHandle(page).focus();
  await page.keyboard.press('End');
  expect(await width(page, section)).toBe(504);
  await page.keyboard.press('Home');
  expect(await width(page, section)).toBe(160);
  await page.keyboard.press('ArrowRight');
  expect(await width(page, section)).toBe(176);

  await row(page, 'README.md').click();
  await explorer(page).getByRole('button', { name: '隐藏文件树', exact: true }).click();
  await expect(tree(page)).toHaveCount(0);
  await expect(fileView(page)).toContainText('说明');
  // The file has the whole panel.
  expect(await width(page, '.file-ide-main')).toBeGreaterThanOrEqual(860);
  await shoot(page, 'after-1440-tree-hidden');
  await expect.poll(async () => {
    const { state } = await (await page.request.get(`${origin}/api/client-state`)).json();
    return [state.fileTreeWidth, state.fileTreeHidden];
  }).toEqual([176, true]);

  await page.reload();
  await expect(fileView(page)).toContainText('说明');
  await expect(tree(page)).toHaveCount(0);
  await explorer(page).getByRole('button', { name: '显示文件树', exact: true }).click();
  await expect(tree(page)).toBeVisible();
  expect(await width(page, section)).toBe(176);
  await expect(row(page, 'README.md')).toHaveAttribute('aria-current', 'true');
});

test('a narrow panel keeps one column; the widest panel splits at 1280 and 2560 without squeezing the center', async ({ page }) => {
  await savedPanelWidth(page, 389);
  await signIn(page);
  // One column at a dragged 389px: opening a file shows it instead of the tree.
  await row(page, 'README.md').click();
  await expect(tab(page, 'README.md')).toHaveAttribute('aria-selected', 'true');
  await expect(row(page, 'docs')).toBeHidden();
  await expect(treeHandle(page)).toHaveCount(0);
  await shoot(page, 'after-1440-narrow');
  await tab(page, 'work').click();
  await expect(row(page, 'README.md')).toHaveAttribute('aria-current', 'true');

  await page.setViewportSize({ width: 1280, height: 900 });
  await widestPanel(page);
  // 60% of 1280 is 768, but the center keeps 340px beside the rail (205) and its handle (5): 730.
  expect(await width(page, '.shell-panel-slot')).toBe(730);
  expect(await width(page, '.shell-center')).toBeGreaterThanOrEqual(340);
  await expect(tree(page)).toBeVisible();
  await expect(fileView(page)).toContainText('说明');
  await shoot(page, 'after-1280-max');

  await page.setViewportSize({ width: 2560, height: 1200 });
  await widestPanel(page);
  expect(await width(page, '.shell-panel-slot')).toBe(1536);
  await expect(tree(page)).toBeVisible();
  await shoot(page, 'after-2560-max');
  // A saved width past a smaller window's bound comes back within it.
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(() => width(page, '.shell-panel-slot')).toBe(864);
});

test('the entry opens a file, unfolds the tree to it, shows its tab and marks the line', async ({ page }) => {
  await signIn(page);
  await widestPanel(page);
  await filesTool(page).click();
  await expect(explorer(page)).toBeHidden();

  // The panel closed: the entry opens it.
  expect(await openInFiles(page, { sessionId: 'seed-pi', path: '/fixture/work/src/app/main.ts', line: 60 }))
    .toEqual({ ok: true, kind: 'file', path: 'src/app/main.ts' });
  await expect(explorer(page)).toBeVisible();
  await expect(filesTool(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(tab(page, 'main.ts')).toHaveAttribute('aria-selected', 'true');
  await expect(row(page, 'src')).toHaveAttribute('aria-expanded', 'true');
  await expect(row(page, 'app')).toHaveAttribute('aria-expanded', 'true');
  await expect(row(page, 'main.ts')).toHaveAttribute('aria-current', 'true');
  await expect(row(page, 'main.ts')).toBeInViewport();
  const mark = fileView(page).locator('.file-code-line-mark');
  await expect(mark).toBeInViewport();
  await expect(fileView(page).locator('.file-code-gutter [data-current-line]')).toHaveText('60');
  await shoot(page, 'after-1440-open-in-files-line');

  // Markdown with a line shows its source; editable text marks it in the editor (FILEEDIT), read-only text itself.
  expect(await openInFiles(page, { sessionId: 'seed-pi', path: 'docs/guide.md', line: 5 })).toEqual({ ok: true, kind: 'file', path: 'docs/guide.md' });
  await expect(tab(page, 'guide.md')).toHaveAttribute('aria-selected', 'true');
  await expect(fileView(page).getByRole('button', { name: '源码', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(fileView(page).locator('.file-code-gutter [data-current-line]')).toHaveText('5');
  expect(await openInFiles(page, { sessionId: 'seed-pi', path: './notes.txt', line: 70 })).toEqual({ ok: true, kind: 'file', path: 'notes.txt' });
  await expect(fileView(page).getByRole('textbox', { name: '编辑 notes.txt', exact: true })).toBeVisible();
  await expect(fileView(page).locator('.file-code-gutter [data-current-line]')).toHaveText('70');
  await expect(fileView(page).locator('.file-code-line-mark')).toBeInViewport();
  expect(await openInFiles(page, { sessionId: 'seed-pi', path: 'mixed.log', line: 70 })).toEqual({ ok: true, kind: 'file', path: 'mixed.log' });
  await expect(fileView(page).locator('mark.file-text-line')).toHaveText('第 70 行日志');
  await expect(fileView(page).locator('mark.file-text-line')).toBeInViewport();
  // A line past the end is said, not marked.
  expect(await openInFiles(page, { sessionId: 'seed-pi', path: 'src/app/util.ts', line: 9 })).toEqual({ ok: true, kind: 'file', path: 'src/app/util.ts' });
  await expect(fileView(page).getByText('第 9 行超出文件范围（共 1 行）。', { exact: true })).toBeVisible();
  await expect(fileView(page).locator('.file-code-line-mark')).toHaveCount(0);

  // A directory unfolds; a missing or outside path changes nothing.
  await row(page, 'docs').click();
  await expect(row(page, 'guide.md')).toHaveCount(0);
  expect(await openInFiles(page, { sessionId: 'seed-pi', path: 'docs' })).toEqual({ ok: true, kind: 'directory', path: 'docs' });
  await expect(row(page, 'docs')).toHaveAttribute('aria-expanded', 'true');
  const before = await tabs(page).getByRole('tab').allTextContents();
  expect(await openInFiles(page, { sessionId: 'seed-pi', path: 'src/none.ts', line: 3 }))
    .toEqual({ ok: false, reason: 'missing', message: '会话目录里找不到 src/none.ts。' });
  expect(await openInFiles(page, { sessionId: 'seed-pi', path: '/etc/passwd' }))
    .toEqual({ ok: false, reason: 'outside', message: '/etc/passwd 不在会话目录内。' });
  expect(await openInFiles(page, { sessionId: 'seed-claude', path: 'a.ts' }))
    .toEqual({ ok: false, reason: 'no-session', message: '该会话没有在窗格中打开，无法在文件栏中显示 a.ts。' });
  expect(await tabs(page).getByRole('tab').allTextContents()).toEqual(before);
  await expect(tab(page, 'util.ts')).toHaveAttribute('aria-selected', 'true');
});

test('in one column the entry shows the file tab; the tree is already unfolded to it', async ({ page }) => {
  await savedPanelWidth(page, 389);
  await signIn(page);
  expect(await openInFiles(page, { sessionId: 'seed-pi', path: 'src/app/main.ts', line: 100 })).toEqual({ ok: true, kind: 'file', path: 'src/app/main.ts' });
  await expect(tab(page, 'main.ts')).toHaveAttribute('aria-selected', 'true');
  await expect(tab(page, 'main.ts')).toBeFocused();
  await expect(fileView(page).locator('.file-code-line-mark')).toBeInViewport();
  await shoot(page, 'after-1440-narrow-open-in-files');
  await tab(page, 'work').click();
  await expect(row(page, 'main.ts')).toHaveAttribute('aria-current', 'true');
  await expect(row(page, 'main.ts')).toBeInViewport();
});

test('the entry selects the pane that shows the session: the files panel follows the selected pane', async ({ page }) => {
  await savedPanelWidth(page, 389);
  await signIn(page);
  const selected = page.locator('.conversation-pane[data-selected="true"]');
  await selected.locator('summary[aria-label="窗格布局"]').click();
  await selected.getByRole('button', { name: '左右分屏', exact: true }).click();
  await expect(selected).toHaveAttribute('data-session', '');
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'Claude 历史' }).click();
  await expect(selected).toHaveAttribute('data-session', 'seed-claude');
  expect(await openInFiles(page, { sessionId: 'seed-pi', path: 'README.md' })).toEqual({ ok: true, kind: 'file', path: 'README.md' });
  await expect(selected).toHaveAttribute('data-session', 'seed-pi');
  await expect(tab(page, 'README.md')).toHaveAttribute('aria-selected', 'true');
  await expect(fileView(page)).toContainText('说明');
  await expect(page.locator('.conversation-pane[data-session="seed-claude"]')).toBeVisible();
});

test('a collapsed wide panel reopens beside the tree as it was', async ({ page }) => {
  await signIn(page);
  await widestPanel(page);
  await row(page, 'README.md').click();
  await filesTool(page).click();
  await expect(explorer(page)).toBeHidden();
  await filesTool(page).click();
  await expect(explorer(page).getByRole('button', { name: '关闭文件栏', exact: true })).toBeFocused();
  await expect(tree(page)).toBeVisible();
  await expect(row(page, 'README.md')).toHaveAttribute('aria-current', 'true');
  await expect(fileView(page)).toContainText('说明');
});

test.describe('phone 390', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  // A phone's files page (M-FILES, mobile-files.spec.ts): no tabs, one level at a time.
  test('a phone keeps one column, one level at a time; the entry opens the panel on the file', async ({ page }) => {
    const heading = (name: string) => explorer(page).getByRole('heading', { name, level: 2, exact: true });
    await signIn(page, { phone: true });
    await expect(heading('work')).toBeVisible();
    await expect(tabs(page)).toHaveCount(0);
    await expect(treeHandle(page)).toHaveCount(0);
    await row(page, 'README.md').tap();
    await expect(heading('README.md')).toBeVisible();
    await expect(row(page, 'docs')).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await shoot(page, 'after-390-phone');
    await explorer(page).getByRole('button', { name: '返回文件列表', exact: true }).tap();
    await explorer(page).getByRole('button', { name: '关闭文件栏', exact: true }).tap();
    await expect(explorer(page)).toBeHidden();
    expect(await openInFiles(page, { sessionId: 'seed-pi', path: 'notes.txt', line: 40 })).toEqual({ ok: true, kind: 'file', path: 'notes.txt' });
    await expect(explorer(page)).toBeVisible();
    await expect(heading('notes.txt')).toBeVisible();
    // Read only on a phone (polyforge#318), the line marked.
    await expect(fileView(page).locator('mark.file-text-line')).toBeInViewport();
    await expect(explorer(page).getByRole('button', { name: '编辑', exact: true })).toHaveCount(0);
    await shoot(page, 'after-390-phone-open-in-files');
  });
});
