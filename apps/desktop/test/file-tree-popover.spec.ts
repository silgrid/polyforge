// carries: packages/ui/src/files/FileTreePopover.tsx, packages/ui/src/files/FileTree.tsx, packages/ui/src/files/file-download-state.ts, packages/ui/src/files/file-explorer.css
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { viteHarness } from './vite-harness.ts';

let vite: Awaited<ReturnType<typeof viteHarness>>;
let base: string;

test.beforeAll(async ({}, testInfo) => {
  vite = await viteHarness('test/file-tree-popover-fixture.tsx', join(testInfo.project.outputDir, 'file-tree-popover-vite-cache'));
  base = `${vite.origin}/test/file-tree-popover-fixture.html`;
});
test.afterAll(async () => { await vite?.close(); });

const anchor = (page: Page) => page.getByRole('button', { name: '文件', exact: true });
const popover = (page: Page) => page.getByRole('dialog', { name: '文件', exact: true });

async function routeTree(page: Page) {
  await page.route(/\/api\/sessions\/(ws-work|ws-side)\/files\?/, route => {
    const url = new URL(route.request().url());
    const path = url.searchParams.get('path') ?? '';
    if (url.pathname.includes('/ws-side/') && path === '') {
      return route.fulfill({ json: { path: '', truncated: false, entries: [
        { name: 'notes.md', path: 'notes.md', kind: 'file' },
      ] } });
    }
    if (path === '') {
      return route.fulfill({ json: { path: '', truncated: false, entries: [
        { name: 'docs', path: 'docs', kind: 'directory' },
        { name: 'README.md', path: 'README.md', kind: 'file' },
      ] } });
    }
    if (path === 'docs') {
      return route.fulfill({ json: { path: 'docs', truncated: false, entries: [
        { name: 'guide.md', path: 'docs/guide.md', kind: 'file' },
      ] } });
    }
    return route.fulfill({ status: 404, json: { error: 'Not found' } });
  });
}

test('opens to the right of the anchor, keeps open on file click, and closes on outside click or Escape with focus back', async ({ page }) => {
  await routeTree(page);
  await page.goto(base);
  await anchor(page).click();
  await expect(popover(page)).toBeVisible();
  const anchorBox = await anchor(page).boundingBox();
  const popBox = await popover(page).boundingBox();
  expect(anchorBox).not.toBeNull();
  expect(popBox).not.toBeNull();
  expect(popBox!.x).toBeGreaterThanOrEqual(anchorBox!.x + anchorBox!.width);

  const readme = popover(page).getByRole('button', { name: 'README.md', exact: true });
  await expect(readme).toBeVisible();
  await readme.click();
  await expect(page.getByRole('status', { name: '已打开文件' })).toHaveText('/fixture/work/README.md');
  await expect(readme).toHaveAttribute('aria-current', 'true');
  await expect(popover(page)).toBeVisible();

  await page.getByRole('button', { name: '外部区域', exact: true }).click();
  await expect(popover(page)).toHaveCount(0);

  await anchor(page).click();
  await expect(popover(page)).toBeVisible();
  await readme.click();
  await page.keyboard.press('Escape');
  await expect(popover(page)).toHaveCount(0);
  await expect(anchor(page)).toBeFocused();
});

test('Escape closes an open row menu or an untouched inline rename without closing the popover', async ({ page }) => {
  await routeTree(page);
  await page.goto(base);
  await anchor(page).click();
  await expect(popover(page)).toBeVisible();
  const readme = popover(page).getByRole('button', { name: 'README.md', exact: true });
  await expect(readme).toBeVisible();

  await readme.click({ button: 'right' });
  const menu = page.getByRole('menu', { name: 'README.md 的操作' });
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(popover(page)).toBeVisible();

  await readme.click({ button: 'right' });
  await menu.getByRole('menuitem', { name: '重命名', exact: true }).click();
  const rename = popover(page).getByRole('textbox', { name: 'README.md 的新名称' });
  await expect(rename).toBeFocused();
  await expect(rename).toHaveValue('README.md');
  await page.keyboard.press('Escape');
  await expect(rename).toHaveCount(0);
  await expect(popover(page)).toBeVisible();
  await expect(readme).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(popover(page)).toHaveCount(0);
  await expect(anchor(page)).toBeFocused();
});

test('stays open at its last coordinates when the anchor has display:none, and clamps inside a smaller viewport', async ({ page }) => {
  await routeTree(page);
  await page.goto(base);
  await anchor(page).click();
  await expect(popover(page)).toBeVisible();
  const readme = popover(page).getByRole('button', { name: 'README.md', exact: true });
  await expect(readme).toBeVisible();
  const before = (await popover(page).boundingBox())!;
  expect(before.x).toBeGreaterThan(150);

  const anchorNode = page.locator('button[aria-label="文件"]');
  await anchorNode.evaluate(element => { (element as HTMLElement).style.display = 'none'; });
  expect(await anchorNode.evaluate(element => element.getClientRects().length)).toBe(0);

  await readme.click();
  await expect(popover(page)).toBeVisible();
  const kept = (await popover(page).boundingBox())!;
  expect(kept.x).toBe(before.x);
  expect(kept.y).toBe(before.y);

  await page.setViewportSize({ width: 420, height: 320 });
  await expect(popover(page)).toBeVisible();
  await expect.poll(async () => {
    const box = await popover(page).boundingBox();
    return box ? box.x + box.width : Infinity;
  }).toBeLessThanOrEqual(420);
  const clamped = (await popover(page).boundingBox())!;
  expect(clamped.x).toBeGreaterThanOrEqual(0);
  expect(clamped.y).toBeGreaterThanOrEqual(0);
  expect(clamped.x + clamped.width).toBeLessThanOrEqual(420);
  expect(clamped.y + clamped.height).toBeLessThanOrEqual(320);
  expect(clamped.x).toBeLessThan(before.x);
});

test('a manually collapsed session folder stays collapsed across close and reopen, and resets on session switch or reload', async ({ page }) => {
  await routeTree(page);
  await page.goto(base);
  await anchor(page).click();
  const workFolder = popover(page).getByRole('button', { name: 'work', exact: true });
  await expect(workFolder).toHaveAttribute('aria-expanded', 'true');

  await workFolder.click();
  await expect(workFolder).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Escape');
  await expect(popover(page)).toHaveCount(0);

  await anchor(page).click();
  await expect(popover(page)).toBeVisible();
  await expect(popover(page).getByRole('button', { name: 'work', exact: true })).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: '切换会话', exact: true }).click();
  await page.getByRole('button', { name: '切换会话', exact: true }).click();
  await anchor(page).click();
  await expect(popover(page).getByRole('button', { name: 'work', exact: true })).toHaveAttribute('aria-expanded', 'true');

  await popover(page).getByRole('button', { name: 'work', exact: true }).click();
  await expect(popover(page).getByRole('button', { name: 'work', exact: true })).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: '切换会话', exact: true }).click();
  await anchor(page).click();
  await expect(popover(page).getByRole('button', { name: 'side', exact: true })).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: '切换会话', exact: true }).click();
  await anchor(page).click();
  await expect(popover(page).getByRole('button', { name: 'work', exact: true })).toHaveAttribute('aria-expanded', 'true');

  await popover(page).getByRole('button', { name: 'work', exact: true }).click();
  await expect(popover(page).getByRole('button', { name: 'work', exact: true })).toHaveAttribute('aria-expanded', 'false');
  await page.reload();
  await anchor(page).click();
  await expect(popover(page).getByRole('button', { name: 'work', exact: true })).toHaveAttribute('aria-expanded', 'true');
});
