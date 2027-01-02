// carries: apps/station/src/faces/files.ts, packages/ui/src/files/FileTree.tsx, packages/ui/src/files/FileTreePopover.tsx, packages/ui/src/files/FileExplorer.tsx, packages/ui/src/files/FileView.tsx, packages/ui/src/files/file-download-state.ts, packages/ui/src/kit/file-download.ts, packages/ui/src/kit/save-file.ts, packages/ui/src/files/file-explorer.css, packages/ui/src/files/file-view.css, packages/files/src/files.ts, apps/desktop/src/renderer/useDesktopFiles.ts, apps/desktop/src/renderer/pages/DesktopFiles.tsx
// Files an hour old, answered no-store: else a browser keeps the first read fresh (heuristic freshness) and hides a refusal.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { work } from './file-explorer-fixture.ts';
import { fileHost } from './file-host-fixture.ts';
import { signIn } from './page-fixture.ts';

const shots = process.env.PF_DLFILE_SHOTS;
const packageName = 'pf-v02-export-迁移数据包 (1).tar.gz';
const host = fileHost();
let packageBytes: Buffer;

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const explorer = (page: Page) => page.getByRole('complementary', { name: '文件', exact: true });
const popover = (page: Page) => page.getByRole('dialog', { name: '文件', exact: true });
const fileButton = (page: Page) => rail(page).locator('.shell-projects-heading').getByRole('button', { name: '文件', exact: true });
const selected = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const row = (page: Page, name: string) => explorer(page).getByRole('button', { name, exact: true });
const popRow = (page: Page, name: string) => popover(page).getByRole('button', { name, exact: true });
const downloadButton = (page: Page, name: string) => explorer(page).getByRole('button', { name: `下载 ${name}`, exact: true });
const popDownloadButton = (page: Page, name: string) => popover(page).getByRole('button', { name: `下载 ${name}`, exact: true });
const downloadAlert = (page: Page) => page.locator('.desktop-file-download-failure[role="alert"]');

async function shoot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}.png`) });
}

async function openDesktopTree(page: Page) {
  await signIn(page, host);
  await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
  await fileButton(page).click();
  await expect(popRow(page, '迁移')).toBeVisible();
}

async function openPanel(page: Page, phone = false) {
  await signIn(page, host);
  if (phone) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'Pi 历史' }).click();
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true }).click();
  await expect(row(page, '迁移')).toBeVisible();
}

async function downloaded(page: Page, click: () => Promise<void>) {
  const [download] = await Promise.all([page.waitForEvent('download'), click()]);
  const path = await download.path();
  return { name: download.suggestedFilename(), sha: sha(readFileSync(path!)), failure: await download.failure() };
}

test.use({ viewport: { width: 1440, height: 980 } });
test.beforeEach(async ({ page }) => {
  packageBytes = randomBytes(6 * 1024 * 1024 + 123);
  host.put(`迁移/${packageName}`, packageBytes);
  const anHourAgo = new Date(Date.now() - 3_600_000);
  utimesSync(join(host.work, '迁移', packageName), anHourAgo, anHourAgo);
  host.put('README.md', '# 说明\n\n迁移包在 迁移/ 目录。\n');
  host.put('notes.txt', 'notes');
  await host.reset(page);
});

test('a file row and the open file tab download the file as it is on the host; a refusal says why', async ({ page }) => {
  await openDesktopTree(page);
  await popRow(page, '迁移').click();
  await popRow(page, packageName).hover();
  await expect(popDownloadButton(page, packageName)).toBeVisible();
  await expect(popover(page).getByRole('button', { name: '下载 迁移', exact: true })).toHaveCount(0);
  await shoot(page, '01-row-download-1440');
  const fromRow = await downloaded(page, () => popDownloadButton(page, packageName).click());
  expect(fromRow).toEqual({ name: packageName, sha: sha(packageBytes), failure: null });
  await expect(downloadAlert(page)).toHaveCount(0);

  await popRow(page, packageName).click();
  await page.keyboard.press('Escape');
  const view = selected(page).locator('.file-view');
  await expect(view).toContainText('二进制文件');
  const fromView = await downloaded(page, () => view.getByRole('button', { name: '下载', exact: true }).click());
  expect(fromView).toEqual({ name: packageName, sha: sha(packageBytes), failure: null });
  await shoot(page, '02-file-view-download-1440');

  await fileButton(page).click();
  rmSync(join(host.work, 'notes.txt'));
  let started = false;
  page.on('download', () => { started = true; });
  await popRow(page, 'notes.txt').hover();
  await popDownloadButton(page, 'notes.txt').click();
  await expect(downloadAlert(page)).toContainText('无法下载 notes.txt：文件不存在或已被移走，请刷新文件栏后重试。');
  await shoot(page, '03-download-refused-1440');
  expect(started).toBe(false);
  await downloadAlert(page).getByRole('button', { name: '关闭提示', exact: true }).click();
  await expect(downloadAlert(page)).toHaveCount(0);
  expect(host.downloads).toEqual([`迁移/${packageName}`, `迁移/${packageName}`, `迁移/${packageName}`, `迁移/${packageName}`, 'notes.txt']);
});

test('with the file tree closed and the bottom terminal open, a file view download refusal still appears above the terminal and dismisses cleanly', async ({ page }) => {
  await openDesktopTree(page);
  await popRow(page, '迁移').click();
  await popRow(page, packageName).hover();
  const fromRow = await downloaded(page, () => popDownloadButton(page, packageName).click());
  expect(fromRow).toEqual({ name: packageName, sha: sha(packageBytes), failure: null });
  await popRow(page, packageName).click();
  await page.keyboard.press('Escape');
  await expect(popover(page)).toHaveCount(0);

  await rail(page).locator('.shell-rail-footer').getByRole('button', { name: '终端', exact: true }).click();
  await expect(page.locator('#workspace-terminal')).toBeVisible();

  const view = selected(page).locator('.file-view');
  await expect(view).toContainText('二进制文件');
  rmSync(join(host.work, '迁移', packageName));
  let started = false;
  page.on('download', () => { started = true; });
  await view.getByRole('button', { name: '下载', exact: true }).click();
  await expect(downloadAlert(page)).toBeVisible();
  await expect(downloadAlert(page)).toContainText(`无法下载 ${packageName}：文件不存在或已被移走，请刷新文件栏后重试。`);
  expect(started).toBe(false);

  const hit = await downloadAlert(page).evaluate(node => {
    const box = node.getBoundingClientRect();
    const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return {
      popoverOpen: node.matches(':popover-open'),
      hitAlert: Boolean(top?.closest('.desktop-file-download-failure')),
      hitTerminal: Boolean(top?.closest('#workspace-terminal')),
    };
  });
  expect(hit).toEqual({ popoverOpen: true, hitAlert: true, hitTerminal: false });

  await downloadAlert(page).getByRole('button', { name: '关闭提示', exact: true }).click();
  await expect(downloadAlert(page)).toHaveCount(0);
});

test('when two files download concurrently, an earlier failure stays visible after a later download succeeds until closed', async ({ page }) => {
  const releaseReadme = Promise.withResolvers<void>();
  let readmeStarted!: () => void;
  const readmeRequested = new Promise<void>(resolve => { readmeStarted = resolve; });
  await page.route(/\/api\/sessions\/[^/?]+\/file-download\?/, async route => {
    const path = new URL(route.request().url()).searchParams.get('path');
    if (path === 'README.md' && route.request().headers().range === 'bytes=0-0') {
      readmeStarted();
      await releaseReadme.promise;
    }
    await route.continue();
  });
  try {
    await openDesktopTree(page);
    rmSync(join(host.work, 'notes.txt'));

    await popRow(page, 'README.md').hover();
    await popDownloadButton(page, 'README.md').click();
    await readmeRequested;

    await popRow(page, 'notes.txt').hover();
    await popDownloadButton(page, 'notes.txt').click();
    await expect(downloadAlert(page)).toContainText('无法下载 notes.txt：文件不存在或已被移走，请刷新文件栏后重试。');

    const downloadPromise = page.waitForEvent('download');
    releaseReadme.resolve();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('README.md');
    await expect(page.getByRole('status').filter({ hasText: '已开始下载 README.md。' })).toHaveCount(1);
    await expect(downloadAlert(page)).toContainText('无法下载 notes.txt：文件不存在或已被移走，请刷新文件栏后重试。');

    await downloadAlert(page).getByRole('button', { name: '关闭提示', exact: true }).click();
    await expect(downloadAlert(page)).toHaveCount(0);
  } finally {
    releaseReadme.resolve();
  }
});

test('with a host client that saves files the row hands the app the host route; its failure reads in the alert', async ({ page }) => {
  await page.addInitScript(() => {
    const win = window as unknown as { __saves: unknown[]; __saveAnswer: unknown };
    win.__saves = [];
    win.__saveAnswer = { ok: true };
    Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({
      async saveFile(source: { url?: string }, name: string, mime: string) { win.__saves.push({ source, name, mime }); return win.__saveAnswer; },
    }) });
  });
  let started = false;
  page.on('download', () => { started = true; });
  await openDesktopTree(page);
  await popRow(page, '迁移').click();
  await popRow(page, packageName).hover();
  await popDownloadButton(page, packageName).click();
  const saves = () => page.evaluate(() => (window as unknown as { __saves: unknown[] }).__saves);
  await expect.poll(saves).toEqual([{
    source: { url: `/api/sessions/${work}/file-download?${new URLSearchParams({ path: `迁移/${packageName}` })}` }, name: packageName, mime: '',
  }]);
  await expect(downloadAlert(page)).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: '已开始下载' })).toHaveCount(0);
  await page.evaluate(() => {
    (window as unknown as { __saveAnswer: unknown }).__saveAnswer = { ok: false, code: 'failed', message: '主机拒绝了下载（HTTP 409）。', status: 409 };
  });
  await popRow(page, packageName).hover();
  await popDownloadButton(page, packageName).click();
  await expect(downloadAlert(page)).toContainText(`无法下载 ${packageName}：文件正在被改动，请稍后重试。`);
  expect(started).toBe(false);
});

test.describe('phone 390', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('a phone taps the row button without hovering and gets the same bytes', async ({ page }) => {
    await openPanel(page, true);
    await row(page, '迁移').tap();
    const button = downloadButton(page, packageName);
    await expect(button).toBeVisible();
    expect(await button.evaluate(element => getComputedStyle(element).opacity)).toBe('1');
    const box = (await button.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(36);
    expect(box.height).toBeGreaterThanOrEqual(36);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await shoot(page, '04-row-download-390');
    const fromRow = await downloaded(page, () => button.tap());
    expect(fromRow).toEqual({ name: packageName, sha: sha(packageBytes), failure: null });
    await row(page, packageName).tap();
    const view = explorer(page).locator('.file-view');
    await expect(view).toContainText('二进制文件');
    await view.locator('summary[aria-label="更多操作"]').tap();
    await expect(view.getByRole('menuitem', { name: '下载', exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await shoot(page, '05-file-view-390');
  });
});
