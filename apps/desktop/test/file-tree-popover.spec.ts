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
  await page.route(/\/api\/sessions\/ws-work\/files\?/, route => {
    const path = new URL(route.request().url()).searchParams.get('path') ?? '';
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

test('stays open inside the viewport when the anchor hides temporarily', async ({ page }) => {
  await routeTree(page);
  await page.goto(base);
  await anchor(page).click();
  await expect(popover(page)).toBeVisible();
  const readme = popover(page).getByRole('button', { name: 'README.md', exact: true });
  await expect(readme).toBeVisible();

  await page.evaluate(() => {
    document.querySelector<HTMLElement>('button[aria-label="文件"]')!.hidden = true;
  });
  await readme.click();
  await expect(popover(page)).toBeVisible();
  const box = await popover(page).boundingBox();
  const viewport = page.viewportSize()!;
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
});
