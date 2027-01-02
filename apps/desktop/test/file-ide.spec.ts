// carries: apps/station/src/faces/files.ts, packages/ui/src/files/FileTree.tsx, packages/ui/src/files/FileTreePopover.tsx, packages/ui/src/files/FileExplorer.tsx, packages/ui/src/files/FileView.tsx, packages/ui/src/files/file-explorer.css, packages/ui/src/files/file-view.css, packages/ui/src/kit/open-in-files.ts, apps/desktop/src/renderer/useDesktopFiles.ts, apps/desktop/src/renderer/pages/DesktopFiles.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/kit/client-state.ts, packages/files/src/files.ts
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { build } from 'vite';
import type { OpenInFilesRequest, OpenInFilesResult } from '@polyforge/ui/kit/browser';
import { fileHost } from './file-host-fixture.ts';
import { signIn } from './page-fixture.ts';

const shots = process.env.PF_FILEIDE_SHOTS;
const host = fileHost({ async assets(info) {
  const assets = join(info.project.outputDir, 'file-ide-fixture', 'assets');
  const probe = resolve('test/open-in-files-probe.tsx');
  await build({ configFile: false, root: resolve('src/renderer'), base: './', logLevel: 'warn', build: { outDir: assets, emptyOutDir: true },
    plugins: [react(), { name: 'open-in-files-probe', enforce: 'pre',
      resolveId: (id, importer) => id === '@polyforge/ui/kit/browser' && importer?.endsWith('/App.tsx') ? probe : undefined }] });
  return assets;
} });

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const fileButton = (page: Page) => rail(page).locator('.shell-projects-heading').getByRole('button', { name: '文件', exact: true });
const selected = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const paneFileTab = (page: Page, name: string) => selected(page).locator('.pane-tab[data-kind="file"]').getByRole('tab', { name, exact: true });
const paneFileView = (page: Page) => selected(page).locator('.file-view');
const popover = (page: Page) => page.getByRole('dialog', { name: '文件', exact: true });
const popRow = (page: Page, name: string) => popover(page).getByRole('button', { name, exact: true });
const explorer = (page: Page) => page.getByRole('complementary', { name: '文件', exact: true });
const row = (page: Page, name: string) => explorer(page).getByRole('button', { name, exact: true });
const tabs = (page: Page) => explorer(page).getByRole('tablist', { name: '文件标签', exact: true });
const fileView = (page: Page) => explorer(page).locator('.file-view');
const filesTool = (page: Page) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true });
const treeHandle = (page: Page) => explorer(page).getByRole('separator', { name: '调整文件树宽度', exact: true });
const openInFiles = (page: Page, request: OpenInFilesRequest) => page.evaluate(value =>
  (window as unknown as { __openInFiles: (request: OpenInFilesRequest) => Promise<OpenInFilesResult> }).__openInFiles(value), request);

async function shoot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}.png`) });
}

async function openSession(page: Page) {
  await signIn(page, host);
  await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-pi');
}

async function openPanel(page: Page, { phone = false } = {}) {
  await signIn(page, host);
  if (phone) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-pi');
  await filesTool(page).click();
  await expect(row(page, 'docs')).toBeVisible();
}

const code = Array.from({ length: 120 }, (_, index) => `export const value${index + 1} = ${index + 1};`).join('\n');

test.use({ viewport: { width: 1440, height: 900 } });
test.beforeEach(async ({ page }) => {
  host.put('src/app/main.ts', `${code}\n`);
  host.put('src/app/util.ts', 'export const util = 1;\n');
  host.put('docs/guide.md', '# 指南\n\n第一段。\n\n## 第二节\n\n第二段。\n');
  host.put('notes.txt', Array.from({ length: 80 }, (_, index) => `第 ${index + 1} 行笔记`).join('\n'));
  host.put('mixed.log', `第 1 行日志\r\n${Array.from({ length: 79 }, (_, index) => `第 ${index + 2} 行日志`).join('\n')}`);
  host.put('README.md', '# 说明\n');
  await host.reset(page);
});

test('the entry opens a file in the session pane at its line, reveals it on next tree open, and opens the floating tree on a directory', async ({ page }) => {
  await openSession(page);

  expect(await openInFiles(page, { sessionId: 'seed-pi', path: '/fixture/work/src/app/main.ts', line: 60 }))
    .toEqual({ ok: true, kind: 'file', path: 'src/app/main.ts' });
  await expect(paneFileTab(page, 'main.ts')).toHaveAttribute('aria-selected', 'true');
  await expect(paneFileView(page).locator('.file-code-line-mark')).toBeInViewport();
  await expect(paneFileView(page).locator('.file-code-gutter [data-current-line]')).toHaveText('60');
  await shoot(page, 'after-1440-open-in-files-line');

  await fileButton(page).click();
  await expect(popover(page)).toBeVisible();
  await expect(popRow(page, 'src')).toHaveAttribute('aria-expanded', 'true');
  await expect(popRow(page, 'app')).toHaveAttribute('aria-expanded', 'true');
  await expect(popRow(page, 'main.ts')).toHaveAttribute('aria-current', 'true');
  await expect(popRow(page, 'main.ts')).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(popover(page)).toHaveCount(0);

  await selected(page).getByRole('tab', { name: 'Pi 历史', exact: true }).click();
  expect(await openInFiles(page, { sessionId: 'seed-pi', path: 'docs/guide.md', line: 5 })).toEqual({ ok: true, kind: 'file', path: 'docs/guide.md' });
  await expect(paneFileTab(page, 'guide.md')).toHaveAttribute('aria-selected', 'true');
  await expect(paneFileView(page).getByRole('button', { name: '源码', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(paneFileView(page).locator('.file-code-gutter [data-current-line]')).toHaveText('5');

  await fileButton(page).click();
  await expect(popRow(page, 'docs')).toHaveAttribute('aria-expanded', 'true');
  await expect(popRow(page, 'guide.md')).toHaveAttribute('aria-current', 'true');
  await popRow(page, 'docs').click();
  await expect(popRow(page, 'guide.md')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await selected(page).getByRole('tab', { name: 'Pi 历史', exact: true }).click();
  expect(await openInFiles(page, { sessionId: 'seed-pi', path: 'docs' })).toEqual({ ok: true, kind: 'directory', path: 'docs' });
  await expect(popover(page)).toBeVisible();
  await expect(popRow(page, 'docs')).toHaveAttribute('aria-expanded', 'true');
  await expect(popRow(page, 'docs')).toBeInViewport();
  await page.keyboard.press('Escape');

  await selected(page).getByRole('tab', { name: 'Pi 历史', exact: true }).click();
  expect(await openInFiles(page, { sessionId: 'seed-pi', path: './notes.txt', line: 70 })).toEqual({ ok: true, kind: 'file', path: 'notes.txt' });
  await expect(paneFileView(page).getByRole('textbox', { name: '编辑 notes.txt', exact: true })).toBeVisible();
  await expect(paneFileView(page).locator('.file-code-gutter [data-current-line]')).toHaveText('70');
  await expect(paneFileView(page).locator('.file-code-line-mark')).toBeInViewport();

  await selected(page).getByRole('tab', { name: 'Pi 历史', exact: true }).click();
  expect(await openInFiles(page, { sessionId: 'seed-pi', path: 'mixed.log', line: 70 })).toEqual({ ok: true, kind: 'file', path: 'mixed.log' });
  await expect(paneFileView(page).locator('mark.file-text-line')).toHaveText('第 70 行日志');
  await expect(paneFileView(page).locator('mark.file-text-line')).toBeInViewport();

  await selected(page).getByRole('tab', { name: 'Pi 历史', exact: true }).click();
  expect(await openInFiles(page, { sessionId: 'seed-pi', path: 'src/app/util.ts', line: 9 })).toEqual({ ok: true, kind: 'file', path: 'src/app/util.ts' });
  await expect(paneFileView(page).getByText('第 9 行超出文件范围（共 1 行）。', { exact: true })).toBeVisible();
  await expect(paneFileView(page).locator('.file-code-line-mark')).toHaveCount(0);

  await selected(page).getByRole('tab', { name: 'Pi 历史', exact: true }).click();
  const before = await selected(page).locator('.pane-tab[data-kind="file"]').getByRole('tab').allTextContents();
  expect(await openInFiles(page, { sessionId: 'seed-pi', path: 'src/none.ts', line: 3 }))
    .toEqual({ ok: false, reason: 'missing', message: '会话目录里找不到 src/none.ts。' });
  expect(await openInFiles(page, { sessionId: 'seed-pi', path: '/etc/passwd' }))
    .toEqual({ ok: false, reason: 'outside', message: '/etc/passwd 不在会话目录内。' });
  expect(await openInFiles(page, { sessionId: 'seed-claude', path: 'a.ts' }))
    .toEqual({ ok: false, reason: 'no-session', message: '该会话没有在窗格中打开，无法在文件栏中显示 a.ts。' });
  expect(await selected(page).locator('.pane-tab[data-kind="file"]').getByRole('tab').allTextContents()).toEqual(before);
});

test('the entry opens the file tab in the pane that shows the session', async ({ page }) => {
  await openSession(page);
  await selected(page).locator('summary[aria-label="窗格布局"]').click();
  await selected(page).getByRole('button', { name: '左右分屏', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', '');
  await rail(page).getByRole('button', { name: 'Claude 历史' }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-claude');

  expect(await openInFiles(page, { sessionId: 'seed-pi', path: 'README.md' })).toEqual({ ok: true, kind: 'file', path: 'README.md' });
  const leftPane = page.locator('.conversation-pane').nth(0);
  await expect(leftPane).toHaveAttribute('data-selected', 'true');
  await expect(leftPane.locator('.pane-tab[data-kind="file"]').getByRole('tab', { name: 'README.md', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(leftPane.locator('.file-view')).toContainText('说明');
  await expect(page.locator('.conversation-pane[data-session="seed-claude"]')).toBeVisible();
});

test.describe('phone 390', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('a phone keeps one column, one level at a time; the entry opens the panel on the file', async ({ page }) => {
    const heading = (name: string) => explorer(page).getByRole('heading', { name, level: 2, exact: true });
    await openPanel(page, { phone: true });
    await expect(heading('文件')).toBeVisible();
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
    await expect(fileView(page).locator('mark.file-text-line')).toBeInViewport();
    await expect(explorer(page).getByRole('button', { name: '编辑', exact: true })).toHaveCount(0);
    await shoot(page, 'after-390-phone-open-in-files');
  });
});
