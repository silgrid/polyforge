// carries: packages/ui/src/workspace/WorkspaceAdd.tsx, apps/desktop/src/renderer/pages/WorkspaceDialog.tsx, packages/ui/src/workspace/workspace-add.css, packages/contract/src/wire/client/workspace-wire.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const dialog = (page: Page) => page.getByRole('dialog', { name: '添加工作空间' });
const pathField = (page: Page) => dialog(page).getByLabel('主机目录的绝对路径');
const registerButton = (page: Page) => dialog(page).getByRole('button', { name: '登记', exact: true });
const registered = (page: Page) => page.waitForRequest(request => new URL(request.url()).pathname === '/api/workspaces/register');

async function signIn(page: Page) {
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function reset(page: Page, workspaces: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: { ...extra, workspaces: {
    directories: ['/fixture/alpha', '/fixture/beta', '/fixture/beta/inner', '/fixture/team', '/fixture/gamma'],
    list: [{ path: '/fixture/work', name: 'work', bindings: [] }, { path: '/fixture/team/app', name: 'app', bindings: [] }],
    ...workspaces,
  } } })).ok()).toBe(true);
}

/**
 * Holds the page's next `method` request to `pathname` at the browser until `release`; with `refusal` it then answers 409
 * with that text, else it goes on to the fixture.
 */
async function holdNext(page: Page, method: string, pathname: string, refusal?: string) {
  const gate = Promise.withResolvers<void>();
  const seen = Promise.withResolvers<void>();
  let used = false;
  await page.route(url => url.pathname === pathname, async route => {
    if (used || route.request().method() !== method) return route.fallback();
    used = true;
    seen.resolve();
    await gate.promise;
    await (refusal ? route.fulfill({ status: 409, json: { error: refusal } }) : route.fallback());
  });
  return { seen: seen.promise, release: () => gate.resolve() };
}

test.use({ viewport: { width: 1280, height: 900 } });

test('添加工作空间 closes on 取消 or × while it registers (owner 12-03): the write goes on, a toast says how it ended, and the group open in the sidebar stays open', async ({ page }) => {
  await reset(page);
  await page.goto('/');
  await signIn(page);
  const work = rail(page).getByTitle('/fixture/work', { exact: true });
  if (await work.getAttribute('aria-expanded') !== 'true') await work.click();
  await expect(work).toHaveAttribute('aria-expanded', 'true');
  const cancel = dialog(page).getByRole('button', { name: '取消', exact: true });
  const registering = dialog(page).getByRole('button', { name: '正在登记…', exact: true });
  const toastBox = page.locator('.desktop-toast');

  // 取消 while the registration runs: the dialog closes at once; the registration finishes and says so.
  await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click();
  await pathField(page).fill('/fixture/alpha');
  let held = await holdNext(page, 'POST', '/api/workspaces/register');
  await registerButton(page).click();
  await held.seen;
  await expect(registering).toBeDisabled();
  await expect(cancel).toBeEnabled();
  await cancel.click();
  await expect(dialog(page)).toHaveCount(0);
  held.release();
  await expect(toastBox).toHaveText('已登记工作空间 alpha');
  const added = rail(page).getByTitle('/fixture/alpha', { exact: true });
  await expect(added).toBeVisible();
  // Listed, but the group open before stays open: the closed dialog moves nothing.
  await expect(added).toHaveAttribute('aria-expanded', 'false');
  await expect(work).toHaveAttribute('aria-expanded', 'true');

  // × while the registration runs: the host's refusal comes as a toast, nothing is listed.
  await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click();
  await pathField(page).fill('/fixture/beta');
  held = await holdNext(page, 'POST', '/api/workspaces/register', '已有一项工作空间操作正在进行。');
  await registerButton(page).click();
  await held.seen;
  await expect(registering).toBeDisabled();
  await dialog(page).getByRole('button', { name: '关闭', exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
  held.release();
  await expect(toastBox).toHaveText('已有一项工作空间操作正在进行。');
  await expect(rail(page).getByTitle('/fixture/beta', { exact: true })).toHaveCount(0);
});

test('an uninitialized directory opens the dialog on its path, at any depth', async ({ page }) => {
  await reset(page, { directories: ['/fixture/scratch', '/fixture/scratch/tmp', '/fixture/alpha'] }, { sessions: [
    { id: 'loose-1', name: '临时会话', cwd: '/fixture/scratch' },
    { id: 'loose-2', name: '更深的会话', cwd: '/fixture/scratch/tmp' },
  ] });
  await page.goto('/');
  await signIn(page);
  const loose = rail(page).getByRole('region', { name: '未初始化目录', exact: true });
  await expect(loose.getByRole('button', { name: '将 /fixture/scratch/tmp 添加为工作空间', exact: true })).toBeVisible();
  await loose.getByRole('button', { name: '将 /fixture/scratch 添加为工作空间', exact: true }).click();
  await expect(pathField(page)).toHaveValue('/fixture/scratch');
  const sent = registered(page);
  await registerButton(page).click();
  expect((await sent).postDataJSON()).toEqual({ path: '/fixture/scratch' });
  await dialog(page).getByRole('button', { name: '完成', exact: true }).click();
  // Both sessions now belong to the workspace: nothing is left uninitialized.
  await expect(loose).toHaveCount(0);
});

test('the dialog in light and dark', async ({ page }, testInfo) => {
  for (const colorScheme of ['light', 'dark'] as const) {
    // Each pass signs in afresh.
    await page.context().clearCookies();
    await page.emulateMedia({ colorScheme });
    await reset(page);
    await page.goto('/');
    await signIn(page);
    await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
    await pathField(page).fill('/fixture/alpha');
    await dialog(page).screenshot({ path: testInfo.outputPath(`workspace-add-${colorScheme}.png`) });
  }
});

// S12: 设置 › 工作空间 adds one too, with the same dialog over 设置; once it closes, 设置 shows the new workspace.
test('「＋ 添加工作空间」 at the end of 设置\'s list opens the dialog over 设置, which then shows the new workspace', async ({ page }) => {
  await reset(page);
  await page.goto('/');
  await signIn(page);
  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await settings.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '工作空间', exact: true }).click();
  const list = settings.getByRole('navigation', { name: '工作空间列表' });
  await list.getByRole('button', { name: '添加工作空间', exact: true }).click();
  await expect(dialog(page)).toBeVisible();
  await expect(settings).toBeVisible();
  await pathField(page).fill('/fixture/gamma');
  await registerButton(page).click();
  await expect(dialog(page).getByRole('status')).toContainText('已登记工作空间 gamma');
  await dialog(page).getByRole('button', { name: '完成', exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(settings.getByRole('region', { name: '工作空间详情' }).getByRole('heading', { name: 'gamma', exact: true })).toBeVisible();
  await expect(list.getByRole('button', { name: /^gamma/ })).toHaveAttribute('aria-pressed', 'true');
});
