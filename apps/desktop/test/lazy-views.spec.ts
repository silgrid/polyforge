// carries: apps/desktop/src/renderer/lazy-view.tsx, apps/desktop/src/renderer/lazy-styles.ts, apps/desktop/scripts/vite-lazy-styles.mjs, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/SettingsView.tsx, packages/ui/src/files/WorkspaceShell.tsx, apps/desktop/src/renderer/app-shell.css, apps/desktop/vite.web.config.ts, apps/desktop/test/serve-fixture.mjs, packages/ui/src/execution/RunPane.tsx, packages/ui/src/execution/RunFlyout.tsx, packages/ui/src/workitem/WorkItemParts.tsx
import { expect, test } from '@playwright/test';
import type { Locator, Page, Request, Route } from '@playwright/test';
import { fakeMacApp } from './fake-bridges.ts';
import { signIn } from './page-fixture.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const tool = (page: Page, name: string) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name, exact: true });
const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const assetScript = (url: string) => /\/assets\/[^/]+\.js$/.test(new URL(url).pathname);
const assetSheet = (url: string) => /\/assets\/[^/]+\.css$/.test(new URL(url).pathname);

type Entry = {
  name: string;
  what: string;
  open: (page: Page) => Promise<void>;
  shown: (page: Page) => Locator;
};

const railFileButton = (page: Page) => rail(page).locator('.shell-projects-heading').getByRole('button', { name: '文件', exact: true });
const railEntry = (name: string) => async (page: Page) => { await rail(page).getByRole('button', { name, exact: true }).click(); };
const entries: Entry[] = [
  { name: '设置', what: '设置', open: railEntry('设置'),
    shown: page => settings(page).getByRole('navigation', { name: '设置分类' }) },
  { name: '工单', what: '工单', open: railEntry('工单入口'), shown: page => page.getByRole('main', { name: '工作', exact: true }) },
  { name: '记忆', what: '记忆', open: railEntry('记忆'), shown: page => page.getByRole('main', { name: '记忆', exact: true }) },
  { name: '工作流', what: '工作流', open: railEntry('工作流'), shown: page => page.getByRole('main', { name: '工作流', exact: true }) },
  { name: '智能体', what: '智能体', open: railEntry('智能体'), shown: page => page.getByRole('main', { name: '智能体', exact: true }) },
  { name: '自动化', what: '自动化', open: async page => { await rail(page).getByRole('button', { name: /^自动化/ }).click(); },
    shown: page => page.getByRole('main', { name: '自动化', exact: true }) },
  { name: '大盘', what: '大盘', open: railEntry('大盘'), shown: page => page.getByRole('main', { name: '大盘', exact: true }) },
  { name: '文件', what: '文件', open: page => railFileButton(page).click(),
    shown: page => page.getByRole('dialog', { name: '文件', exact: true }).getByRole('navigation', { name: '项目文件树' }) },
  { name: '终端', what: '终端', open: railEntry('终端'),
    shown: page => page.getByRole('complementary', { name: '终端', exact: true }).locator('.xterm') },
];

async function signedIn(page: Page) {
  const loaded = new Set<string>();
  page.on('request', (request: Request) => { if (assetScript(request.url()) || assetSheet(request.url())) loaded.add(request.url()); });
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await signIn(page);
  await page.waitForLoadState('load');
  await expect(page.locator('html')).not.toHaveAttribute('data-pf-fatal');
  return { first: new Set(loaded), loaded };
}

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
      expect(fetched.filter(assetScript).length, `${entry.name}: the chunks fetched on opening`).toBeGreaterThan(0);
      expect(fetched.filter(assetSheet)).toEqual([]);
      if (entry.name === '设置') await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
      if (entry.name === '文件') await page.keyboard.press('Escape');
    });
  }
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
  await railEntry('设置')(page);
  const standIn = page.getByRole('dialog', { name: '设置（正在加载）', exact: true });
  await expect(standIn.getByText('正在加载设置…', { exact: true })).toBeVisible();
  await standIn.getByRole('button', { name: '关闭' }).click();
  await expect(standIn).toHaveCount(0);
  release();
  await expect(page.getByRole('main', { name: '工作', exact: true })).toBeVisible();
  await expect(page.getByText('正在加载工单…', { exact: true })).toHaveCount(0);
  await expect(settings(page)).toHaveCount(0);
  await railEntry('设置')(page);
  await expect(entries[0].shown(page)).toBeVisible();
});

test('a chunk the host no longer has (404) shows 「无法加载…」 with 「重新加载」 in the view\'s place; 重新加载 loads the page and the view', async ({ page }) => {
  test.setTimeout(120_000);
  const { first } = await signedIn(page);
  await page.route(url => assetScript(url.href) && !first.has(url.href), route => route.fulfill({ status: 404, body: 'Not found.' }));
  for (const entry of entries) {
    await test.step(entry.name, async () => {
      await entry.open(page);
      const failure = page.getByText(`无法加载${entry.what}`);
      await expect(failure).toBeVisible();
      await expect(page.getByRole('button', { name: '重新加载', exact: true }).first()).toBeVisible();
      if (entry.name === '设置') {
        await page.getByRole('dialog', { name: '设置（无法加载）', exact: true }).getByRole('button', { name: '关闭设置' }).click();
        await expect(failure).toHaveCount(0);
      }
      if (entry.name === '文件') {
        await page.getByRole('dialog', { name: '文件（无法加载）', exact: true }).getByRole('button', { name: '关闭文件树' }).click();
        await expect(failure).toHaveCount(0);
      }
    });
  }
  await expect(page.locator('html')).not.toHaveAttribute('data-pf-fatal');
  await expect(page.getByRole('heading', { name: 'Polyforge 页面无法启动' })).toHaveCount(0);
  await page.unrouteAll({ behavior: 'wait' });
  await railEntry('终端')(page);
  await railEntry('工单入口')(page);
  await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: '重新加载', exact: true }).click()]);
  await railEntry('工单入口')(page);
  await expect(page.getByRole('main', { name: '工作', exact: true })).toBeVisible();
});

test('the file tree popover takes the focus once its chunk is there, as it does when it opens at once', async ({ page }) => {
  test.setTimeout(60_000);
  const { first } = await signedIn(page);
  const { release } = await holdChunks(page, first);
  await railFileButton(page).click();
  const loading = page.getByRole('dialog', { name: '文件（正在加载）', exact: true });
  await expect(loading.getByText('正在加载文件…', { exact: true })).toBeVisible();
  const files = page.getByRole('dialog', { name: '文件', exact: true });
  await expect(railFileButton(page)).toBeFocused();
  release();
  await expect(files.getByRole('navigation', { name: '项目文件树' })).toBeVisible();
  const focused = page.locator(':focus');
  await expect(focused).toHaveAttribute('aria-label', '关闭文件树');
  expect(await focused.evaluate(element => Boolean(element.closest('.file-tree-pop')))).toBe(true);
});

test('the Mac app\'s 添加远程主机 loads on first use; a chunk the host no longer has shows its failure in a dialog that × closes', async ({ page }) => {
  test.setTimeout(60_000);
  await fakeMacApp(page, [{ id: 'local', local: true, name: '本机', origin: 'http://127.0.0.1:30143', current: true, status: 'online' }]);
  const { first, loaded } = await signedIn(page);
  const add = page.getByRole('dialog', { name: '添加远程主机', exact: true });
  const openAdd = async () => {
    await page.locator('.shell-station-menu summary').click();
    await page.getByRole('group', { name: '主机', exact: true }).getByRole('button', { name: '添加远程主机' }).click();
  };
  const before = new Set(loaded);
  await openAdd();
  await expect(add.getByLabel('主机名称')).toBeVisible();
  expect([...loaded].filter(url => !before.has(url) && assetScript(url)).length).toBeGreaterThan(0);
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
