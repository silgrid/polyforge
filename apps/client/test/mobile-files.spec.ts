// carries: apps/client/src/renderer/FileExplorer.tsx, apps/client/src/renderer/FileView.tsx, apps/client/src/renderer/FileEditor.tsx, apps/client/src/renderer/file-explorer.css, apps/client/src/renderer/file-view.css, apps/client/src/renderer/file-edit.css, apps/client/src/renderer/mobile-shell.ts, apps/client/src/renderer/file-download.ts, apps/client/src/renderer/save-file.ts
// The files panel as a phone's whole-screen page (dev.30 M-FILES; design client-phone-files, -file-view, -file-edit):
// the tree, a file, its editor — three levels the phone app's back steps out of one at a time, an unsaved edit asking
// first; the editor's one-row toolbar (保存, 撤销, 重做, 缩进, 减少缩进) keeps the keyboard up; 「⋯ → 下载」 saves
// through the page's one save (save-file.ts): the app's saveFile where the app offers one (the app says where the file
// went), else the browser's downloads. Once per phone width (playwright.config.ts phone-*).
// Screenshots go to PF_MFILES_SHOTS when it is set.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { editableHost, version } from './file-edit-fixture.ts';
import type { HostFile } from './file-edit-fixture.ts';

declare global {
  interface Window {
    __pfBack?: () => boolean;
    __fileSaves: { url?: string; name: string; mime: string }[];
    __fileSaveAnswer: unknown;
  }
}

const explorer = (page: Page) => page.getByRole('complementary', { name: '文件', exact: true });
const tree = (page: Page) => explorer(page).getByRole('navigation', { name: '项目文件树' });
const row = (page: Page, name: string) => tree(page).getByRole('button', { name, exact: true });
const button = (page: Page, name: string) => explorer(page).getByRole('button', { name, exact: true });
/** The file's ⋯ (a <summary>, which has no button role). */
const more = (page: Page) => explorer(page).locator('summary[aria-label="更多操作"]');
const toolbar = (page: Page) => explorer(page).getByRole('toolbar', { name: '编辑工具' });
const editor = (page: Page, name: string) => explorer(page).getByRole('textbox', { name: `编辑 ${name}`, exact: true });
const confirmDiscard = (page: Page) => page.getByRole('dialog', { name: '放弃未保存的修改？' });
const back = (page: Page) => page.evaluate(() => window.__pfBack!());

const plan = '# 计划\n\n- 第一步\n';
const hostFiles = (): Record<string, HostFile> => ({ 'plan.md': { text: plan }, 'main.ts': { text: 'export const answer = 42;\n' } });

/**
 * The Android app's bridge: platform, version and the back button (mobile-shell.spec.ts), with `saveFile` when `saves`:
 * it records each call and answers window.__fileSaveAnswer.
 */
async function phoneApp(page: Page, saves: boolean) {
  await page.addInitScript(saves => {
    window.__fileSaves = [];
    window.__fileSaveAnswer = { ok: true };
    Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({
      platform: 'android', version: '0.3.0-test',
      onBack(listener: () => boolean) {
        window.__pfBack = listener;
        return () => { if (window.__pfBack === listener) window.__pfBack = undefined; };
      },
      ...saves ? {
        async saveFile(source: { url?: string }, name: string, mime: string) {
          window.__fileSaves.push({ url: source.url, name, mime });
          return window.__fileSaveAnswer;
        },
      } : {},
    }) });
  }, saves);
}

/** The host's download route for the seeded Pi session: its 1-byte probe, then the whole file as an attachment. */
async function routeDownloads(page: Page, files: Record<string, HostFile>) {
  await page.route(/\/api\/sessions\/seed-pi\/file-download\?/, route => {
    const path = new URL(route.request().url()).searchParams.get('path') ?? '';
    const found = files[path];
    if (!found) return route.fulfill({ status: 404, json: { error: 'Fixture file not found' } });
    const body = Buffer.from(found.text);
    if (route.request().headers().range === 'bytes=0-0') {
      return route.fulfill({ status: 206, body: body.subarray(0, 1), headers: { 'content-range': `bytes 0-0/${body.length}` } });
    }
    return route.fulfill({ body, headers: { 'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path)}` } });
  });
}

/** Signs in, opens the seeded Pi session and its files page. */
async function openFiles(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  // The session list is a drawer at a phone's width, a sidebar in a phone app turned sideways.
  const session = page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ });
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  if (!(await session.isVisible())) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await session.click();
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true }).click();
  await expect(tree(page)).toBeVisible();
}

async function shot(page: Page, name: string) {
  const dir = process.env.PF_MFILES_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}-${page.viewportSize()!.width}.png`), animations: 'disabled' });
}

async function box(locator: Locator) {
  const found = await locator.boundingBox();
  expect(found, String(locator)).not.toBeNull();
  return found!;
}

test.describe.configure({ timeout: 60_000 });
test.beforeEach(async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 844 });
});

test('in the phone app the files page goes tree → file → editor, and back steps out one level at a time', async ({ page }) => {
  await phoneApp(page, false);
  const files = hostFiles();
  const saves = await editableHost(page, files);
  await openFiles(page);
  const width = page.viewportSize()!.width;

  // The tree: the whole width below the top bar, finger-sized rows, no tabs.
  const panel = await box(explorer(page));
  expect(panel.x).toBe(0);
  expect(panel.width).toBe(width);
  expect(panel.y).toBe((await box(page.locator('.shell-topbar'))).y + (await box(page.locator('.shell-topbar'))).height);
  await expect(explorer(page).getByRole('tab')).toHaveCount(0);
  await expect(explorer(page).getByRole('heading', { name: 'work', level: 2 })).toBeVisible();
  expect((await box(row(page, 'plan.md'))).height).toBeGreaterThanOrEqual(44);
  await shot(page, 'mfiles-01-tree');

  // The file, read-only: back, its name and path, 编辑, ⋯; the rendered Markdown.
  await row(page, 'plan.md').tap();
  await expect(explorer(page).getByRole('heading', { name: 'plan.md', level: 2 })).toBeVisible();
  await expect(tree(page)).toBeHidden();
  await expect(explorer(page).getByRole('heading', { name: '计划', level: 1 })).toBeVisible();
  await expect(explorer(page).getByRole('textbox')).toHaveCount(0);
  for (const control of await Promise.all([box(button(page, '返回文件列表')), box(button(page, '编辑')), box(more(page))])) {
    expect(control.x + control.width).toBeLessThanOrEqual(width);
  }
  await shot(page, 'mfiles-02-view');
  expect(await back(page)).toBe(true);
  await expect(tree(page)).toBeVisible();
  await expect(row(page, 'plan.md')).toHaveAttribute('aria-current', 'true');

  // The editor: one row of tools under the header, all of them in sight and finger-sized; 保存 waits for a change.
  await row(page, 'plan.md').tap();
  await button(page, '编辑').tap();
  const input = editor(page, 'plan.md');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(plan);
  const tools = ['保存', '撤销', '重做', '缩进', '减少缩进'];
  await expect(toolbar(page).getByRole('button')).toHaveText(tools);
  const boxes = await Promise.all(tools.map(name => box(toolbar(page).getByRole('button', { name, exact: true }))));
  for (const [index, tool] of boxes.entries()) {
    expect(tool.y, tools[index]).toBe(boxes[0].y);
    expect(tool.height, tools[index]).toBeGreaterThanOrEqual(44);
    expect(tool.x + tool.width, tools[index]).toBeLessThanOrEqual(width);
  }
  await expect(toolbar(page).getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  await expect(explorer(page).getByText('编辑中', { exact: true })).toBeVisible();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('- 第二步');
  await expect(explorer(page).getByText('有未保存的修改', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  await shot(page, 'mfiles-03-edit');

  // Back with an unsaved edit asks first; back again keeps editing.
  expect(await back(page)).toBe(true);
  await expect(confirmDiscard(page)).toBeVisible();
  await shot(page, 'mfiles-04-discard');
  expect(await back(page)).toBe(true);
  await expect(confirmDiscard(page)).toBeHidden();
  await expect(input).toHaveValue(`${plan}- 第二步`);
  // 完成 asks too; 放弃修改 drops the edit and shows the file as it is.
  await button(page, '完成').tap();
  await confirmDiscard(page).getByRole('button', { name: '放弃修改', exact: true }).tap();
  await expect(button(page, '编辑')).toBeVisible();
  await expect(explorer(page).getByRole('textbox')).toHaveCount(0);
  await expect(explorer(page).getByText('第二步')).toHaveCount(0);
  expect(saves).toEqual([]);

  // Saved, 完成 goes back to the file without asking.
  await button(page, '编辑').tap();
  await expect(input).toHaveValue(plan);
  await page.keyboard.press('Control+End');
  await page.keyboard.type('- 第二步');
  await toolbar(page).getByRole('button', { name: '保存', exact: true }).tap();
  await expect(explorer(page).getByText('已保存', { exact: true })).toBeVisible();
  expect(saves).toEqual([{ path: 'plan.md', text: `${plan}- 第二步`, match: `"${version(plan)}"`, status: 200 }]);
  await button(page, '完成').tap();
  await expect(confirmDiscard(page)).toHaveCount(0);
  await expect(explorer(page).getByText('第二步')).toBeVisible();

  // The panel closed meanwhile reopens on the same file.
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true }).tap();
  await expect(explorer(page)).toBeHidden();
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true }).tap();
  await expect(explorer(page).getByRole('heading', { name: 'plan.md', level: 2 })).toBeVisible();

  // Back: the editor → the file (above), the file → the tree, the tree → the panel closes.
  await button(page, '编辑').tap();
  expect(await back(page)).toBe(true);
  await expect(button(page, '编辑')).toBeVisible();
  expect(await back(page)).toBe(true);
  await expect(tree(page)).toBeVisible();
  expect(await back(page)).toBe(true);
  await expect(explorer(page)).toBeHidden();
});

// A phone app turned sideways is wider than the phone layout (700 px) and still a phone: the editor keeps the 16 px text
// a focused field needs there (WebKit zooms the page into a smaller one).
test('in the phone app turned sideways the editor still has 16 px text and its one row of tools', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone-390', 'one landscape size');
  await page.setViewportSize({ width: 844, height: 390 });
  await phoneApp(page, false);
  await editableHost(page, hostFiles());
  await openFiles(page);
  await expect(explorer(page)).toHaveAttribute('data-phone', 'true');
  await row(page, 'plan.md').tap();
  await button(page, '编辑').tap();
  const input = editor(page, 'plan.md');
  await expect(input).toBeFocused();
  for (const layer of [input, explorer(page).locator('.file-editor-layer')]) {
    expect(await layer.evaluate(element => getComputedStyle(element).fontSize)).toBe('16px');
    expect(await layer.evaluate(element => getComputedStyle(element).lineHeight)).toBe('22px');
  }
  await expect(toolbar(page).getByRole('button')).toHaveCount(5);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(844);
});

test('the editor\'s tools keep the keyboard up: 撤销, 重做, 缩进 and 减少缩进 act on the text without taking the focus', async ({ page }) => {
  await phoneApp(page, false);
  await editableHost(page, hostFiles());
  await openFiles(page);
  await row(page, 'main.ts').tap();
  await button(page, '编辑').tap();
  const input = editor(page, 'main.ts');
  await expect(input).toBeFocused();
  const tool = (name: string) => toolbar(page).getByRole('button', { name, exact: true });

  // One typed character is one step of the browser's undo (how it groups longer typing is its own).
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await expect(input).toHaveValue('export const answer = 42;!\n');
  await tool('撤销').tap();
  await expect(input).toHaveValue('export const answer = 42;\n');
  await expect(input).toBeFocused();
  await tool('重做').tap();
  await expect(input).toHaveValue('export const answer = 42;!\n');
  await expect(input).toBeFocused();
  await tool('缩进').tap();
  await expect(input).toHaveValue(/^[ \t]+export const answer = 42;!\n$/);
  await expect(input).toBeFocused();
  await tool('减少缩进').tap();
  await expect(input).toHaveValue('export const answer = 42;!\n');
  await expect(input).toBeFocused();
  await shot(page, 'mfiles-05-tools');
});

test('in the phone app 「⋯ → 下载」 hands the app the host route, which says where the file went; its failure reads on the page', async ({ page }) => {
  await phoneApp(page, true);
  const files = hostFiles();
  await editableHost(page, files);
  await routeDownloads(page, files);
  let downloads = 0;
  page.on('download', () => { downloads++; });
  await openFiles(page);
  await row(page, 'plan.md').tap();

  // ⋯: the other view, 下载, 插入到草稿, 复制路径; back closes the menu before it leaves the file.
  await more(page).tap();
  const menu = explorer(page).getByRole('menu', { name: '更多操作' });
  await expect(menu.getByRole('menuitem')).toHaveText(['显示源码', '下载', '插入到草稿', '复制路径']);
  for (const item of await menu.getByRole('menuitem').all()) expect((await box(item)).height).toBeGreaterThanOrEqual(44);
  await shot(page, 'mfiles-06-menu');
  expect(await back(page)).toBe(true);
  await expect(menu).toBeHidden();
  await expect(explorer(page).getByRole('heading', { name: 'plan.md', level: 2 })).toBeVisible();

  // 显示源码 shows the text read-only; 显示预览 renders it again.
  await more(page).tap();
  await menu.getByRole('menuitem', { name: '显示源码', exact: true }).tap();
  await expect(explorer(page).locator('.file-code')).toContainText('- 第一步');
  await expect(explorer(page).getByRole('textbox')).toHaveCount(0);
  await more(page).tap();
  await menu.getByRole('menuitem', { name: '显示预览', exact: true }).tap();
  await expect(explorer(page).getByRole('heading', { name: '计划', level: 1 })).toBeVisible();

  await more(page).tap();
  await menu.getByRole('menuitem', { name: '下载', exact: true }).tap();
  await expect.poll(() => page.evaluate(() => window.__fileSaves)).toEqual([
    { url: `/api/sessions/seed-pi/file-download?${new URLSearchParams({ path: 'plan.md' })}`, name: 'plan.md', mime: '' },
  ]);
  // The app tells (Android's 「已存到「下载」 · 打开」, the iPhone's share sheet): the page adds nothing.
  await expect(explorer(page).getByRole('alert')).toHaveCount(0);
  await expect(explorer(page).getByText('已开始下载')).toHaveCount(0);

  await page.evaluate(() => { window.__fileSaveAnswer = { ok: false, code: 'failed', message: '无法写入文件，未能保存。' }; });
  await more(page).tap();
  await menu.getByRole('menuitem', { name: '下载', exact: true }).tap();
  await expect(explorer(page).getByRole('alert')).toHaveText('无法下载 plan.md：无法写入文件，未能保存。');
  await expect(explorer(page).getByRole('alert')).toBeInViewport();
  await shot(page, 'mfiles-07-save-failed');
  // A closed share sheet says nothing.
  await page.evaluate(() => { window.__fileSaveAnswer = { ok: false, code: 'cancelled', message: '已取消。' }; });
  await more(page).tap();
  await menu.getByRole('menuitem', { name: '下载', exact: true }).tap();
  await expect.poll(() => page.evaluate(() => window.__fileSaves.length)).toBe(3);
  await expect(explorer(page).getByRole('alert')).toHaveCount(0);
  expect(downloads).toBe(0);
});

test('in a phone\'s browser 「⋯ → 下载」 hands the file to the browser\'s downloads', async ({ page }) => {
  const files = hostFiles();
  await editableHost(page, files);
  await routeDownloads(page, files);
  await openFiles(page);
  await row(page, 'plan.md').tap();
  await more(page).tap();
  const [download] = await Promise.all([page.waitForEvent('download'),
    explorer(page).getByRole('menu', { name: '更多操作' }).getByRole('menuitem', { name: '下载', exact: true }).tap()]);
  expect(download.suggestedFilename()).toBe('plan.md');
  await expect(explorer(page).getByRole('status').filter({ hasText: '已开始下载 plan.md。' })).toHaveCount(1);
  await expect(explorer(page).getByRole('alert')).toHaveCount(0);
});
