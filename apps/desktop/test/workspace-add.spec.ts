// carries: packages/ui/src/workspace/WorkspaceAdd.tsx, packages/ui/src/workspace/workspace-add-copy.ts, packages/ui/src/workspace/workspace-add.css, packages/contract/src/wire/client/workspace-wire.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, packages/ui/src/session/model/session-groups.ts, apps/desktop/src/renderer/pages/*
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { settingsPage } from './settings-nav.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const dialog = (page: Page) => page.getByRole('dialog', { name: '添加工作空间' });
const pathField = (page: Page) => dialog(page).getByLabel('目录路径');
const go = (page: Page) => dialog(page).getByRole('button', { name: '转到', exact: true });
const done = (page: Page) => dialog(page).getByRole('button', { name: '完成', exact: true });
const alert = (page: Page) => dialog(page).getByRole('alert');
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const dirRow = (page: Page, name: string) => dialog(page).getByRole('option').filter({ has: page.locator('.workspace-add-dir-name', { hasText: new RegExp(`^${escape(name)}$`) }) });
const rowAction = (page: Page, row: string, action: string) => dirRow(page, row).getByRole('button', { name: action, exact: true });
const registered = (page: Page) => page.waitForRequest(request => new URL(request.url()).pathname === '/api/workspaces/register');
const folderRequest = (page: Page, action: 'folder' | 'folder/rename' | 'folder/delete') => page.waitForRequest(request =>
  new URL(request.url()).pathname === `/api/workspaces/${action}` && request.method() === 'POST');
async function reset(page: Page, workspaces: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: { ...extra, workspaces: {
    directories: ['/fixture/alpha', '/fixture/beta', '/fixture/beta/inner', '/fixture/beta/.secret', '/fixture/team', '/fixture/gamma'],
    list: [{ path: '/fixture/team/app', name: 'app', bindings: [] }, { path: '/fixture/work', name: 'work', bindings: [] }],
    ...workspaces,
  } } })).ok()).toBe(true);
}
async function openAdd(page: Page, workspaces?: Record<string, unknown>, extra?: Record<string, unknown>) {
  await reset(page, workspaces, extra); await signIn(page);
  await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click();
  await expect(dialog(page)).toBeVisible(); await expect(pathField(page)).toHaveValue('/fixture');
}
async function start(page: Page, workspaces?: Record<string, unknown>, extra?: Record<string, unknown>) {
  await reset(page, workspaces, extra); await signIn(page);
}
async function holdNext(page: Page, method: string, pathname: string, refusal?: string) {
  const gate = Promise.withResolvers<void>(), seen = Promise.withResolvers<void>(); let used = false;
  await page.route(url => url.pathname === pathname, async route => {
    if (used || route.request().method() !== method) return route.fallback();
    used = true; seen.resolve(); await gate.promise;
    await (refusal ? route.fulfill({ status: 409, json: { error: refusal } }) : route.fallback());
  });
  return { seen: seen.promise, release: () => gate.resolve() };
}
test.use({ viewport: { width: 1280, height: 900 } });

test('转到 accepts a quoted path and shows the tree rows with . and .. and no old controls', async ({ page }) => {
  await openAdd(page, { directories: ['/fixture/quote"dir'] });
  await pathField(page).fill('/fixture/quote"dir'); await go(page).click(); await expect(pathField(page)).toHaveValue('/fixture/quote"dir');
  const dot = dirRow(page, '.'), parent = dirRow(page, '..');
  await expect(dot).toBeVisible(); await expect(parent).toBeVisible();
  await dot.hover(); await expect(dot.getByRole('button')).toHaveCount(4); await expect(parent.getByRole('button')).toHaveCount(0);
  for (const name of ['上级目录', '＋ 新建文件夹', '添加此目录']) await expect(dialog(page).getByRole('button', { name, exact: true })).toHaveCount(0);
});

test('browsing lists only directories with hidden folders, row entry, breadcrumbs, keyboard and real-path fixing', async ({ page }) => {
  await openAdd(page, { files: ['/fixture/note.txt'], aliases: { '/fixture/alias': '/fixture/alpha' } });
  await expect(dirRow(page, 'note')).toHaveCount(0);
  await pathField(page).fill('relative/dir'); await go(page).click();
  await expect(alert(page)).toHaveText('请输入以 / 开头的完整目录路径，不要加引号或末尾斜杠。');
  await pathField(page).fill('/fixture/beta/inner'); await pathField(page).press('Enter'); await expect(pathField(page)).toHaveValue('/fixture/beta/inner');
  const crumbs = dialog(page).getByRole('navigation', { name: '路径' });
  await crumbs.getByRole('button', { name: 'beta', exact: true }).click(); await expect(pathField(page)).toHaveValue('/fixture/beta');
  await expect(dirRow(page, '.secret')).toHaveCount(0); await dialog(page).getByLabel('显示隐藏目录').check(); await expect(dirRow(page, '.secret')).toBeVisible();
  await dialog(page).getByLabel('显示隐藏目录').uncheck(); await expect(dirRow(page, '.secret')).toHaveCount(0);
  await dirRow(page, 'inner').click(); await expect(pathField(page)).toHaveValue('/fixture/beta/inner');
  await dirRow(page, '..').click(); await expect(pathField(page)).toHaveValue('/fixture/beta');
  const list = dialog(page).getByRole('listbox', { name: '目录' });
  await list.focus(); await list.press('ArrowDown'); await list.press('ArrowDown'); await list.press('Enter');
  await expect(pathField(page)).toHaveValue('/fixture/beta/inner');
  await crumbs.getByRole('button', { name: 'fixture', exact: true }).click(); await expect(pathField(page)).toHaveValue('/fixture');
  await expect(rowAction(page, 'alias', '重命名')).toHaveCount(0); await expect(rowAction(page, 'alias', '删除')).toHaveCount(0);
  await dirRow(page, 'team').hover();
  await expect(rowAction(page, 'team', '新增')).toBeVisible(); await expect(rowAction(page, 'team', '新增')).toBeEnabled();
  await expect(rowAction(page, 'team', '重命名')).toHaveCount(0); await expect(dirRow(page, 'team')).toHaveAttribute('title', /含已登记/);
  const sent = registered(page); await rowAction(page, 'alias', '固定').click();
  expect((await sent).postDataJSON()).toEqual({ path: '/fixture/alpha' });
  await expect(dialog(page).getByRole('status')).toContainText('已登记工作空间 alpha');
  await done(page).click(); await expect(rail(page).getByTitle('/fixture/alpha', { exact: true })).toBeVisible();
});

test('protected directories show their reason and leave out rename, create, delete and fix', async ({ page }) => {
  await openAdd(page, { directories: ['/fixture/system', '/fixture/system/inner', '/fixture/alpha'], protected: { '/fixture/system': 'system' } });
  const row = dirRow(page, 'system'); await row.hover(); await expect(row.locator('.workspace-add-dir-tag')).toHaveText('系统目录');
  for (const label of ['重命名', '新增', '删除', '固定']) await expect(rowAction(page, 'system', label)).toHaveCount(0);
  await expect(row).toHaveAttribute('title', /系统目录/);
  await dirRow(page, '.').hover();
  await expect(rowAction(page, '.', '新增')).toBeVisible(); await expect(rowAction(page, '.', '新增')).toBeEnabled();
  for (const label of ['重命名', '删除', '固定']) await expect(rowAction(page, '.', label)).toHaveCount(0);
  await row.click(); await expect(pathField(page)).toHaveValue('/fixture/system');
  await dirRow(page, '.').hover();
  for (const label of ['重命名', '新增', '删除', '固定']) await expect(rowAction(page, '.', label)).toHaveCount(0);
  const inner = dirRow(page, 'inner'); await expect(inner).toHaveAttribute('data-enterable', 'false'); await inner.click();
  await expect(pathField(page)).toHaveValue('/fixture/system');
  for (const label of ['重命名', '新增', '删除', '固定']) await expect(rowAction(page, 'inner', label)).toHaveCount(0);
  await pathField(page).fill('/fixture/system/inner'); await go(page).click(); await expect(alert(page)).toHaveText('不能进入受保护的目录内部。');
});

const actionsShown = (page: Page, name: string) => dirRow(page, name).locator('.workspace-add-row-menu').evaluate(menu => getComputedStyle(menu).opacity);

test('a row at rest shows its icon and name; hover, selection and keyboard focus bring its buttons, and a busy one greys without leaving', async ({ page }) => {
  await openAdd(page);
  await dialog(page).getByRole('heading', { name: '添加工作空间' }).hover();
  for (const name of ['alpha', 'beta', 'team']) {
    expect(await actionsShown(page, name), name).toBe('0');
    await expect(dirRow(page, name).locator('.workspace-add-dir-icon svg')).toBeVisible();
    expect(await dirRow(page, name).locator('.workspace-add-dir-icon').innerText()).toBe('');
  }
  await dirRow(page, 'alpha').hover();
  expect(await actionsShown(page, 'alpha')).toBe('1'); expect(await actionsShown(page, 'beta')).toBe('0');
  await rowAction(page, 'beta', '重命名').focus();
  expect(await actionsShown(page, 'beta')).toBe('1');
  await expect(dialog(page).locator('.desktop-button[data-kind="primary"]')).toHaveCount(0);
  const held = await holdNext(page, 'POST', '/api/workspaces/register');
  await rowAction(page, 'alpha', '固定').click(); await held.seen;
  await expect(rowAction(page, 'alpha', '重命名')).toBeVisible(); await expect(rowAction(page, 'alpha', '重命名')).toBeDisabled();
  await expect(rowAction(page, 'alpha', '新增')).toBeDisabled();
  held.release(); await expect(done(page)).toBeVisible();
  await expect(dialog(page).locator('.desktop-button[data-kind="primary"]')).toHaveCount(1);
});

test.describe('on a large touch screen', () => {
  test.use({ viewport: { width: 1024, height: 900 }, hasTouch: true, isMobile: true });
  test('the buttons of a row stay in sight, as nothing can hover', async ({ page }) => {
    await openAdd(page);
    for (const name of ['alpha', 'beta']) expect(await actionsShown(page, name), name).toBe('1');
    await rowAction(page, 'beta', '重命名').tap();
    await expect(dialog(page).getByLabel('重命名文件夹')).toHaveValue('beta');
  });
});

test('新增 validates locally, creates a subfolder and keeps the row open on failure', async ({ page }) => {
  await openAdd(page); await dirRow(page, 'beta').click(); await expect(pathField(page)).toHaveValue('/fixture/beta');
  await rowAction(page, '.', '新增').click();
  const createInput = dialog(page).getByLabel('新文件夹名称'), create = dialog(page).getByRole('button', { name: '新建', exact: true });
  await expect(createInput).toBeFocused(); await create.click(); await expect(alert(page)).toHaveText('请输入文件夹名称。');
  await createInput.fill('.secret-project'); await create.click();
  await expect(alert(page)).toHaveText('名称不能以 . 开头，打开「显示隐藏目录」后可以新建隐藏文件夹。');
  await page.route('**/api/workspaces/folder', route => route.request().method() === 'POST'
    ? route.fulfill({ status: 409, json: { error: '主机没有在这个目录下新建文件夹的权限。' } }) : route.fallback(), { times: 1 });
  await createInput.fill('new-project'); await create.click();
  await expect(alert(page)).toHaveText('主机没有在这个目录下新建文件夹的权限。');
  await expect(dialog(page)).toBeVisible(); await expect(dialog(page).getByLabel('新文件夹名称')).toHaveValue('new-project');
  const created = folderRequest(page, 'folder'); await create.click();
  expect((await created).postDataJSON()).toEqual({ parent: '/fixture/beta', name: 'new-project' });
  await expect(createInput).toHaveCount(0); await expect(dirRow(page, 'new-project')).toBeVisible(); await expect(pathField(page)).toHaveValue('/fixture/beta');
  const sent = registered(page); await rowAction(page, 'new-project', '固定').click();
  expect((await sent).postDataJSON()).toEqual({ path: '/fixture/beta/new-project' });
  await expect(dialog(page).getByRole('status')).toContainText('已登记工作空间 new-project');
  await done(page).click(); await expect(rail(page).getByTitle('/fixture/beta/new-project', { exact: true })).toBeVisible();
});

test('重命名 validates, cancels with Escape, keeps input on failure and renames entries or the current directory', async ({ page }) => {
  await openAdd(page); await rowAction(page, 'beta', '重命名').click();
  const input = dialog(page).getByLabel('重命名文件夹'), save = dialog(page).getByRole('button', { name: '保存', exact: true });
  await expect(input).toHaveValue('beta'); await expect(input).toBeFocused();
  await input.press('Escape'); await expect(input).toHaveCount(0); await expect(dirRow(page, 'beta')).toBeVisible();
  await rowAction(page, 'beta', '重命名').click();
  await dialog(page).getByLabel('重命名文件夹').fill(''); await save.click(); await expect(alert(page)).toHaveText('请输入文件夹名称。');
  await dialog(page).getByLabel('重命名文件夹').fill('a/b'); await save.click();
  await expect(alert(page)).toHaveText('名称不能为空，不能含 /、"、\\ 或控制字符，且不超过 64 个字符。');
  await dialog(page).getByLabel('重命名文件夹').fill('.hidden'); await save.click();
  await expect(alert(page)).toHaveText('名称不能以 . 开头，打开「显示隐藏目录」后可以新建隐藏文件夹。');
  await page.route('**/api/workspaces/folder/rename', route =>
    route.fulfill({ status: 409, json: { error: '已有同名文件夹。' } }), { times: 1 });
  await dialog(page).getByLabel('重命名文件夹').fill('alpha'); await save.click();
  await expect(alert(page)).toHaveText('已有同名文件夹。'); await expect(dialog(page).getByLabel('重命名文件夹')).toHaveValue('alpha');
  const renamed = folderRequest(page, 'folder/rename'); await dialog(page).getByLabel('重命名文件夹').fill('renamed'); await save.click();
  expect((await renamed).postDataJSON()).toEqual({ path: '/fixture/beta', name: 'renamed' });
  await expect(dialog(page).getByLabel('重命名文件夹')).toHaveCount(0); await expect(dirRow(page, 'beta')).toHaveCount(0); await expect(dirRow(page, 'renamed')).toBeVisible();
  await dirRow(page, 'renamed').click(); await expect(pathField(page)).toHaveValue('/fixture/renamed');
  await rowAction(page, '.', '重命名').click(); const currentInput = dialog(page).getByLabel('重命名文件夹');
  await expect(currentInput).toHaveValue('renamed');
  const renamedCurrent = folderRequest(page, 'folder/rename'); await currentInput.fill('final'); await dialog(page).getByRole('button', { name: '保存', exact: true }).click();
  expect((await renamedCurrent).postDataJSON()).toEqual({ path: '/fixture/renamed', name: 'final' });
  await expect(pathField(page)).toHaveValue('/fixture/final');
});

test('删除 confirms with the full path, deletes only empty directories and reports 目录不为空', async ({ page }) => {
  await openAdd(page); await rowAction(page, 'alpha', '删除').click();
  const confirm = dialog(page).getByRole('alertdialog', { name: '删除空目录' });
  await expect(confirm).toContainText('/fixture/alpha');
  await page.keyboard.press('Escape'); await expect(confirm).toHaveCount(0); await expect(dirRow(page, 'alpha')).toBeVisible();
  await rowAction(page, 'alpha', '删除').click(); const deleted = folderRequest(page, 'folder/delete');
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  expect((await deleted).postDataJSON()).toEqual({ path: '/fixture/alpha' });
  await expect(dirRow(page, 'alpha')).toHaveCount(0); await expect(pathField(page)).toHaveValue('/fixture');
  await rowAction(page, 'beta', '删除').click(); await expect(confirm).toContainText('/fixture/beta');
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(alert(page)).toHaveText('目录不为空。'); await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await pathField(page).fill('/fixture/gamma'); await go(page).click(); await expect(pathField(page)).toHaveValue('/fixture/gamma');
  await rowAction(page, '.', '删除').click(); await expect(confirm).toContainText('/fixture/gamma');
  const removedCurrent = folderRequest(page, 'folder/delete'); await confirm.getByRole('button', { name: '删除', exact: true }).click();
  expect((await removedCurrent).postDataJSON()).toEqual({ path: '/fixture/gamma' });
  await expect(pathField(page)).toHaveValue('/fixture'); await expect(dirRow(page, 'gamma')).toHaveCount(0);
});

test('an uninitialized directory opens the dialog on that directory itself and fixes it from the . row', async ({ page }) => {
  await start(page, { directories: ['/fixture/scratch', '/fixture/alpha'] }, { sessions: [{ id: 'loose-1', name: '临时会话', cwd: '/fixture/scratch' }] });
  const loose = rail(page).getByRole('region', { name: '未初始化目录', exact: true });
  await loose.getByRole('button', { name: '将 /fixture/scratch 添加为工作空间', exact: true }).click();
  await expect(pathField(page)).toHaveValue('/fixture/scratch'); await expect(dirRow(page, '.')).toHaveClass(/is-active/);
  const sent = registered(page); await rowAction(page, '.', '固定').click();
  expect((await sent).postDataJSON()).toEqual({ path: '/fixture/scratch' });
  await done(page).click(); await expect(loose).toHaveCount(0);
});

test('an initialPath browse failure falls back to the default start, and a failed fallback shows the error without loading', async ({ page }) => {
  await start(page, { directories: ['/fixture/scratch', '/fixture/alpha'] }, { sessions: [{ id: 'loose-1', name: '临时会话', cwd: '/fixture/scratch' }] });
  let phase = 'initial-fail'; const calls: string[] = [];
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

test('a registration failure stays in the dialog with its row; closing while registering reports the outcome in a toast', async ({ page }) => {
  await start(page);
  const work = rail(page).getByTitle('/fixture/work', { exact: true });
  if (await work.getAttribute('aria-expanded') !== 'true') await work.click(); await expect(work).toHaveAttribute('aria-expanded', 'true');
  const toastBox = page.locator('.desktop-toast');
  await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click(); await expect(pathField(page)).toHaveValue('/fixture');
  await page.route('**/api/workspaces/register', route => route.fulfill({ status: 409, json: { error: '主机对该文件夹没有写权限。' } }), { times: 1 });
  await rowAction(page, 'alpha', '固定').click(); await expect(alert(page)).toHaveText('主机对该文件夹没有写权限。');
  await expect(dialog(page)).toBeVisible(); await expect(dirRow(page, 'alpha')).toBeVisible(); await expect(rowAction(page, 'alpha', '固定')).toBeEnabled();
  const cancel = dialog(page).getByRole('button', { name: '取消', exact: true });
  let held = await holdNext(page, 'POST', '/api/workspaces/register');
  await rowAction(page, 'alpha', '固定').click(); await held.seen;
  const registering = dialog(page).getByRole('button', { name: '正在登记…', exact: true });
  await expect(registering).toBeDisabled(); await expect(cancel).toBeEnabled();
  await cancel.click(); await expect(dialog(page)).toHaveCount(0); held.release();
  await expect(toastBox).toHaveText('已登记工作空间 alpha'); await expect(rail(page).getByTitle('/fixture/alpha', { exact: true })).toBeVisible();
  await expect(work).toHaveAttribute('aria-expanded', 'true');
  await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click(); await expect(pathField(page)).toHaveValue('/fixture');
  held = await holdNext(page, 'POST', '/api/workspaces/register', '已有一项工作空间操作正在进行。');
  await rowAction(page, 'beta', '固定').click(); await held.seen;
  await expect(dialog(page).getByRole('button', { name: '正在登记…', exact: true })).toBeDisabled();
  await dialog(page).getByRole('button', { name: '关闭', exact: true }).click(); await expect(dialog(page)).toHaveCount(0); held.release();
  await expect(toastBox).toHaveText('已有一项工作空间操作正在进行。');
  await expect(rail(page).getByTitle('/fixture/beta', { exact: true })).toHaveCount(0);
});

test('设置\'s 添加工作空间 browses in the page: a folder says why it cannot be added, a new one is made in place, and adding one shows its page', async ({ page }) => {
  await start(page, { directories: ['/fixture/alpha', '/fixture/beta', '/fixture/beta/inner', '/fixture/system'], protected: { '/fixture/system': 'system' } });
  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '添加工作空间', exact: true }).click();
  const shown = settingsPage(page), folders = shown.getByRole('list', { name: '目录', exact: true });
  await expect(folders.getByRole('listitem')).toHaveText(['alpha添加', 'beta添加', 'system系统目录', 'team里面已有工作空间', 'work已添加']);
  await expect(shown.getByRole('button', { name: '用这个文件夹', exact: true })).toHaveCount(0);
  await folders.getByRole('button', { name: 'team', exact: true }).click();
  await expect(folders.getByRole('listitem')).toHaveText(['app已添加']);
  await shown.getByRole('navigation', { name: '路径' }).getByRole('button', { name: 'fixture', exact: true }).click();
  await folders.getByRole('button', { name: 'beta', exact: true }).click();
  await expect(folders.getByRole('listitem')).toHaveText(['inner添加']);
  await shown.getByRole('button', { name: '新建文件夹', exact: true }).click();
  const form = shown.getByRole('group', { name: '新建文件夹', exact: true });
  const name = form.getByRole('textbox', { name: '文件夹名', exact: true });
  await name.fill('a/b');
  await name.press('Enter');
  await expect(form.getByRole('alert')).toContainText('名称不能为空');
  await name.fill('notes');
  await form.getByRole('button', { name: '添加', exact: true }).click();
  await expect(folders.getByRole('listitem')).toHaveText(['inner添加', 'notes添加']);
  await page.route('**/api/workspaces/register', route => route.fulfill({ status: 409, json: { error: '另一个工作空间操作正在进行，请稍后重试。' } }), { times: 1 });
  const add = folders.getByRole('button', { name: '添加 notes', exact: true });
  await add.click();
  await expect(shown.getByRole('alert')).toHaveText('另一个工作空间操作正在进行，请稍后重试。');
  const sent = registered(page);
  await add.click();
  expect((await sent).postDataJSON()).toEqual({ path: '/fixture/beta/notes' });
  await expect(shown.getByRole('heading', { name: 'notes', level: 2 })).toBeVisible();
  await expect(page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: 'notes', exact: true })).toHaveAttribute('aria-current', 'page');
});
