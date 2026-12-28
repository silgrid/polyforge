// carries: apps/station/src/faces/files.ts, packages/ui/src/files/FileExplorer.tsx, packages/ui/src/files/FileView.tsx, packages/ui/src/kit/file-download.ts, packages/ui/src/kit/save-file.ts, packages/ui/src/files/file-explorer.css, packages/ui/src/files/file-view.css, packages/files/src/files.ts
// The files panel's 「下载」 against the real file routes (packages/files/src/files.ts) over real files: a file row's
// download button and the open file's 「下载」 hand the file to the browser's downloads (its bytes checked by sha256),
// a refusal reads in words, and a phone (390) taps the same button without hovering. With a phone app that saves files
// (dev.30 M-BRIDGE) the same button hands the app the host route instead, its failure in the panel's words. Screenshots go to
// PF_DLFILE_SHOTS when it is set. The package was written an hour ago, as a host's files
// usually were, and each 「下载」 still asks the host, its one-byte read included: the fixture answers no-store as
// station.ts answers every request. Without it a browser keeps the read's answer fresh for a tenth of the file's age
// (heuristic freshness from last-modified) and a refusal after a first download would go unsaid.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fileHost } from './file-host-fixture.ts';
import { signIn } from './page-fixture.ts';

const shots = process.env.PF_DLFILE_SHOTS;
const packageName = 'pf-v02-export-迁移数据包 (1).tar.gz';
const host = fileHost();
let packageBytes: Buffer;

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const explorer = (page: Page) => page.getByRole('complementary', { name: '文件', exact: true });
const row = (page: Page, name: string) => explorer(page).getByRole('button', { name, exact: true });
const downloadButton = (page: Page, name: string) => explorer(page).getByRole('button', { name: `下载 ${name}`, exact: true });

async function shoot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}.png`) });
}

async function openPanel(page: Page, phone = false) {
  await signIn(page, host);
  if (phone) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'Pi 历史' }).click();
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true }).click();
  await expect(row(page, '迁移')).toBeVisible();
}

/** Downloads through `click`: the browser's download, its suggested name and its bytes' sha256. */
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
  // One column (the tree a tab): a right panel dragged to 389px, below the 520px split the default opens with.
  await host.reset(page, { clientState: { rightSidebarWidth: 389 } });
});

test('a file row and the open file download the file as it is on the host; a refusal says why', async ({ page }) => {
  await openPanel(page);
  // The row's button shows under the pointer (and on keyboard focus); folders have none.
  await row(page, '迁移').click();
  await row(page, packageName).hover();
  await expect(downloadButton(page, packageName)).toBeVisible();
  await expect(explorer(page).getByRole('button', { name: '下载 迁移', exact: true })).toHaveCount(0);
  await shoot(page, '01-row-download-1440');
  const fromRow = await downloaded(page, () => downloadButton(page, packageName).click());
  expect(fromRow).toEqual({ name: packageName, sha: sha(packageBytes), failure: null });
  await expect(explorer(page).getByRole('alert')).toHaveCount(0);

  // A binary file opens without a preview; its bar's 「下载」 fetches it.
  await row(page, packageName).click();
  const view = explorer(page).locator('.file-view');
  await expect(view).toContainText('二进制文件');
  const fromView = await downloaded(page, () => view.getByRole('button', { name: '下载', exact: true }).click());
  expect(fromView).toEqual({ name: packageName, sha: sha(packageBytes), failure: null });
  await shoot(page, '02-file-view-download-1440');

  // Gone from the host after the listing: no download starts, the panel says why.
  await explorer(page).getByRole('tab', { name: 'work' }).click();
  rmSync(join(host.work, 'notes.txt'));
  let started = false;
  page.on('download', () => { started = true; });
  await row(page, 'notes.txt').hover();
  await downloadButton(page, 'notes.txt').click();
  const alert = explorer(page).getByRole('alert');
  await expect(alert).toContainText('无法下载 notes.txt：文件不存在或已被移走，请刷新文件栏后重试。');
  await shoot(page, '03-download-refused-1440');
  expect(started).toBe(false);
  await alert.getByRole('button', { name: '关闭提示', exact: true }).click();
  await expect(alert).toHaveCount(0);
  // Each 「下载」 asked the host twice, its one-byte read and the download itself, none answered by the browser's cache.
  expect(host.downloads).toEqual([`迁移/${packageName}`, `迁移/${packageName}`, `迁移/${packageName}`, `迁移/${packageName}`, 'notes.txt']);
});

test('a file gone from the host after it was downloaded once: the next 「下载」 says why, as the first would have', async ({ page }) => {
  await openPanel(page);
  await row(page, '迁移').click();
  await row(page, packageName).hover();
  const fromRow = await downloaded(page, () => downloadButton(page, packageName).click());
  expect(fromRow).toEqual({ name: packageName, sha: sha(packageBytes), failure: null });
  await row(page, packageName).click();
  const view = explorer(page).locator('.file-view');
  await expect(view).toContainText('二进制文件');
  rmSync(join(host.work, '迁移', packageName));
  let started = false;
  page.on('download', () => { started = true; });
  await view.getByRole('button', { name: '下载', exact: true }).click();
  await expect(explorer(page).getByRole('alert')).toContainText(`无法下载 ${packageName}：文件不存在或已被移走，请刷新文件栏后重试。`);
  expect(started).toBe(false);
});

test('with a phone app that saves files the row hands the app the host route; its failure reads in the panel', async ({ page }) => {
  await page.addInitScript(() => {
    const win = window as unknown as { __saves: unknown[]; __saveAnswer: unknown };
    win.__saves = [];
    win.__saveAnswer = { ok: true };
    // saveFile only (no phone platform): the desktop file panel stays, the save goes to the app.
    Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({
      async saveFile(source: { url?: string }, name: string, mime: string) { win.__saves.push({ source, name, mime }); return win.__saveAnswer; },
    }) });
  });
  let started = false;
  page.on('download', () => { started = true; });
  await openPanel(page);
  await row(page, '迁移').click();
  await row(page, packageName).hover();
  await downloadButton(page, packageName).click();
  const saves = () => page.evaluate(() => (window as unknown as { __saves: unknown[] }).__saves);
  await expect.poll(saves).toEqual([{
    source: { url: `/api/sessions/seed-pi/file-download?${new URLSearchParams({ path: `迁移/${packageName}` })}` }, name: packageName, mime: '',
  }]);
  // The app says where the file went; the panel adds nothing. A failure the app reports, with the host's status, reads in words.
  await expect(explorer(page).getByRole('alert')).toHaveCount(0);
  await expect(explorer(page).getByRole('status').filter({ hasText: '已开始下载' })).toHaveCount(0);
  await page.evaluate(() => {
    (window as unknown as { __saveAnswer: unknown }).__saveAnswer = { ok: false, code: 'failed', message: '主机拒绝了下载（HTTP 409）。', status: 409 };
  });
  await row(page, packageName).hover();
  await downloadButton(page, packageName).click();
  await expect(explorer(page).getByRole('alert')).toContainText(`无法下载 ${packageName}：文件正在被改动，请稍后重试。`);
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
    // A phone's file has its 下载 under ⋯ (M-FILES, mobile-files.spec.ts).
    await view.locator('summary[aria-label="更多操作"]').tap();
    await expect(view.getByRole('menuitem', { name: '下载', exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await shoot(page, '05-file-view-390');
  });
});
