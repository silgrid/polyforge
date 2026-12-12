// carries: apps/client/src/renderer/settings/SettingsWorkspaces.tsx, apps/client/src/renderer/WorkspaceAdd.tsx, apps/client/src/renderer/App.tsx, apps/client/src/renderer/SessionView.tsx, apps/client/src/renderer/PanePicker.tsx, apps/client/src/renderer/ScopePicker.tsx, apps/client/src/shared/workspace-wire.ts, apps/client/src/shared/pi-web.ts, packages/shared/src/workspaces.ts
// A workspace's life after it is added: 停用 and 启用 in Settings (the sidebar's menu opens it there; pf and the folder untouched), a
// project the AIHub maps elsewhere refused by name with a one-step 「从 A 解绑后绑到这里」, and deleting for good from
// Settings behind the typed name, its sessions kept as read-only history under 「已删除的工作空间」.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { scopeChoices } from './scope-picker.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const workspaceList = (page: Page) => settings(page).getByRole('navigation', { name: '工作空间列表' });
const detail = (page: Page) => settings(page).getByRole('region', { name: '工作空间详情' });
/** A workspace's tab on a desktop (dev.31 SETLAYOUT): 基本信息, 项目绑定, 维护; each workspace picked opens on 基本信息. */
const workspaceTab = (page: Page, name: '基本信息' | '项目绑定' | '维护') => detail(page).getByRole('tab', { name, exact: true });
const group = (page: Page, path: string) => rail(page).getByTitle(path, { exact: true });

async function start(page: Page, workspaces: Record<string, unknown>) {
  expect((await page.request.post('/__fixture/reset', { data: { workspaces: {
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }],
    candidates: { default: [{ name: 'polyforge', description: '主仓库' }, { name: 'sandbox' }] },
    ...workspaces,
  } } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function workspaceMenu(page: Page, name: string, item: string) {
  await rail(page).locator('.shell-directory-head').filter({ has: page.locator(`summary[aria-label="${name} 工作空间菜单"]`) }).hover();
  await rail(page).locator(`summary[aria-label="${name} 工作空间菜单"]`).click();
  await rail(page).getByRole('menu', { name: `${name} 工作空间菜单` }).getByRole('menuitem', { name: item, exact: true }).click();
}

async function openWorkspaceSettings(page: Page) {
  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  await settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '工作空间', exact: true }).click();
}

test.use({ viewport: { width: 1280, height: 900 } });

test('native workspaces register an existing host path and only deregister its real path', async ({ page }) => {
  const path = '/srv/projects/actual work';
  const alias = '/data/work-link';
  await start(page, { native: true, directories: [path], aliases: { [alias]: path },
    unregistered: [{ path, profile: 'default', projects: ['sandbox'] }] });
  const requests: [string, unknown][] = [];
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (pathname === '/api/workspaces/folders' || pathname === '/api/workspaces/delete' ||
        (pathname.startsWith('/api/workspaces') && request.method() === 'POST')) requests.push([pathname, request.postDataJSON()]);
  });
  await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click();
  const add = page.getByRole('dialog', { name: '添加工作空间' });
  const input = add.getByLabel('主机目录的绝对路径');
  const register = add.getByRole('button', { name: '登记', exact: true });
  // A browser has no SFTP of the Mac app: only the path is typed.
  await expect(add.getByRole('button', { name: '浏览主机文件夹…' })).toHaveCount(0);
  await input.fill('relative/dir');
  await expect(register).toBeDisabled();
  await input.fill('/srv/missing');
  await register.click();
  await expect(add.getByRole('alert')).toHaveText('目录不存在或无法确认。');
  await input.fill(alias);
  await register.click();
  await expect(add.getByText(path, { exact: true })).toBeVisible();
  await add.getByRole('button', { name: '完成' }).click();
  await expect(group(page, path)).toBeVisible();
  await openWorkspaceSettings(page);
  await workspaceList(page).getByRole('button', { name: /actual work/ }).click();
  await workspaceTab(page, '维护').click();
  await expect(detail(page).getByRole('button', { name: '删除工作空间' })).toHaveCount(0);
  await detail(page).getByRole('button', { name: '注销工作空间' }).click();
  const remove = page.getByRole('dialog', { name: '注销工作空间' });
  await expect(remove.getByText(/不删除目录、文件或 capsule/)).toBeVisible();
  await page.route('**/api/workspaces/deregister', route => route.fulfill({ status: 409,
    json: { error: '请先关闭终端。', blockers: ['请先关闭终端。'] } }), { times: 1 });
  await remove.getByRole('button', { name: '注销', exact: true }).click();
  await expect(remove.getByRole('alert')).toHaveText('请先关闭终端。');
  await remove.getByRole('button', { name: '注销', exact: true }).click();
  await expect(remove).toHaveCount(0);
  await expect(group(page, path)).toHaveCount(0);
  await workspaceList(page).getByRole('button', { name: /未登记的映射/ }).click();
  await detail(page).getByRole('button', { name: '登记此目录' }).click();
  await expect(input).toHaveValue(path);
  await register.click();
  await expect(add.getByText(path, { exact: true })).toBeVisible();
  expect(requests).toEqual([
    ['/api/workspaces/register', { path: '/srv/missing' }], ['/api/workspaces/register', { path: alias }],
    ['/api/workspaces/deregister', { path }], ['/api/workspaces/deregister', { path }], ['/api/workspaces/register', { path }],
  ]);
});

test('native deregistration keeps existing sessions as read-only history', async ({ page }) => {
  await start(page, { native: true });
  await openWorkspaceSettings(page);
  await workspaceTab(page, '维护').click();
  await detail(page).getByRole('button', { name: '注销工作空间' }).click();
  const remove = page.getByRole('dialog', { name: '注销工作空间' });
  await remove.getByRole('button', { name: '注销', exact: true }).click();
  await expect(remove).toHaveCount(0);
  await settings(page).getByRole('button', { name: '关闭设置' }).click();
  await rail(page).getByRole('region', { name: '已注销的工作空间' }).getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  await expect(page.getByText('工作空间「work」已注销，此会话只读：', { exact: false })).toBeVisible();
});

test('a malformed mode response does not expose add or destructive workspace controls', async ({ page }) => {
  await page.route('**/api/version', route => route.fulfill({ json: { version: '0.3.0-rc.5' } }));
  await start(page, { native: true });
  await expect(rail(page).getByRole('button', { name: '添加工作空间', exact: true })).toBeDisabled();
  await openWorkspaceSettings(page);
  await expect(workspaceList(page).getByRole('alert')).toContainText('无法确认工作空间操作方式');
  await workspaceTab(page, '维护').click();
  await expect(detail(page).getByRole('button', { name: /删除工作空间|注销工作空间/ })).toHaveCount(0);
});

test('停用 hides a workspace and its sessions from the sidebar and the pickers; the sidebar\'s 停用 opens Settings at its 启用 switch, 已停用 lists it and the switch brings it back', async ({ page }) => {
  await start(page, { list: [
    { path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] },
    { path: '/fixture/alpha', name: 'alpha', bindings: [{ profile: 'default', projects: ['sandbox'] }] },
    { path: '/fixture/beta', name: 'beta', bindings: [] },
  ] });
  await expect(rail(page).getByRole('button', { name: /Pi 历史/ })).toBeVisible();
  const patches: unknown[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/workspaces' && request.method() === 'PATCH') patches.push(request.postDataJSON());
  });
  // Q6: the sidebar's 停用 is Settings › 工作空间's row: the switch of that workspace, focused; nothing is written yet.
  await workspaceMenu(page, 'work', '停用');
  await expect(page.getByRole('dialog', { name: '停用工作空间' })).toHaveCount(0);
  await expect(detail(page).getByRole('heading', { name: 'work', exact: true })).toBeVisible();
  const enabled = detail(page).getByRole('switch', { name: '启用' });
  await expect(enabled).toBeFocused();
  expect(patches).toEqual([]);
  await enabled.uncheck();
  await expect.poll(() => patches).toEqual([{ path: '/fixture/work', disabled: true }]);
  // Its page keeps the auto-claim warning in view.
  await expect(detail(page).getByRole('note')).toHaveText('停用不会停止自动认领（AIHub default·polyforge）；要停止，请解除「项目绑定」里的项目绑定。');
  const disabled = workspaceList(page).getByRole('region', { name: '已停用' });
  await expect(workspaceList(page).locator(':scope > .pf-settings-list-row')).toHaveText([/^alpha/, /^beta/]);
  await expect(disabled.getByRole('button', { name: /^work/ })).toBeVisible();
  // One place turns it on again (K19): the switch, not a button in the list.
  await expect(disabled.getByRole('button', { name: '启用 work', exact: true })).toHaveCount(0);
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  // The group and its sessions leave the sidebar; they do not fall back to a directory group either.
  await expect(group(page, '/fixture/work')).toHaveCount(0);
  await expect(rail(page).getByRole('button', { name: /Pi 历史/ })).toHaveCount(0);
  await expect(rail(page).getByRole('region', { name: '未初始化目录' })).toHaveCount(0);
  await expect(group(page, '/fixture/alpha')).toBeVisible();
  // The data pages' workspace picker leaves it out too.
  await rail(page).getByRole('button', { name: '记忆', exact: true }).click();
  expect(Object.keys(await scopeChoices(page))).toEqual(['alpha', 'beta']);

  await openWorkspaceSettings(page);
  await workspaceList(page).getByRole('region', { name: '已停用' }).getByRole('button', { name: /^work/ }).click();
  await detail(page).getByRole('switch', { name: '启用' }).check();
  await expect(workspaceList(page).getByRole('region', { name: '已停用' })).toHaveCount(0);
  expect(patches).toEqual([{ path: '/fixture/work', disabled: true }, { path: '/fixture/work', disabled: false }]);
  // The sidebar's 重命名 opens the name field, focused; Enter saves it (the registry only).
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  await workspaceMenu(page, 'work', '重命名');
  await expect(page.getByRole('dialog', { name: '重命名工作空间' })).toHaveCount(0);
  const name = detail(page).getByRole('textbox', { name: '名称', exact: true });
  await expect(name).toBeFocused();
  await name.fill('Work 主仓');
  await name.press('Enter');
  await expect(workspaceList(page).getByRole('button', { name: /^Work 主仓/ })).toBeVisible();
  expect(patches.at(-1)).toEqual({ path: '/fixture/work', name: 'Work 主仓' });
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  await expect(group(page, '/fixture/work')).toContainText('Work 主仓');
  expect(Object.keys(await scopeChoices(page))).toEqual(['Work 主仓', 'alpha', 'beta']);
});

test('a project the AIHub maps to another workspace is named on binding, and 「从 A 解绑后绑到这里」 moves it in one step; the add dialog says so too', async ({ page }) => {
  await start(page, { list: [
    { path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] },
    { path: '/fixture/alpha', name: 'alpha', bindings: [] },
  ] });
  await openWorkspaceSettings(page);
  await workspaceList(page).getByRole('button', { name: /^alpha/ }).click();
  await workspaceTab(page, '项目绑定').click();
  const cell = detail(page).getByRole('region', { name: 'AIHub default' });
  await expect(cell.locator('label', { hasText: 'polyforge' })).toContainText('已绑定到工作空间 work');
  const refused = page.waitForResponse(response => new URL(response.url()).pathname === '/api/workspaces/binding');
  // A click, not check(): the refusal can untick it before check() looks.
  await cell.getByRole('checkbox', { name: /^polyforge/ }).click();
  expect((await refused).status()).toBe(409);
  await expect(cell.getByRole('alert')).toHaveText('项目 polyforge 已绑定到工作空间 work（AIHub default）。');
  await expect(cell.getByRole('checkbox', { name: /^polyforge/ })).not.toBeChecked();
  const moved = page.waitForRequest(request => new URL(request.url()).pathname === '/api/workspaces/binding');
  await cell.getByRole('button', { name: '从 work 解绑后绑到这里', exact: true }).click();
  expect((await moved).postDataJSON()).toEqual({ path: '/fixture/alpha', profile: 'default', projects: ['polyforge'], expectHash: 'sha-1',
    release: ['/fixture/work'] });
  await expect(cell.getByRole('checkbox', { name: /^polyforge/ })).toBeChecked();
  await expect(cell.getByRole('alert')).toHaveCount(0);
  await expect(workspaceList(page).getByRole('button', { name: /^work/ })).toContainText('未配置项目');
  await expect(workspaceList(page).getByRole('button', { name: /^alpha/ })).toContainText('1 个 AIHub');
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();

  // Adding: the picker names where a project is bound, and the add is refused with that reason, nothing added.
  await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click();
  const add = page.getByRole('dialog', { name: '添加工作空间' });
  await add.getByRole('textbox', { name: '名称', exact: true }).fill('gamma');
  await add.getByRole('checkbox', { name: /^关联 AIHub · 项目/ }).check();
  const option = add.locator('label', { hasText: 'default.polyforge' });
  await expect(option).toContainText('已绑定到工作空间 alpha');
  await option.getByRole('checkbox').check();
  await add.getByRole('button', { name: '添加', exact: true }).click();
  await expect(add.getByRole('alert')).toHaveText('项目 polyforge 已绑定到工作空间 alpha（AIHub default）。\n未做任何更改。');
  await expect(group(page, '/fixture/gamma')).toHaveCount(0);
});

test('deleting a workspace needs its typed name and no blocker; its sessions stay read-only under 已删除的工作空间, to continue in a new session or delete', async ({ page }) => {
  await start(page, { list: [
    { path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] },
    { path: '/fixture/alpha', name: 'alpha', bindings: [] },
  ] });
  await openWorkspaceSettings(page);
  await workspaceList(page).getByRole('button', { name: /^work/ }).click();
  // The first check finds a work item in flight: it is named, and the name cannot even be typed.
  const plan = (url: URL) => url.pathname === '/api/workspaces/delete' && url.searchParams.get('path') === '/fixture/work';
  await page.route(plan, route => route.fulfill({ json: { path: '/fixture/work', name: 'work',
    bindings: [{ profile: 'default', projects: ['polyforge'] }], expect: { default: 'sha-1' }, sessions: 3, capsules: 0,
    blockers: ['AIHub default 有在途工单 polyforge#9，请先处理或取消。'] } }));
  // The entry is a small secondary button in 危险操作 (K2), on 维护; red is only the dialog's confirm key.
  await workspaceTab(page, '维护').click();
  const entry = detail(page).getByRole('region', { name: '危险操作' }).getByRole('button', { name: '删除工作空间', exact: true });
  await expect(entry).toHaveAttribute('data-kind', 'secondary');
  await expect(entry).toHaveAttribute('data-size', 'small');
  await entry.click();
  const remove = page.getByRole('dialog', { name: '删除工作空间' });
  await expect(remove).toContainText('无法恢复。要留文件，请先在侧栏「⋯ → 导出」。');
  await expect(remove.getByRole('alert')).toContainText('AIHub default 有在途工单 polyforge#9，请先处理或取消。');
  const name = remove.getByRole('textbox', { name: '输入工作空间名称「work」以确认' });
  await expect(name).toBeDisabled();
  await expect(remove.getByRole('button', { name: '永久删除', exact: true })).toBeDisabled();
  await page.unroute(plan);
  await remove.getByRole('button', { name: '重新检查', exact: true }).click();
  await expect(remove.getByRole('list', { name: '删除内容' }).getByRole('listitem')).toHaveText([
    '解除映射：AIHub default·polyforge', '删除目录 /fixture/work', '3 个会话保留为只读历史，在侧栏「已删除的工作空间」里查看或单独删除']);
  await expect(remove.getByRole('alert')).toHaveCount(0);
  await name.fill('Work');
  await expect(remove.getByRole('button', { name: '永久删除', exact: true })).toBeDisabled();
  await name.fill('work');
  const deleted = page.waitForRequest(request => new URL(request.url()).pathname === '/api/workspaces/delete' && request.method() === 'POST');
  await remove.getByRole('button', { name: '永久删除', exact: true }).click();
  expect((await deleted).postDataJSON()).toEqual({ path: '/fixture/work', confirmName: 'work', expect: { default: 'sha-1' } });
  await expect(remove).toHaveCount(0);
  await expect(workspaceList(page).getByRole('button', { name: /^work/ })).toHaveCount(0);
  await expect(detail(page).getByRole('heading', { name: 'alpha', exact: true })).toBeVisible();
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();

  // The sessions stay, read only, under 已删除的工作空间.
  const gone = rail(page).getByRole('region', { name: '已删除的工作空间' });
  await expect(group(page, '/fixture/work')).toHaveCount(0);
  await gone.getByRole('button', { name: /^work/ }).click();
  await gone.getByRole('button', { name: /^Pi 历史/ }).click();
  const view = page.locator('.shell-conversations [data-selected="true"]');
  await expect(view.getByRole('note').filter({ hasText: '已删除' })).toContainText('工作空间「work」已删除，此会话只读：可以查看、复制消息，或另起新会话继续。');
  await expect(view.getByText('Pi 历史回答')).toBeVisible();
  await expect(view.getByRole('textbox', { name: '消息' })).toHaveCount(0);
  await expect(view.getByRole('button', { name: '复制' }).first()).toBeVisible();
  const created = page.waitForRequest(request => new URL(request.url()).pathname === '/api/agent/new');
  await view.getByRole('button', { name: '另起新会话继续', exact: true }).click();
  expect((await created).postDataJSON()).toMatchObject({ type: 'ensure_session', cwd: '/fixture' });
  const draft = page.locator('.shell-conversations [data-selected="true"]').getByRole('textbox', { name: '消息' });
  await expect(draft).toHaveValue(/^继续之前的会话「Pi 历史」（工作空间「work」已删除，原会话只读）。要点：\n起始请求：历史提问\n最近回复：Pi 历史回答\n$/);

  // One read-only session goes after the one delete's confirmation (the 「⋯」 menu's), its Claude transcript with it; the
  // others stay.
  const row = gone.locator('.shell-deleted-row', { hasText: 'Claude 历史' });
  await row.hover();
  await row.getByRole('button', { name: '删除会话 Claude 历史', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '删除会话' });
  await expect(confirm).toContainText('删除会话「Claude 历史」？');
  await expect(confirm).toContainText('Claude Code 自己的会话文件（~/.claude/projects 下的会话 JSONL，之后不能再用 claude --resume 打开）');
  await expect(confirm).not.toContainText('归档');
  const removed = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/sessions/seed-claude/delete');
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await removed;
  await expect(gone.getByRole('button', { name: /^Claude 历史/ })).toHaveCount(0);
  await expect(gone.getByRole('button', { name: /^Pi 历史/ })).toBeVisible();
});

test('删除工作空间 closes on ×, 取消 or Esc while it writes: the write finishes behind it and a toast says how it ended', async ({ page }, info) => {
  await start(page, { list: [
    { path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] },
    { path: '/fixture/alpha', name: 'alpha', bindings: [] },
    { path: '/fixture/beta', name: 'beta', bindings: [] },
  ] });
  /** Holds the next request `match` picks until `release`, then lets the fixture answer it (or answers `refusal`). */
  async function hold(match: (url: URL, method: string) => boolean, refusal?: { status: number; json: unknown }) {
    const gate = Promise.withResolvers<void>();
    const seen = Promise.withResolvers<void>();
    let used = false;
    await page.route(url => url.pathname.startsWith('/api/workspaces'), async route => {
      if (used || !match(new URL(route.request().url()), route.request().method())) return route.fallback();
      used = true;
      seen.resolve();
      await gate.promise;
      await (refusal ? route.fulfill(refusal) : route.fallback());
    });
    return { seen: seen.promise, release: () => gate.resolve() };
  }
  const toast = page.locator('.desktop-toast');

  // The delete goes on after ×: the workspace leaves the list, and a toast says so.
  await openWorkspaceSettings(page);
  await workspaceList(page).getByRole('button', { name: /^work/ }).click();
  await workspaceTab(page, '维护').click();
  await detail(page).getByRole('button', { name: '删除工作空间', exact: true }).click();
  const remove = page.getByRole('dialog', { name: '删除工作空间' });
  await remove.getByRole('textbox', { name: '输入工作空间名称「work」以确认' }).fill('work');
  const deleting = await hold((url, method) => url.pathname === '/api/workspaces/delete' && method === 'POST');
  await remove.getByRole('button', { name: '永久删除', exact: true }).click();
  await deleting.seen;
  await expect(remove.getByRole('button', { name: '正在删除…' })).toBeDisabled();
  await expect(remove.getByRole('button', { name: '取消' })).toBeEnabled();
  await page.screenshot({ path: info.outputPath('workspace-delete-pending.png') });
  await remove.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(remove).toHaveCount(0);
  // The owner moves on to another workspace meanwhile: the finished delete does not pull the selection away.
  await workspaceList(page).getByRole('button', { name: /^beta/ }).click();
  await expect(detail(page).getByRole('heading', { name: 'beta', exact: true })).toBeVisible();
  deleting.release();
  await expect(toast).toHaveText('已删除工作空间 work');
  await expect(workspaceList(page).getByRole('button', { name: /^work/ })).toHaveCount(0);
  await expect(detail(page).getByRole('heading', { name: 'beta', exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath('workspace-delete-closed.png') });

  // A delete the host refuses, closed with 取消 meanwhile: the reason comes as a toast.
  await workspaceList(page).getByRole('button', { name: /^alpha/ }).click();
  await workspaceTab(page, '维护').click();
  await detail(page).getByRole('button', { name: '删除工作空间', exact: true }).click();
  await remove.getByRole('textbox', { name: '输入工作空间名称「alpha」以确认' }).fill('alpha');
  const refused = await hold((url, method) => url.pathname === '/api/workspaces/delete' && method === 'POST',
    { status: 409, json: { error: '工作空间 alpha 有运行中的会话。' } });
  await remove.getByRole('button', { name: '永久删除', exact: true }).click();
  await refused.seen;
  await remove.getByRole('button', { name: '取消' }).click();
  await expect(remove).toHaveCount(0);
  refused.release();
  await expect(page.getByRole('alert').filter({ hasText: '删除工作空间 alpha 出错' })).toContainText('工作空间 alpha 有运行中的会话。');
  await expect(workspaceList(page).getByRole('button', { name: /^alpha/ })).toBeVisible();
});

test('closing 删除工作空间 while its plan is read aborts the read', async ({ page }) => {
  await start(page, { list: [
    { path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] },
    { path: '/fixture/beta', name: 'beta', bindings: [] },
  ] });
  // The plan (a read the host may take up to 65 s over) is held at the browser: Esc closes the dialog and drops it.
  const planUrl = (url: URL) => url.pathname === '/api/workspaces/delete';
  await page.route(planUrl, route => route.request().method() === 'GET' ? new Promise<void>(() => {}) : route.fallback());
  await openWorkspaceSettings(page);
  await workspaceList(page).getByRole('button', { name: /^work/ }).click();
  const planDropped = page.waitForEvent('requestfailed', request => request.method() === 'GET'
    && new URL(request.url()).pathname === '/api/workspaces/delete' && request.failure()?.errorText === 'net::ERR_ABORTED');
  await workspaceTab(page, '维护').click();
  await detail(page).getByRole('button', { name: '删除工作空间', exact: true }).click();
  const remove = page.getByRole('dialog', { name: '删除工作空间' });
  await expect(remove.getByRole('status')).toHaveText('正在检查能否删除…');
  await page.keyboard.press('Escape');
  await expect(remove).toHaveCount(0);
  await planDropped;
  await page.unroute(planUrl);
});

test('a failed 「从 A 解绑后绑到这里」 says why and keeps its button, so it can be retried', async ({ page }) => {
  await start(page, { list: [
    { path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] },
    { path: '/fixture/alpha', name: 'alpha', bindings: [] },
  ] });
  await openWorkspaceSettings(page);
  await workspaceList(page).getByRole('button', { name: /^alpha/ }).click();
  await workspaceTab(page, '项目绑定').click();
  const cell = detail(page).getByRole('region', { name: 'AIHub default' });
  // A click, not check(): the refusal can untick it before check() looks.
  await cell.getByRole('checkbox', { name: /^polyforge/ }).click();
  await expect(cell.getByRole('alert')).toHaveText('项目 polyforge 已绑定到工作空间 work（AIHub default）。');
  const offer = cell.getByRole('group', { name: '绑定冲突' });
  const move = offer.getByRole('button', { name: '从 work 解绑后绑到这里', exact: true });
  // pf refuses the write (the Cell file changed meanwhile), then the request does not reach the host at all.
  await page.route('**/api/workspaces/binding', route => route.fulfill({ status: 409,
    json: { error: 'config: the config file changed since it was read (CORE-409)', code: 'CORE-409', source: 'pf' } }), { times: 1 });
  await move.click();
  await expect(offer.getByRole('alert')).toHaveText('配置已变，请刷新后重试。');
  await expect(move).toBeEnabled();
  await page.route('**/api/workspaces/binding', route => route.abort('connectionrefused'), { times: 1 });
  await move.click();
  await expect(offer.getByRole('alert')).not.toHaveText('');
  await expect(move).toBeEnabled();
  await move.click();
  await expect(cell.getByRole('checkbox', { name: /^polyforge/ })).toBeChecked();
  await expect(offer).toHaveCount(0);
});

test('the sidebar\'s 重新初始化 opens Settings at the workspace\'s 维护: pf init once per mapped AIHub, its button off until each answered; the page names the host location', async ({ page }) => {
  await start(page, { hostRoot: '/srv/polyforge/workspace', cells: [
    { profile: 'default', state: 'serving', configHash: 'sha-1' }, { profile: 'team', state: 'serving', configHash: 'sha-2' }], list: [
    { path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }, { profile: 'team', projects: ['docs'] }] },
  ], initFailures: 1 });
  const inits: unknown[] = [];
  const gate = Promise.withResolvers<void>();
  await page.route(url => url.pathname === '/api/workspaces/init', async route => {
    inits.push(route.request().postDataJSON());
    if (inits.length === 1) await gate.promise;
    await route.fallback();
  });
  await workspaceMenu(page, 'work', '重新初始化');
  await expect(page.getByRole('dialog', { name: '重新初始化工作空间' })).toHaveCount(0);
  await expect(detail(page).getByRole('heading', { name: 'work', exact: true })).toBeVisible();
  await expect(detail(page)).toContainText('主机位置：/srv/polyforge/workspace/work');
  await expect(detail(page)).not.toContainText('/fixture/work');
  const maintenance = detail(page).getByRole('region', { name: '维护', exact: true });
  await expect(maintenance).toBeInViewport();
  expect(inits).toEqual([]);
  await maintenance.getByRole('button', { name: '重新初始化', exact: true }).click();
  await expect(maintenance.getByRole('button', { name: '正在初始化（1/2）…' })).toBeDisabled();
  gate.resolve();
  const results = maintenance.getByRole('list', { name: '初始化结果' }).getByRole('listitem');
  await expect(results).toHaveCount(2);
  await expect(maintenance.getByRole('button', { name: '重新初始化', exact: true })).toBeEnabled();
  expect(inits).toEqual([{ path: '/fixture/work', profile: 'default' }, { path: '/fixture/work', profile: 'team' }]);
  // The first run failed (the fixture's one failure): its own retry runs it again.
  await expect(results.first()).toContainText('初始化失败。');
  await expect(results.nth(1)).toContainText('已初始化，并写入默认记忆策略。');
  await results.first().getByRole('button', { name: '重试初始化', exact: true }).click();
  await expect(results.first()).toContainText('已初始化，并写入默认记忆策略。');
  expect(inits).toHaveLength(3);
});

test('a proxy\'s 502 on the sidebar\'s workspace read (the host restarting, the network) is read again by itself; one that lasts leaves the sidebar quiet and is read again once the host answers', async ({ page }) => {
  // Caddy or tailscale serve in front of a host that is restarting answers 502 with no body (owner 12-04, dev.28).
  let failures = 2;
  let failed = 0;
  let served = 0;
  await page.route('**/api/workspaces', route => {
    if (route.request().method() !== 'GET') return route.fallback();
    if (failures > 0) {
      failures--;
      failed++;
      return route.fulfill({ status: 502, body: '' });
    }
    served++;
    return route.fallback();
  });
  await start(page, { list: [{ path: '/fixture/work', name: 'work', bindings: [] }] });
  const note = rail(page).getByRole('alert').filter({ hasText: '无法读取工作空间' });
  await expect.poll(() => served).toBeGreaterThan(0);
  expect(failed).toBe(2);
  await expect(note).toHaveCount(0);
  await expect(group(page, '/fixture/work')).toBeVisible();

  // One that outlasts the retries (1 s, 2 s, 4 s) is the connection bar's to say, not the sidebar's.
  failures = Number.POSITIVE_INFINITY;
  failed = 0;
  served = 0;
  await page.reload();
  await expect.poll(() => failed, { timeout: 15_000 }).toBeGreaterThanOrEqual(4);
  await expect(note).toHaveCount(0);
  await expect(rail(page)).not.toContainText('主机服务暂时连不上');
  // The host answers again: once the page's connection is back, the sidebar reads the workspaces by itself.
  failures = 0;
  await expect(group(page, '/fixture/work')).toBeVisible({ timeout: 30_000 });
  await expect(note).toHaveCount(0);
});
