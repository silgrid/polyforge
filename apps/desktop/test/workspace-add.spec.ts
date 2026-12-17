// carries: packages/ui/src/workspace/WorkspaceAdd.tsx, packages/ui/src/workspace/workspace-add-copy.ts, packages/ui/src/workspace/workspace-add.css, packages/contract/src/wire/client/workspace-wire.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const dialog = (page: Page) => page.getByRole('dialog', { name: '添加工作空间' });
const pathField = (page: Page) => dialog(page).getByLabel('目录路径');
const addButton = (page: Page) => dialog(page).getByRole('button', { name: '添加此目录', exact: true });
const go = (page: Page) => dialog(page).getByRole('button', { name: '转到', exact: true });
const done = (page: Page) => dialog(page).getByRole('button', { name: '完成', exact: true });
const alert = (page: Page) => dialog(page).getByRole('alert');
const selected = (page: Page) => dialog(page).locator('.workspace-add-selected');
const selPath = (page: Page) => selected(page).locator('.workspace-add-sel-path');
const selNote = (page: Page) => selected(page).locator('.workspace-add-sel-note');
const registered = (page: Page) => page.waitForRequest(request => new URL(request.url()).pathname === '/api/workspaces/register');
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const dirRow = (page: Page, name: string) => dialog(page).getByRole('option').filter({ has: page.locator('.workspace-add-dir-name', { hasText: new RegExp(`^${escape(name)}$`) }) });
const chosen = async (page: Page, path: string, note?: string) => { await expect(selPath(page)).toHaveText(path); if (note) await expect(selNote(page)).toHaveText(note); };

async function signIn(page: Page) {
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function reset(page: Page, workspaces: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: { ...extra, workspaces: {
    directories: ['/fixture/alpha', '/fixture/beta', '/fixture/beta/inner', '/fixture/beta/.secret', '/fixture/team', '/fixture/gamma'],
    list: [{ path: '/fixture/team/app', name: 'app', bindings: [] }, { path: '/fixture/work', name: 'work', bindings: [] }],
    ...workspaces,
  } } })).ok()).toBe(true);
}
async function openAdd(page: Page, workspaces?: Record<string, unknown>, extra?: Record<string, unknown>) {
  await reset(page, workspaces, extra); await page.goto('/'); await signIn(page);
  await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click();
  await expect(dialog(page)).toBeVisible(); await expect(pathField(page)).toHaveValue('/fixture');
}
async function start(page: Page, workspaces?: Record<string, unknown>, extra?: Record<string, unknown>) {
  await reset(page, workspaces, extra); await page.goto('/'); await signIn(page);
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

test('转到 accepts a browsed path whose name contains a double quote', async ({ page }) => {
  await openAdd(page, { directories: ['/fixture/quote"dir'] });
  await pathField(page).fill('/fixture/quote"dir'); await go(page).click();
  await expect(pathField(page)).toHaveValue('/fixture/quote"dir'); await chosen(page, '/fixture/quote"dir', '✓ 可以登记');
});

test('browsing selects a directory by its real path, with breadcrumbs, parent, hidden folders and the keyboard', async ({ page }) => {
  await openAdd(page, { aliases: { '/fixture/alias': '/fixture/alpha' } });
  await chosen(page, '/fixture'); await expect(addButton(page)).toBeDisabled();
  await pathField(page).fill('relative/dir'); await go(page).click();
  await expect(alert(page)).toHaveText('请输入以 / 开头的完整目录路径，不要加引号或末尾斜杠。');
  await pathField(page).fill('/fixture/beta/inner'); await pathField(page).press('Enter');
  await expect(pathField(page)).toHaveValue('/fixture/beta/inner'); await chosen(page, '/fixture/beta/inner', '✓ 可以登记');
  const crumbs = dialog(page).getByRole('navigation', { name: '路径' });
  await crumbs.getByRole('button', { name: 'beta', exact: true }).click(); await expect(pathField(page)).toHaveValue('/fixture/beta');
  await expect(dirRow(page, '.secret')).toHaveCount(0); await dialog(page).getByLabel('显示隐藏目录').check();
  await expect(dirRow(page, '.secret')).toBeVisible(); await dirRow(page, '.secret').click(); await chosen(page, '/fixture/beta/.secret');
  await dialog(page).getByLabel('显示隐藏目录').uncheck(); await expect(dirRow(page, '.secret')).toHaveCount(0); await chosen(page, '/fixture/beta');
  await dirRow(page, 'inner').dblclick(); await expect(pathField(page)).toHaveValue('/fixture/beta/inner');
  await dialog(page).getByRole('button', { name: '上级目录', exact: true }).click(); await expect(pathField(page)).toHaveValue('/fixture/beta');
  const list = dialog(page).getByRole('listbox', { name: '子目录' });
  await list.focus(); await list.press('ArrowDown'); await chosen(page, '/fixture/beta/inner'); await list.press('Enter');
  await expect(pathField(page)).toHaveValue('/fixture/beta/inner');
  await crumbs.getByRole('button', { name: 'fixture', exact: true }).click(); await expect(pathField(page)).toHaveValue('/fixture');
  await dirRow(page, 'alias').click(); await chosen(page, '/fixture/alpha', '✓ 可以登记');
  const sent = registered(page); await addButton(page).click();
  expect((await sent).postDataJSON()).toEqual({ path: '/fixture/alpha' });
  await expect(dialog(page).getByRole('status')).toContainText('已登记工作空间 alpha');
  await done(page).click(); await expect(rail(page).getByTitle('/fixture/alpha', { exact: true })).toBeVisible();
});

test('protected directories show their reason and refuse registration; only a directory inside a protected root is unenterable', async ({ page }) => {
  await openAdd(page, { directories: ['/fixture/system', '/fixture/system/inner', '/fixture/alpha'], protected: { '/fixture/system': 'system' } });
  const row = dirRow(page, 'system'); await expect(row.locator('.workspace-add-dir-tag')).toHaveText('系统目录');
  await row.click(); await chosen(page, '/fixture/system', '× 这是系统目录，不能登记。请选其他文件夹。'); await expect(addButton(page)).toBeDisabled();
  await row.dblclick(); await expect(pathField(page)).toHaveValue('/fixture/system');
  const inner = dirRow(page, 'inner'); await expect(inner).toHaveAttribute('data-enterable', 'false');
  await inner.dblclick(); await expect(pathField(page)).toHaveValue('/fixture/system');
  await inner.click(); await chosen(page, '/fixture/system/inner', '× 这是系统目录，不能登记。请选其他文件夹。'); await expect(addButton(page)).toBeDisabled();
  await pathField(page).fill('/fixture/system/inner'); await go(page).click();
  await expect(alert(page)).toHaveText('不能进入受保护的目录内部。'); await chosen(page, '/fixture/system/inner');
});

test('新建文件夹 validates locally, keeps the dialog open on failure and selects the new folder', async ({ page }) => {
  await openAdd(page);
  await dialog(page).getByRole('button', { name: '＋ 新建文件夹', exact: true }).click();
  const createInput = dialog(page).getByLabel('新文件夹名称'), create = dialog(page).getByRole('button', { name: '新建', exact: true });
  await expect(createInput).toBeFocused(); await create.click(); await expect(alert(page)).toHaveText('请输入文件夹名称。');
  await createInput.fill('.secret-project'); await create.click();
  await expect(alert(page)).toHaveText('名称不能以 . 开头，打开「显示隐藏目录」后可以新建隐藏文件夹。');
  await page.route('**/api/workspaces/folder', route => route.fulfill({ status: 409, json: { error: '主机没有在这个目录下新建文件夹的权限。' } }), { times: 1 });
  await dialog(page).getByLabel('新文件夹名称').fill('new-project'); await create.click();
  await expect(alert(page)).toHaveText('主机没有在这个目录下新建文件夹的权限。');
  await expect(dialog(page)).toBeVisible(); await expect(dialog(page).getByLabel('新文件夹名称')).toHaveValue('new-project');
  const created = page.waitForRequest(request => new URL(request.url()).pathname === '/api/workspaces/folder'); await create.click();
  expect((await created).postDataJSON()).toEqual({ parent: '/fixture', name: 'new-project' });
  await expect(createInput).toHaveCount(0); await chosen(page, '/fixture/new-project', '✓ 可以登记');
  const sent = registered(page); await addButton(page).click();
  expect((await sent).postDataJSON()).toEqual({ path: '/fixture/new-project' });
  await expect(dialog(page).getByRole('status')).toContainText('已登记工作空间 new-project');
  await done(page).click(); await expect(rail(page).getByTitle('/fixture/new-project', { exact: true })).toBeVisible();
});

test('an uninitialized directory opens the dialog on its parent and selects that directory', async ({ page }) => {
  await start(page, { directories: ['/fixture/scratch', '/fixture/alpha'] }, { sessions: [{ id: 'loose-1', name: '临时会话', cwd: '/fixture/scratch' }] });
  const loose = rail(page).getByRole('region', { name: '未初始化目录', exact: true });
  await loose.getByRole('button', { name: '将 /fixture/scratch 添加为工作空间', exact: true }).click();
  await expect(pathField(page)).toHaveValue('/fixture'); await chosen(page, '/fixture/scratch', '✓ 可以登记');
  const sent = registered(page); await addButton(page).click();
  expect((await sent).postDataJSON()).toEqual({ path: '/fixture/scratch' });
  await done(page).click(); await expect(loose).toHaveCount(0);
});

test('an initialPath browse failure falls back to the default start, and a failed fallback shows the error without loading', async ({ page }) => {
  await start(page, { directories: ['/fixture/scratch', '/fixture/alpha'] }, { sessions: [{ id: 'loose-1', name: '临时会话', cwd: '/fixture/scratch' }] });
  let phase = 'initial-fail';
  const calls: string[] = [];
  await page.route(url => url.pathname === '/api/workspaces/browse', async route => {
    const search = new URL(route.request().url()).search; calls.push(search);
    if (phase === 'all-fail') return route.fulfill({ status: 403, json: { error: '主机无法访问该目录。' } });
    if (phase === 'initial-fail' && search.includes('path=')) { phase = 'fallback'; return route.fulfill({ status: 404, json: { error: '目录不存在或无法确认。' } }); }
    return route.fallback();
  });
  const loose = rail(page).getByRole('region', { name: '未初始化目录', exact: true });
  await loose.getByRole('button', { name: '将 /fixture/scratch 添加为工作空间', exact: true }).click();
  await expect(dialog(page)).toBeVisible(); await expect(pathField(page)).toHaveValue('/fixture'); await expect(alert(page)).toHaveCount(0);
  await expect(dirRow(page, 'alpha')).toBeVisible();
  expect(calls).toHaveLength(2); expect(calls[0]).toContain('path='); expect(calls[1]).not.toContain('path=');
  await page.keyboard.press('Escape'); await expect(dialog(page)).toHaveCount(0);
  phase = 'all-fail'; calls.length = 0;
  await loose.getByRole('button', { name: '将 /fixture/scratch 添加为工作空间', exact: true }).click();
  await expect(alert(page)).toHaveText('主机无法访问该目录。');
  await expect(dialog(page).getByText('正在读取目录…', { exact: true })).toHaveCount(0);
  expect(calls).toHaveLength(2); expect(calls[0]).toContain('path='); expect(calls[1]).not.toContain('path=');
});

test('a registration failure stays in the dialog with its selection; closing while registering reports the outcome in a toast', async ({ page }) => {
  await start(page);
  const work = rail(page).getByTitle('/fixture/work', { exact: true });
  if (await work.getAttribute('aria-expanded') !== 'true') await work.click();
  await expect(work).toHaveAttribute('aria-expanded', 'true');
  const toastBox = page.locator('.desktop-toast');
  await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click(); await expect(pathField(page)).toHaveValue('/fixture');
  await dirRow(page, 'alpha').click();
  await page.route('**/api/workspaces/register', route => route.fulfill({ status: 409, json: { error: '主机对该文件夹没有写权限。' } }), { times: 1 });
  await addButton(page).click(); await expect(alert(page)).toHaveText('主机对该文件夹没有写权限。');
  await expect(dialog(page)).toBeVisible(); await chosen(page, '/fixture/alpha');
  await expect(dirRow(page, 'alpha')).toBeVisible(); await expect(addButton(page)).toBeEnabled();
  const cancel = dialog(page).getByRole('button', { name: '取消', exact: true });
  const registering = dialog(page).getByRole('button', { name: '正在登记…', exact: true });
  let held = await holdNext(page, 'POST', '/api/workspaces/register');
  await addButton(page).click(); await held.seen;
  await expect(registering).toBeDisabled(); await expect(cancel).toBeEnabled();
  await cancel.click(); await expect(dialog(page)).toHaveCount(0); held.release();
  await expect(toastBox).toHaveText('已登记工作空间 alpha');
  await expect(work).toHaveAttribute('aria-expanded', 'true');
  await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click(); await expect(pathField(page)).toHaveValue('/fixture');
  await dirRow(page, 'beta').click();
  held = await holdNext(page, 'POST', '/api/workspaces/register', '已有一项工作空间操作正在进行。');
  await addButton(page).click(); await held.seen; await expect(registering).toBeDisabled();
  await dialog(page).getByRole('button', { name: '关闭', exact: true }).click(); await expect(dialog(page)).toHaveCount(0); held.release();
  await expect(toastBox).toHaveText('已有一项工作空间操作正在进行。');
  await expect(rail(page).getByTitle('/fixture/beta', { exact: true })).toHaveCount(0);
});

test('the dialog in light and dark', async ({ page }, testInfo) => {
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.context().clearCookies(); await page.emulateMedia({ colorScheme }); await openAdd(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
    await dirRow(page, 'alpha').click(); await expect(selNote(page)).toHaveText('✓ 可以登记'); await dialog(page).screenshot({ path: testInfo.outputPath(`workspace-add-${colorScheme}.png`) }); }
});

test('「＋ 添加工作空间」 at the end of 设置\'s list opens the dialog over 设置, which then shows the new workspace', async ({ page }) => {
  await start(page); await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await settings.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '工作空间', exact: true }).click();
  const list = settings.getByRole('navigation', { name: '工作空间列表' }); await list.getByRole('button', { name: '添加工作空间', exact: true }).click();
  await expect(dialog(page)).toBeVisible(); await expect(settings).toBeVisible(); await expect(pathField(page)).toHaveValue('/fixture');
  await dirRow(page, 'gamma').click(); await addButton(page).click();
  await expect(dialog(page).getByRole('status')).toContainText('已登记工作空间 gamma');
  await done(page).click(); await expect(dialog(page)).toHaveCount(0);
  await expect(settings.getByRole('region', { name: '工作空间详情' }).getByRole('heading', { name: 'gamma', exact: true })).toBeVisible();
  await expect(list.getByRole('button', { name: /^gamma/ })).toHaveAttribute('aria-pressed', 'true');
});
