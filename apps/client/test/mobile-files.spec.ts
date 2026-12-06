// carries: apps/client/src/renderer/FileExplorer.tsx, apps/client/src/renderer/FileView.tsx, apps/client/src/renderer/file-explorer.css, apps/client/src/renderer/file-view.css, apps/client/src/renderer/mobile-shell.ts, apps/client/src/renderer/file-download.ts, apps/client/src/renderer/save-file.ts
// The files panel as a phone's whole-screen page (dev.30 M-FILES; design client-phone-files, -file-view): the tree and
// a file — two levels the phone app's back steps out of one at a time; a phone only reads a file, one the host may
// replace too (polyforge#318: editing is a computer's or a tablet's); 「⋯ → 下载」 saves through the page's one save
// (save-file.ts): the app's saveFile where the app offers one (the app says where the file went), else the browser's
// downloads. Once per phone width (playwright.config.ts phone-*).
// Screenshots go to PF_MFILES_SHOTS when it is set.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { editableHost } from './file-edit-fixture.ts';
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

test('in the phone app the files page goes tree → file, reads the file only, and back steps out one level at a time', async ({ page }) => {
  await phoneApp(page, false);
  const saves = await editableHost(page, hostFiles());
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

  // The file, read only though the host may replace it: back, its name and path, ⋯; the rendered Markdown, no 编辑.
  await row(page, 'plan.md').tap();
  await expect(explorer(page).getByRole('heading', { name: 'plan.md', level: 2 })).toBeVisible();
  await expect(tree(page)).toBeHidden();
  await expect(explorer(page).getByRole('heading', { name: '计划', level: 1 })).toBeVisible();
  await expect(button(page, '编辑')).toHaveCount(0);
  await expect(explorer(page).getByRole('textbox')).toHaveCount(0);
  for (const control of await Promise.all([box(button(page, '返回文件列表')), box(more(page))])) {
    expect(control.x + control.width).toBeLessThanOrEqual(width);
  }
  await shot(page, 'mfiles-02-view');
  // Its source, from ⋯, is read only too.
  await more(page).tap();
  await explorer(page).getByRole('menuitem', { name: '显示源码', exact: true }).tap();
  await expect(explorer(page).getByText('第一步')).toBeVisible();
  await expect(explorer(page).getByRole('textbox')).toHaveCount(0);
  expect(saves).toEqual([]);

  // The panel closed meanwhile reopens on the same file.
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true }).tap();
  await expect(explorer(page)).toBeHidden();
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true }).tap();
  await expect(explorer(page).getByRole('heading', { name: 'plan.md', level: 2 })).toBeVisible();

  // Back: the file → the tree (its row marked), the tree → the panel closes.
  expect(await back(page)).toBe(true);
  await expect(tree(page)).toBeVisible();
  await expect(row(page, 'plan.md')).toHaveAttribute('aria-current', 'true');
  expect(await back(page)).toBe(true);
  await expect(explorer(page)).toBeHidden();
});

// A phone app turned sideways is wider than the phone layout (700 px) and still a phone: it reads a file only.
test('in the phone app turned sideways a file is still read only', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone-390', 'one landscape size');
  await page.setViewportSize({ width: 844, height: 390 });
  await phoneApp(page, false);
  await editableHost(page, hostFiles());
  await openFiles(page);
  await expect(explorer(page)).toHaveAttribute('data-phone', 'true');
  await row(page, 'main.ts').tap();
  await expect(explorer(page).getByRole('heading', { name: 'main.ts', level: 2 })).toBeVisible();
  await expect(explorer(page).getByText('export const answer')).toBeVisible();
  await expect(button(page, '编辑')).toHaveCount(0);
  await expect(explorer(page).getByRole('textbox')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(844);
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

// A touch screen wider than a phone edits (a tablet in a browser); left unsaved as it turns into a phone's width, the
// file says so on the phone and is saved or dropped from there — the edit is not left where nobody sees it.
test('in a touch browser a file edited wider than a phone and left unsaved says so at a phone\'s width, saved from there', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone-390', 'one size');
  const files = hostFiles();
  const saves = await editableHost(page, files);
  await page.setViewportSize({ width: 900, height: 700 });
  await openFiles(page);
  await row(page, 'main.ts').click();
  await explorer(page).getByRole('textbox', { name: '编辑 main.ts', exact: true }).fill('export const answer = 43;\n');
  await page.setViewportSize({ width: 390, height: 844 });
  const note = explorer(page).getByRole('status').filter({ hasText: '未保存的修改' });
  await expect(note).toBeVisible();
  await expect(explorer(page).getByRole('img', { name: '未保存' })).toBeVisible();
  await note.getByRole('button', { name: '保存修改', exact: true }).tap();
  await expect.poll(() => saves.map(save => [save.path, save.text, save.status])).toEqual([['main.ts', 'export const answer = 43;\n', 200]]);
  await expect(note).toHaveCount(0);
});
