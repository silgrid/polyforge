// carries: apps/client/src/renderer/migration/*, apps/client/src/shared/migration-copy.ts, apps/client/src/renderer/App.tsx, apps/client/src/renderer/client-state.ts, apps/client/src/renderer/pane-layout.ts, apps/client/src/renderer/SessionPanes.tsx
// The 「数据迁移」 page in a browser, against the fixture host's /api/import-v02/kit and /api/import-v02/import stubs
// (test/fixture.mjs createMigration), and the workspace 「⋯」 menu's two migration items: 「导入」 opens the page, a tab
// of the panes, never a dialog; 「导出」 opens the export conversation. The page is three steps: ① the prompt for the old
// environment's AI with the published export skill's address, sha256 and the contract, copied as shown; ② one full
// path for a Mac and one for Linux where the package goes; ③ 「导入」, which opens the import conversation beside the
// page, or says why not (no package, several, no harness). A host without a published kit says so and gives no prompt.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { exportPrompt, MIGRATION_COPY as copy } from '../src/shared/migration-copy.ts';

const sha = '3e43dcb3'.repeat(8);
const kit = { url: `https://polyforge.silgrid.ai/export-v02/${sha}.tar`, sha256: sha, size: 107_520 };

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const panel = (page: Page) => page.getByRole('main', { name: copy.title });
const step = (page: Page, name: string) => panel(page).getByRole('region', { name });
const exportStep = (page: Page) => step(page, copy.steps.export);
const dropStep = (page: Page) => step(page, copy.steps.drop);
const importStep = (page: Page) => step(page, copy.steps.import);
const tabs = (page: Page) => page.locator('.conversation-pane').getByRole('tab');

type Request = { method: string; path: string; body: unknown };
async function requests(page: Page): Promise<Request[]> {
  return (await (await page.request.get('/__fixture/migration')).json()).requests;
}
const drop = (page: Page, dropped: Record<string, string[]>) => page.request.post('/__fixture/migration', { data: { dropped } });
/** The page as shown never says 工作站, 客户端, 宿主机 or Cell (the release's bundle check refuses a page that does). */
const plainWords = async (page: Page) => expect(await panel(page).textContent()).not.toMatch(/工作站|客户端|宿主机|Cell/);

async function start(page: Page, migration: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: {
    migration, workspaces: { hostRoot: '/srv/polyforge/workspace', list: [{ path: '/fixture/work', name: 'work', bindings: [] },
      { path: '/fixture/alpha', name: 'alpha', bindings: [] }] },
  } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

/** The workspace's 「⋯」 menu, opened. */
async function workspaceMenu(page: Page, workspace: string) {
  const name = `${workspace} 工作空间菜单`;
  await rail(page).locator('.shell-directory-head').filter({ has: page.locator(`summary[aria-label="${name}"]`) }).hover();
  await rail(page).locator(`summary[aria-label="${name}"]`).click();
  return rail(page).getByRole('menu', { name });
}

/** 「⋯ → 导入」 of `workspace`: the page's one entry from the sidebar. */
async function openPanel(page: Page, workspace = 'work') {
  await (await workspaceMenu(page, workspace)).getByRole('menuitem', { name: '导入', exact: true }).click();
  await expect(panel(page).getByRole('heading', { name: copy.title, level: 1 })).toBeVisible();
}

test.describe('desktop 1440', () => {
  test.use({ viewport: { width: 1440, height: 1000 } });

  test('the workspace 「⋯」 menu keeps 「导入」 and 「导出」: 「导入」 opens the three-step page, 「导出」 the export conversation', async ({ page }) => {
    await start(page);
    // No sidebar entry of its own: the page opens from a workspace.
    await expect(rail(page).getByRole('button', { name: copy.title, exact: true })).toHaveCount(0);
    const menu = await workspaceMenu(page, 'work');
    await expect(menu.getByRole('menuitem', { name: '导入', exact: true })).toHaveCount(1);
    await expect(menu.getByRole('menuitem', { name: '导出', exact: true })).toHaveCount(1);
    await menu.getByRole('menuitem', { name: '导入', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(panel(page).getByRole('heading', { level: 2 })).toHaveText([copy.steps.export, copy.steps.drop, copy.steps.import]);
    await expect(tabs(page)).toHaveText([`${copy.title} · work`]);

    await (await workspaceMenu(page, 'work')).getByRole('menuitem', { name: '导出', exact: true }).click();
    await expect(page.locator('.session-view').getByText('用 export-v02 skill 导出当前工作空间 /fixture/work')).toBeVisible();
    await expect(rail(page).getByRole('button', { name: /导出数据 · work/ })).toBeVisible();
  });

  test('① the prompt names the export skill\'s address, sha256 and the contract and copies as shown; ② a Mac and a Linux path', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await start(page);
    await openPanel(page);
    const prompt = exportStep(page).getByLabel(copy.steps.export);
    await expect(prompt).toHaveText(exportPrompt(kit, 'pf-v02-export/2'));
    await expect(prompt).toContainText(kit.url);
    await expect(prompt).toContainText(sha);
    await expect(prompt).toContainText('pf-v02-export/2');
    await exportStep(page).getByRole('button', { name: copy.export.copy, exact: true }).click();
    await expect(page.getByText(copy.export.copied)).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(exportPrompt(kit, 'pf-v02-export/2'));
    await expect(exportStep(page)).toContainText(copy.export.v03);

    // ②: this host is a Linux install (its workspace directory known), the Mac line for the Mac app's own host.
    const lines = dropStep(page).getByRole('listitem');
    await expect(lines).toHaveCount(2);
    await expect(lines.nth(0)).toContainText(copy.drop.mac);
    await expect(lines.nth(0).locator('code')).toHaveText('~/Kiri/polyforge-kiri-workstation/workspace/work/v02-import/');
    await expect(lines.nth(1)).toContainText(copy.drop.linux);
    await expect(lines.nth(1).locator('code')).toHaveText('/srv/polyforge/workspace/work/v02-import/');
    await expect(lines.nth(1)).toContainText(copy.drop.current);
    await expect(lines.nth(0)).not.toContainText(copy.drop.current);
    await lines.nth(1).getByRole('button', { name: `${copy.drop.copy}：${copy.drop.linux}` }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('/srv/polyforge/workspace/work/v02-import/');
    await plainWords(page);
    expect(await requests(page)).toEqual([{ method: 'GET', path: '/api/import-v02/kit', body: null }]);
  });

  test('③ 「导入」 says what is wrong with v02-import/, then opens the import conversation beside the page', async ({ page }) => {
    await start(page);
    await openPanel(page);
    const run = importStep(page).getByRole('button', { name: copy.import.start, exact: true });
    await run.click();
    await expect(importStep(page).getByRole('alert')).toHaveText('v02-import/ 里没有数据包：请把导出的 .tar.gz 放进去再点「导入」。');
    await drop(page, { '/fixture/work': ['a.tar.gz', 'b.tar.gz'] });
    await run.click();
    await expect(importStep(page).getByRole('alert')).toHaveText('v02-import/ 里有 2 个数据包（a.tar.gz、b.tar.gz），请只留要导入的那一个。');
    await drop(page, { '/fixture/work': ['pf-v02-export-20261204T010203Z-1a2b3c4d.tar.gz'] });
    await run.click();
    // The conversation opens in a new tab right after the page's, which stays behind it.
    const tabTitle = /^导入 v0\.2 数据 · [0-9a-f]{8}$/;
    await expect(panel(page)).toHaveCount(0);
    await expect(tabs(page)).toHaveText([`${copy.title} · work`, tabTitle]);
    await expect(page.locator('.session-view').getByText(/用 import-v02 skill 导入 v02-import\/[0-9a-f]{8}\/import\.json/)).toBeVisible();
    expect((await requests(page)).filter(row => row.method === 'POST')).toEqual(Array(3).fill({ method: 'POST', path: '/api/import-v02/import',
      body: { workspace: '/fixture/work' } }));
    // Back on the page: it says the conversation opened, and the 「导入」 of another workspace goes to that one.
    await page.getByRole('tab', { name: `${copy.title} · work`, exact: true }).click();
    await expect(importStep(page)).toContainText(/已打开导入会话「导入 v0\.2 数据 · [0-9a-f]{8}」/);
    await openPanel(page, 'alpha');
    await importStep(page).getByRole('button', { name: copy.import.start, exact: true }).click();
    await expect(importStep(page).getByRole('alert')).toContainText('没有数据包');
    expect((await requests(page)).at(-1)).toEqual({ method: 'POST', path: '/api/import-v02/import', body: { workspace: '/fixture/alpha' } });
  });

  test('without a harness the package stays imported and the page says why; a host without a published kit gives no prompt', async ({ page }) => {
    await start(page, { noHarness: true, kit: null, dropped: { '/fixture/work': ['p.tar.gz'] } });
    await openPanel(page);
    await expect(exportStep(page).getByRole('alert')).toHaveText(copy.export.missing);
    await expect(exportStep(page).getByLabel(copy.steps.export)).toHaveCount(0);
    await expect(exportStep(page).getByRole('button', { name: copy.export.copy })).toHaveCount(0);
    await importStep(page).getByRole('button', { name: copy.import.start, exact: true }).click();
    await expect(importStep(page).getByRole('alert')).toHaveText(copy.import.noHarness);
    await expect(panel(page)).toBeVisible();
  });
});

test.describe('desktop 1280', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('the three steps fit the narrower window: nothing wider than the page', async ({ page }) => {
    await start(page);
    await openPanel(page);
    await expect(exportStep(page).getByLabel(copy.steps.export)).toBeVisible();
    const overflow = await panel(page).evaluate(main => main.scrollWidth - main.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });
});
