// carries: packages/ui/src/files/FileExplorer.tsx, packages/ui/src/files/FileView.tsx, packages/ui/src/files/file-explorer.css, packages/ui/src/files/file-view.css, packages/ui/src/kit/mobile-shell.ts, packages/ui/src/kit/file-download.ts, packages/ui/src/kit/save-file.ts
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { fakeAndroidApp, pressBack } from './fake-bridges.ts';
import { expectFinger } from './finger-target.ts';
import { editableHost } from './file-edit-fixture.ts';
import type { HostFile } from './file-edit-fixture.ts';
import { work } from './file-explorer-fixture.ts';
import { signIn } from './page-fixture.ts';

declare global {
  interface Window {
    __fileSaves: { url?: string; name: string; mime: string }[];
    __fileSaveAnswer: unknown;
  }
}

const explorer = (page: Page) => page.getByRole('complementary', { name: '文件', exact: true });
const tree = (page: Page) => explorer(page).getByRole('navigation', { name: '项目文件树' });
const row = (page: Page, name: string) => tree(page).getByRole('button', { name, exact: true });
const button = (page: Page, name: string) => explorer(page).getByRole('button', { name, exact: true });
const more = (page: Page) => explorer(page).locator('summary[aria-label="更多操作"]');

const plan = '# 计划\n\n- 第一步\n';
const hostFiles = (): Record<string, HostFile> => ({ 'plan.md': { text: plan }, 'main.ts': { text: 'export const answer = 42;\n' } });

const phoneApp = (page: Page, saves: boolean) => fakeAndroidApp(page, (_app, saves) => {
  window.__fileSaves = [];
  window.__fileSaveAnswer = { ok: true };
  if (saves) return { async saveFile(source: { url?: string }, name: string, mime: string) {
    window.__fileSaves.push({ url: source.url, name, mime });
    return window.__fileSaveAnswer;
  } };
}, saves);

async function routeDownloads(page: Page, files: Record<string, HostFile>) {
  await page.route(/\/api\/sessions\/(?:seed-pi|workspace-\w+)\/file-download\?/, route => {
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

async function openFiles(page: Page) {
  await signIn(page);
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

  const panel = await box(explorer(page));
  expect(panel.x).toBe(0);
  expect(panel.width).toBe(width);
  expect(panel.y).toBe((await box(page.locator('.shell-topbar'))).y + (await box(page.locator('.shell-topbar'))).height);
  await expect(explorer(page).getByRole('tab')).toHaveCount(0);
  await expect(explorer(page).getByRole('heading', { name: '文件', level: 2 })).toBeVisible();
  await expectFinger(row(page, 'plan.md'), { box: 40 });
  await shot(page, 'mfiles-01-tree');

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
  await more(page).tap();
  await explorer(page).getByRole('menuitem', { name: '显示源码', exact: true }).tap();
  await expect(explorer(page).getByText('第一步')).toBeVisible();
  await expect(explorer(page).getByRole('textbox')).toHaveCount(0);
  expect(saves).toEqual([]);

  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true }).tap();
  await expect(explorer(page)).toBeHidden();
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true }).tap();
  await expect(explorer(page).getByRole('heading', { name: 'plan.md', level: 2 })).toBeVisible();

  expect(await pressBack(page)).toBe(true);
  await expect(tree(page)).toBeVisible();
  await expect(row(page, 'plan.md')).toHaveAttribute('aria-current', 'true');
  expect(await pressBack(page)).toBe(true);
  await expect(explorer(page)).toBeHidden();
});

test('in the phone app a second tap or back closes a file\'s menu, back then the files page', async ({ page }) => {
  await phoneApp(page, false);
  await editableHost(page, hostFiles());
  await openFiles(page);
  const menu = page.getByRole('menu', { name: 'plan.md 的操作' });
  const trigger = tree(page).getByRole('button', { name: 'plan.md 的操作' });
  await trigger.tap();
  await expect(menu).toBeVisible();
  await trigger.tap();
  await expect(menu).toHaveCount(0);
  await trigger.tap();
  await expect(menu).toBeVisible();
  expect(await pressBack(page)).toBe(true);
  await expect(menu).toHaveCount(0);
  await expect(tree(page)).toBeVisible();
  expect(await pressBack(page)).toBe(true);
  await expect(explorer(page)).toBeHidden();
});

test('in the phone app turned sideways a file is still read only @phone-390-only', async ({ page }) => {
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

test('in the phone app 「⋯ → 下载」 hands the app the host route, which says where the file went; its failure reads on the page @phone-390-only', async ({ page }) => {
  await phoneApp(page, true);
  const files = hostFiles();
  await editableHost(page, files);
  await routeDownloads(page, files);
  let downloads = 0;
  page.on('download', () => { downloads++; });
  await openFiles(page);
  await row(page, 'plan.md').tap();

  await more(page).tap();
  const menu = explorer(page).getByRole('menu', { name: '更多操作' });
  await expect(menu.getByRole('menuitem')).toHaveText(['显示源码', '下载', '插入到草稿', '复制路径']);
  for (const item of await menu.getByRole('menuitem').all()) expect((await box(item)).height).toBeGreaterThanOrEqual(44);
  await shot(page, 'mfiles-06-menu');
  expect(await pressBack(page)).toBe(true);
  await expect(menu).toBeHidden();
  await expect(explorer(page).getByRole('heading', { name: 'plan.md', level: 2 })).toBeVisible();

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
    { url: `/api/sessions/${work}/file-download?${new URLSearchParams({ path: 'plan.md' })}`, name: 'plan.md', mime: '' },
  ]);
  await expect(explorer(page).getByRole('alert')).toHaveCount(0);
  await expect(explorer(page).getByText('已开始下载')).toHaveCount(0);

  await page.evaluate(() => { window.__fileSaveAnswer = { ok: false, code: 'failed', message: '无法写入文件，未能保存。' }; });
  await more(page).tap();
  await menu.getByRole('menuitem', { name: '下载', exact: true }).tap();
  await expect(explorer(page).getByRole('alert')).toHaveText('无法下载 plan.md：无法写入文件，未能保存。');
  await expect(explorer(page).getByRole('alert')).toBeInViewport();
  await shot(page, 'mfiles-07-save-failed');
  await page.evaluate(() => { window.__fileSaveAnswer = { ok: false, code: 'cancelled', message: '已取消。' }; });
  await more(page).tap();
  await menu.getByRole('menuitem', { name: '下载', exact: true }).tap();
  await expect.poll(() => page.evaluate(() => window.__fileSaves.length)).toBe(3);
  await expect(explorer(page).getByRole('alert')).toHaveCount(0);
  expect(downloads).toBe(0);
});

test('in a phone\'s browser 「⋯ → 下载」 hands the file to the browser\'s downloads @phone-390-only', async ({ page }) => {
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

test('in a touch browser a file edited wider than a phone and left unsaved says so at a phone\'s width, saved from there @phone-390-only', async ({ page }) => {
  const files = hostFiles();
  const saves = await editableHost(page, files);
  await page.setViewportSize({ width: 900, height: 700 });
  await signIn(page);
  const rail = page.getByRole('complementary', { name: '会话导航' });
  await rail.getByRole('button', { name: /^Pi 历史/ }).click();
  await rail.locator('.shell-projects-heading').getByRole('button', { name: '文件', exact: true }).click();
  const popover = page.getByRole('dialog', { name: '文件', exact: true });
  await popover.getByRole('button', { name: 'main.ts', exact: true }).click();
  await page.keyboard.press('Escape');
  const pane = page.locator('.conversation-pane[data-selected="true"]');
  await pane.getByRole('textbox', { name: '编辑 main.ts', exact: true }).fill('export const answer = 43;\n');
  await page.setViewportSize({ width: 390, height: 844 });
  const view = pane.locator('.file-view');
  const note = view.getByRole('status').filter({ hasText: '有在更宽的屏幕上未保存的修改。' });
  await expect(note).toBeVisible();
  await expect(view.getByRole('img', { name: '未保存' })).toBeVisible();
  await expect(view.getByRole('textbox')).toHaveCount(0);
  await note.getByRole('button', { name: '保存修改', exact: true }).tap();
  await expect.poll(() => saves.map(save => [save.path, save.text, save.status])).toEqual([['main.ts', 'export const answer = 43;\n', 200]]);
  await expect(note).toHaveCount(0);
});

test('in a touch browser closing an unsaved file tab after shrinking to 390px still opens the confirmation dialog @phone-390-only', async ({ page }) => {
  const files = hostFiles();
  await editableHost(page, files);
  await page.setViewportSize({ width: 900, height: 700 });
  await signIn(page);
  const rail = page.getByRole('complementary', { name: '会话导航' });
  await rail.getByRole('button', { name: /^Pi 历史/ }).click();
  await rail.locator('.shell-projects-heading').getByRole('button', { name: '文件', exact: true }).click();
  await page.getByRole('dialog', { name: '文件', exact: true }).getByRole('button', { name: 'main.ts', exact: true }).click();
  await page.keyboard.press('Escape');
  const pane = page.locator('.conversation-pane[data-selected="true"]');
  await pane.getByRole('textbox', { name: '编辑 main.ts', exact: true }).fill('export const answer = 99;\n');
  await page.setViewportSize({ width: 390, height: 844 });
  await pane.getByRole('button', { name: '关闭 main.ts', exact: true }).click();
  const ask = page.getByRole('dialog', { name: '关闭 main.ts？' });
  await expect(ask).toBeVisible();
  await ask.getByRole('button', { name: '取消', exact: true }).click();
  await expect(ask).toHaveCount(0);
  await expect(pane.locator('.pane-tab[data-kind="file"]').getByRole('tab', { name: /^main\.ts( 未保存)?$/ })).toBeVisible();
  await pane.getByRole('button', { name: '关闭 main.ts', exact: true }).click();
  await ask.getByRole('button', { name: '不保存', exact: true }).click();
  await expect(pane.locator('.pane-tab[data-kind="file"]')).toHaveCount(0);
});

test('renaming or deleting a file in the phone panel updates desktop pane file tabs @phone-390-only', async ({ page }) => {
  const files = hostFiles();
  await editableHost(page, files);
  await page.route(/\/api\/sessions\/(?:seed-pi|workspace-\w+)\/file-entry/, route => {
    const method = route.request().method();
    if (method === 'PATCH') {
      const { path, name } = route.request().postDataJSON() as { path: string; name: string };
      files[name] = files[path];
      delete files[path];
      return route.fulfill({ json: { path: name, kind: 'file' } });
    }
    const path = new URL(route.request().url()).searchParams.get('path')!;
    delete files[path];
    return route.fulfill({ json: { path, kind: 'file' } });
  });

  await page.setViewportSize({ width: 900, height: 700 });
  await signIn(page);
  const rail = page.getByRole('complementary', { name: '会话导航' });
  await rail.getByRole('button', { name: /^Pi 历史/ }).click();
  await rail.locator('.shell-projects-heading').getByRole('button', { name: '文件', exact: true }).click();
  const pop = page.getByRole('dialog', { name: '文件', exact: true });
  await pop.getByRole('button', { name: 'main.ts', exact: true }).click();
  await pop.getByRole('button', { name: 'plan.md', exact: true }).click();
  await page.keyboard.press('Escape');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true }).click();
  await expect(tree(page)).toBeVisible();
  if (await row(page, 'work').getAttribute('aria-expanded') !== 'true') await row(page, 'work').tap();

  await tree(page).getByRole('button', { name: 'main.ts 的操作', exact: true }).tap();
  await page.getByRole('menu', { name: 'main.ts 的操作' }).getByRole('menuitem', { name: '重命名', exact: true }).tap();
  const field = explorer(page).getByRole('textbox', { name: 'main.ts 的新名称' });
  await field.fill('app.ts');
  await field.press('Enter');
  await expect(row(page, 'app.ts')).toBeVisible();

  await tree(page).getByRole('button', { name: 'plan.md 的操作', exact: true }).tap();
  await page.getByRole('menu', { name: 'plan.md 的操作' }).getByRole('menuitem', { name: '删除', exact: true }).tap();
  await page.getByRole('dialog', { name: '删除 plan.md？' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect(row(page, 'plan.md')).toHaveCount(0);

  await page.setViewportSize({ width: 900, height: 700 });
  const pane = page.locator('.conversation-pane[data-selected="true"]');
  await expect(pane.locator('.pane-tab[data-kind="file"]').getByRole('tab', { name: 'app.ts', exact: true })).toHaveAttribute('title', '/fixture/work/app.ts');
  await expect(pane.locator('.pane-tab[data-kind="file"]').getByRole('tab', { name: 'main.ts', exact: true })).toHaveCount(0);
  await expect(pane.locator('.pane-tab[data-kind="file"]').getByRole('tab', { name: 'plan.md', exact: true })).toHaveCount(0);
});
