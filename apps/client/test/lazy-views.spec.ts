// carries: apps/client/src/renderer/lazy-view.tsx, apps/client/src/renderer/lazy-styles.ts, apps/client/scripts/vite-lazy-styles.mjs, apps/client/src/renderer/App.tsx, apps/client/src/renderer/SettingsView.tsx, apps/client/src/renderer/WorkspaceShell.tsx, apps/client/src/renderer/app-shell.css, apps/client/vite.web.config.ts, apps/client/test/serve-fixture.mjs, apps/client/src/renderer/RunPane.tsx, apps/client/src/renderer/RunFlyout.tsx, apps/client/src/renderer/WorkItemParts.tsx
// The views the first screen does not show (BUNDLESPLIT, dev.30; lazy-view.tsx): each is a script chunk of its own that
// the page fetches only when the view first opens. Opened, it renders; while its chunk loads, 「正在加载…」 stands in
// its place; a chunk the host no longer has (an update replaced the page's chunks: a 404) shows a failure with
// 「重新加载」, which loads the page again. The views' CSS stays in the page's one stylesheet (vite-lazy-styles.mjs).
import { expect, test } from '@playwright/test';
import type { Locator, Page, Request, Route } from '@playwright/test';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const tool = (page: Page, name: string) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name, exact: true });
const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
/** The page's scripts under assets/: the main one, its preloaded imports, and the chunks. */
const assetScript = (url: string) => /\/assets\/[^/]+\.js$/.test(new URL(url).pathname);
const assetSheet = (url: string) => /\/assets\/[^/]+\.css$/.test(new URL(url).pathname);

type Entry = {
  name: string;
  /** The stand-in's 「正在加载<what>…」 and 「无法加载<what>」. */
  what: string;
  open: (page: Page) => Promise<void>;
  /** Shown once the view rendered. */
  shown: (page: Page) => Locator;
};

const railEntry = (name: string) => async (page: Page) => { await rail(page).getByRole('button', { name, exact: true }).click(); };
const entries: Entry[] = [
  { name: '设置', what: '设置', open: railEntry('设置'),
    shown: page => settings(page).getByRole('navigation', { name: '设置分类' }) },
  { name: '工单', what: '工单', open: railEntry('工单入口'), shown: page => page.getByRole('main', { name: '工作', exact: true }) },
  { name: '记忆', what: '记忆', open: railEntry('记忆'), shown: page => page.getByRole('main', { name: '记忆', exact: true }) },
  { name: '工作流', what: '工作流', open: railEntry('工作流'), shown: page => page.getByRole('main', { name: '工作流', exact: true }) },
  { name: 'AIHub', what: 'AIHub 大盘', open: railEntry('AIHub'), shown: page => page.getByRole('main', { name: 'AIHub', exact: true }) },
  { name: '数据迁移', what: '数据迁移', open: async page => {
    const menu = 'work 工作空间菜单';
    await rail(page).locator('.shell-directory-head').filter({ has: page.locator(`summary[aria-label="${menu}"]`) }).hover();
    await rail(page).locator(`summary[aria-label="${menu}"]`).click();
    await rail(page).getByRole('menu', { name: menu }).getByRole('menuitem', { name: '导入', exact: true }).click();
  }, shown: page => page.getByRole('main', { name: '数据迁移', exact: true }) },
  { name: '重建环境', what: '重建环境', open: async page => {
    const menu = 'work 工作空间菜单';
    await rail(page).locator('.shell-directory-head').filter({ has: page.locator(`summary[aria-label="${menu}"]`) }).hover();
    await rail(page).locator(`summary[aria-label="${menu}"]`).click();
    await rail(page).getByRole('menu', { name: menu }).getByRole('menuitem', { name: '重建环境', exact: true }).click();
  }, shown: page => page.getByRole('main', { name: '重建环境', exact: true }) },
  { name: '文件', what: '文件', open: page => tool(page, '文件').click(),
    shown: page => page.getByRole('complementary', { name: '文件', exact: true }).getByRole('tablist', { name: '文件标签' }) },
  { name: '终端', what: '终端', open: page => tool(page, '终端').click(),
    shown: page => page.getByRole('complementary', { name: '终端', exact: true }).locator('.xterm') },
];

/**
 * Signed in at the conversation page (by the host password; `app`: as the Mac app's page is, already signed in); returns
 * the scripts and stylesheets it loaded and records each one fetched after.
 */
async function signedIn(page: Page, { app = false } = {}) {
  const loaded = new Set<string>();
  page.on('request', (request: Request) => { if (assetScript(request.url()) || assetSheet(request.url())) loaded.add(request.url()); });
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  if (app) expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  if (!app) {
    await page.getByRole('button', { name: '设置主机', exact: true }).click();
    await page.getByLabel('主机密码').fill('fixture-secret');
    await page.getByRole('button', { name: '连接', exact: true }).click();
  }
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  return { first: new Set(loaded), loaded };
}

/** Holds every script request the first screen did not make until `release` is called; the rest go on. */
async function holdChunks(page: Page, first: Set<string>) {
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  const held: string[] = [];
  await page.route(url => assetScript(url.href) && !first.has(url.href), async (route: Route) => {
    held.push(route.request().url());
    await released;
    await route.continue();
  });
  return { held, release };
}

test.use({ viewport: { width: 1440, height: 980 } });

test('the first screen loads no view chunk and one stylesheet; each view fetches its own chunk when first opened and renders', async ({ page }) => {
  test.setTimeout(120_000);
  const { first, loaded } = await signedIn(page);
  expect([...first].filter(assetSheet)).toHaveLength(1);
  for (const entry of entries) {
    await test.step(entry.name, async () => {
      const before = new Set(loaded);
      await entry.open(page);
      await expect(entry.shown(page)).toBeVisible();
      const fetched = [...loaded].filter(url => !before.has(url));
      // Its own chunk, which the first screen did not fetch; no stylesheet comes with it.
      expect(fetched.filter(assetScript).length, `${entry.name}: the chunks fetched on opening`).toBeGreaterThan(0);
      expect(fetched.filter(assetSheet)).toEqual([]);
      if (entry.name === '设置') await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
    });
  }
  // Opened again, a view fetches nothing new.
  const before = loaded.size;
  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  await expect(entries[0].shown(page)).toBeVisible();
  expect(loaded.size).toBe(before);
  await expect(page.locator('html')).not.toHaveAttribute('data-pf-fatal');
});

test('while a view\'s chunk loads its place says 「正在加载…」, the page stays usable, and the view replaces it', async ({ page }) => {
  test.setTimeout(60_000);
  const { first } = await signedIn(page);
  const { held, release } = await holdChunks(page, first);
  await railEntry('工单入口')(page);
  await expect(page.getByText('正在加载工单…', { exact: true })).toBeVisible();
  await expect.poll(() => held.length).toBeGreaterThan(0);
  // 设置's stand-in: the dialog's frame with its title and ×, which closes it.
  await railEntry('设置')(page);
  const standIn = page.getByRole('dialog', { name: '设置（正在加载）', exact: true });
  await expect(standIn.getByText('正在加载设置…', { exact: true })).toBeVisible();
  await standIn.getByRole('button', { name: '关闭' }).click();
  await expect(standIn).toHaveCount(0);
  release();
  await expect(page.getByRole('main', { name: '工作', exact: true })).toBeVisible();
  await expect(page.getByText('正在加载工单…', { exact: true })).toHaveCount(0);
  // Closed before its chunk came, 设置 stays closed; opened now, it shows at once.
  await expect(settings(page)).toHaveCount(0);
  await railEntry('设置')(page);
  await expect(entries[0].shown(page)).toBeVisible();
});

test('a chunk the host no longer has (404) shows 「无法加载…」 with 「重新加载」 in the view\'s place; 重新加载 loads the page and the view', async ({ page }) => {
  test.setTimeout(120_000);
  const { first } = await signedIn(page);
  // A host updated under the page: none of the chunks the first screen did not load is there any more.
  await page.route(url => assetScript(url.href) && !first.has(url.href), route => route.fulfill({ status: 404, body: 'Not found.' }));
  for (const entry of entries) {
    await test.step(entry.name, async () => {
      await entry.open(page);
      const failure = page.getByText(`无法加载${entry.what}`);
      await expect(failure).toBeVisible();
      await expect(page.getByRole('button', { name: '重新加载', exact: true }).first()).toBeVisible();
      if (entry.name === '设置') {
        // In 设置's frame, named apart from 设置 itself: its × closes it.
        await page.getByRole('dialog', { name: '设置（无法加载）', exact: true }).getByRole('button', { name: '关闭设置' }).click();
        await expect(failure).toHaveCount(0);
      }
    });
  }
  // The boot guard's 「页面无法启动」 is for a page that never started: these failures stay in their views.
  await expect(page.locator('html')).not.toHaveAttribute('data-pf-fatal');
  await expect(page.getByRole('heading', { name: 'Polyforge 页面无法启动' })).toHaveCount(0);
  // The host has the chunks again: 重新加载 is a new page, which fetches them.
  await page.unrouteAll({ behavior: 'wait' });
  await tool(page, '终端').click();
  await railEntry('工单入口')(page);
  await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: '重新加载', exact: true }).click()]);
  await railEntry('工单入口')(page);
  await expect(page.getByRole('main', { name: '工作', exact: true })).toBeVisible();
});

test('the files panel takes the focus once its chunk is there, as it does when it opens at once', async ({ page }) => {
  test.setTimeout(60_000);
  const { first } = await signedIn(page);
  const { release } = await holdChunks(page, first);
  await tool(page, '文件').click();
  const loading = page.getByRole('complementary', { name: '文件（正在加载）', exact: true });
  await expect(loading.getByText('正在加载文件…', { exact: true })).toBeVisible();
  const files = page.getByRole('complementary', { name: '文件', exact: true });
  await expect(tool(page, '文件')).toBeFocused();
  release();
  await expect(files.getByRole('tablist', { name: '文件标签' })).toBeVisible();
  const focused = page.locator(':focus');
  await expect(focused).toHaveAttribute('aria-label', '关闭文件栏');
  expect(await focused.evaluate(element => Boolean(element.closest('.shell-files-panel')))).toBe(true);
});

/** The Mac app's host bridge, enough for its host menu to offer 「添加远程主机」 (workstation-switch.spec.ts fakes all of it). */
async function macApp(page: Page) {
  await page.addInitScript(() => {
    const rows = [{ id: 'local', local: true, name: '本机', origin: 'http://127.0.0.1:30143', current: true, status: 'online' }];
    const done = async () => ({ ok: true });
    (window as unknown as Record<string, unknown>).polyforgeClient = { setThemeSource() {}, workstations: {
      list: async () => rows, refresh: async () => rows, onChange: () => () => undefined, generateKey: async () => 'a'.repeat(43),
      test: done, add: done, open: done, update: done, remove: done, signInAgain: done, installerSource: async () => null,
    } };
  });
}

test('the Mac app\'s 添加远程主机 loads on first use; a chunk the host no longer has shows its failure in a dialog that × closes', async ({ page }) => {
  test.setTimeout(60_000);
  await macApp(page);
  const { first, loaded } = await signedIn(page, { app: true });
  const add = page.getByRole('dialog', { name: '添加远程主机', exact: true });
  const openAdd = async () => {
    await page.locator('.shell-station-menu summary').click();
    await page.getByRole('group', { name: '主机', exact: true }).getByRole('button', { name: '添加远程主机' }).click();
  };
  const before = new Set(loaded);
  await openAdd();
  await expect(add.getByLabel('主机名称')).toBeVisible();
  expect([...loaded].filter(url => !before.has(url) && assetScript(url)).length).toBeGreaterThan(0);
  // A new page, whose host no longer has the chunk.
  await page.route(url => assetScript(url.href) && !first.has(url.href), route => route.fulfill({ status: 404, body: 'Not found.' }));
  await page.reload();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await openAdd();
  const standIn = page.getByRole('dialog', { name: '无法打开', exact: true });
  await expect(standIn.getByText('无法加载添加远程主机')).toBeVisible();
  await expect(standIn.getByRole('button', { name: '重新加载', exact: true })).toBeVisible();
  await standIn.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(standIn).toHaveCount(0);
  await expect(add).toHaveCount(0);
});
