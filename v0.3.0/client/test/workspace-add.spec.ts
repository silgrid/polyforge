// carries: v0.3.0/client/src/renderer/WorkspaceAdd.tsx, v0.3.0/client/src/renderer/workspace-add.css, v0.3.0/client/src/shared/workspace-wire.ts, v0.3.0/client/src/renderer/App.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const dialog = (page: Page) => page.getByRole('dialog', { name: '添加工作空间' });
const entries = (page: Page) => dialog(page).getByRole('list', { name: '目录列表' });
const spaces = (page: Page) => dialog(page).getByRole('region', { name: '已添加的工作空间' });
const location = (page: Page) => dialog(page).getByLabel('目录路径', { exact: true });
const addHere = (page: Page) => dialog(page).getByRole('button', { name: '添加此文件夹', exact: true });

async function signIn(page: Page) {
  await page.getByRole('button', { name: '设置工作站', exact: true }).click();
  await page.getByLabel('工作站地址').fill(new URL(page.url()).origin);
  await page.getByLabel('Pi Web 密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function openAdd(page: Page, workspaces: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: { workspaces: {
    directories: ['/fixture/alpha', '/fixture/beta', '/fixture/beta/inner', '/fixture/readonly', '/fixture/team', '/fixture/team/app',
      '/fixture/.cache'],
    list: [{ path: '/fixture/work', name: 'work', bindings: [] }, { path: '/fixture/team/app', name: 'app', bindings: [] }],
    ...workspaces,
  } } })).ok()).toBe(true);
  await page.goto('/');
  await signIn(page);
  await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click();
  await expect(location(page)).toHaveValue('/fixture');
}

const writes = (page: Page, method: string) => page.waitForRequest(request =>
  new URL(request.url()).pathname === '/api/workspaces/directories' && request.method() === method);

test.use({ viewport: { width: 1280, height: 900 } });

test('the picker browses like Pi Web\'s: path bar, parent row, row states, typed paths and hidden folders', async ({ page }) => {
  await openAdd(page);
  await expect(entries(page).locator('.workspace-add-entry')).toHaveText(['alpha', 'beta', 'readonly只读', 'team包含工作空间', 'work已是工作空间']);
  // Only a free folder carries the row actions; the others say why they cannot be added.
  await expect(entries(page).getByRole('button', { name: '将 alpha 添加为工作空间', exact: true })).toBeVisible();
  for (const name of ['work', 'team', 'readonly']) {
    await expect(entries(page).getByRole('button', { name: `重命名 ${name}`, exact: true })).toHaveCount(0);
  }
  await expect(addHere(page)).toBeDisabled();
  await expect(dialog(page).locator('.workspace-add-target')).toHaveText('工作站根目录本身不能作为工作空间：进入或新建一个子文件夹。');
  await expect(dialog(page).getByRole('button', { name: '上级目录', exact: true })).toBeDisabled();

  await entries(page).getByRole('button', { name: 'beta', exact: true }).click();
  await expect(location(page)).toHaveValue('/fixture/beta');
  await expect(entries(page).locator('.workspace-add-entry')).toHaveText(['转到上级目录', 'inner']);
  await expect(dialog(page).getByText('将添加：/fixture/beta')).toBeVisible();
  await expect(addHere(page)).toBeEnabled();
  await entries(page).getByRole('button', { name: '转到上级目录', exact: true }).click();
  await expect(location(page)).toHaveValue('/fixture');
  await entries(page).getByRole('button', { name: /^team/ }).click();
  await expect(dialog(page).locator('.workspace-add-target')).toHaveText('此目录包含工作空间，不能作为工作空间。');
  await expect(entries(page).locator('.workspace-add-entry')).toHaveText(['转到上级目录', 'app已是工作空间']);
  await dialog(page).getByRole('button', { name: '上级目录', exact: true }).click();
  await expect(location(page)).toHaveValue('/fixture');

  // A typed path is relative to the listed folder; a path the workstation refuses keeps the listing and says why.
  await location(page).fill('beta/./inner/');
  await expect(addHere(page)).toBeDisabled();
  await expect(dialog(page).locator('.workspace-add-target')).toHaveText('按「转到」打开输入的路径后再添加。');
  await dialog(page).getByRole('button', { name: '转到', exact: true }).click();
  await expect(location(page)).toHaveValue('/fixture/beta/inner');
  await location(page).fill('/fixture/../etc');
  await location(page).press('Enter');
  await expect(dialog(page).getByRole('alert')).toHaveText('无法打开 /etc：只能浏览工作站根目录下的真实目录（不含符号链接）。');
  await expect(entries(page).locator('.workspace-add-entry')).toHaveText(['转到上级目录']);
  await location(page).fill('/fixture/missing');
  await location(page).press('Enter');
  await expect(dialog(page).getByRole('alert')).toHaveText('无法打开 /fixture/missing：目录不存在。');

  await location(page).fill('/fixture');
  await location(page).press('Enter');
  await expect(entries(page).getByRole('button', { name: '.cache', exact: true })).toHaveCount(0);
  const listed = page.waitForRequest(request => new URL(request.url()).searchParams.get('hidden') === '1');
  await dialog(page).getByLabel('显示隐藏目录').check();
  await listed;
  await expect(entries(page).getByRole('button', { name: '.cache', exact: true })).toBeVisible();
  await expect(dialog(page)).toBeVisible();
});

test('folders are created, renamed and deleted in inline steps; the workstation\'s refusals show in place', async ({ page }) => {
  await openAdd(page, { nonEmpty: ['/fixture/alpha'] });
  await dialog(page).getByRole('button', { name: '在此新建文件夹', exact: true }).click();
  const name = dialog(page).getByRole('textbox', { name: '新文件夹名称', exact: true });
  await expect(name).toBeFocused();
  await expect(name).toHaveAttribute('maxlength', '64');
  await name.fill('../x');
  await expect(dialog(page).getByRole('group', { name: '新文件夹名称' }).getByRole('alert')).toContainText('不能包含斜杠');
  await expect(dialog(page).getByRole('button', { name: '新建', exact: true })).toBeDisabled();
  // Escape ends the step, not the dialog.
  await name.press('Escape');
  await expect(name).toHaveCount(0);
  await expect(dialog(page)).toBeVisible();

  await dialog(page).getByRole('button', { name: '在此新建文件夹', exact: true }).click();
  await name.fill('beta');
  await name.press('Enter');
  await expect(dialog(page).getByRole('group', { name: '新文件夹名称' }).getByRole('alert')).toHaveText('已存在同名目录或文件。');
  await name.fill('gamma');
  const created = writes(page, 'POST');
  await name.press('Enter');
  expect((await created).postDataJSON()).toEqual({ path: '/fixture/gamma' });
  // The picker opens the new folder, ready to add.
  await expect(location(page)).toHaveValue('/fixture/gamma');
  await expect(dialog(page).getByRole('status')).toHaveText('已新建文件夹 gamma。');
  await expect(dialog(page).getByText('将添加：/fixture/gamma')).toBeVisible();

  await dialog(page).getByRole('button', { name: '上级目录', exact: true }).click();
  await entries(page).getByRole('button', { name: '在 beta 中新建文件夹', exact: true }).click();
  await entries(page).getByRole('textbox', { name: '新文件夹名称', exact: true }).fill('deep');
  await entries(page).getByRole('button', { name: '新建', exact: true }).click();
  await expect(location(page)).toHaveValue('/fixture/beta/deep');
  await dialog(page).getByRole('button', { name: '上级目录', exact: true }).click();
  await dialog(page).getByRole('button', { name: '上级目录', exact: true }).click();

  await entries(page).getByRole('button', { name: '重命名 gamma', exact: true }).click();
  const rename = entries(page).getByRole('textbox', { name: '新的目录名称', exact: true });
  await expect(rename).toHaveValue('gamma');
  await expect(entries(page).getByRole('button', { name: '重命名', exact: true })).toBeDisabled();
  await rename.fill('alpha');
  await rename.press('Enter');
  await expect(entries(page).getByRole('group', { name: '新的目录名称' }).getByRole('alert')).toHaveText('已存在同名目录或文件。');
  await rename.fill('delta');
  const renamed = writes(page, 'PATCH');
  await entries(page).getByRole('button', { name: '重命名', exact: true }).click();
  expect((await renamed).postDataJSON()).toEqual({ path: '/fixture/gamma', name: 'delta' });
  await expect(dialog(page).getByRole('status')).toHaveText('已将 gamma 重命名为 delta。');
  await expect(entries(page).getByRole('button', { name: 'delta', exact: true })).toBeVisible();
  await expect(entries(page).getByRole('button', { name: 'gamma', exact: true })).toHaveCount(0);

  // Only an empty folder can be deleted: one with a subfolder or files is refused and stays.
  for (const full of ['alpha', 'beta']) {
    await entries(page).getByRole('button', { name: `删除 ${full}`, exact: true }).click();
    const confirm = entries(page).getByRole('group', { name: '删除目录' });
    await expect(confirm).toContainText(`删除空目录 ${full}？`);
    await confirm.getByRole('button', { name: '删除', exact: true }).click();
    await expect(confirm.getByRole('alert')).toHaveText('目录不为空：只能删除空目录。');
    await confirm.getByRole('button', { name: '取消', exact: true }).click();
  }
  await entries(page).getByRole('button', { name: '删除 delta', exact: true }).click();
  const deleted = writes(page, 'DELETE');
  await entries(page).getByRole('group', { name: '删除目录' }).getByRole('button', { name: '删除', exact: true }).click();
  expect(new URL((await deleted).url()).searchParams.get('path')).toBe('/fixture/delta');
  await expect(dialog(page).getByRole('status')).toHaveText('已删除 delta。');
  await expect(entries(page).locator('.workspace-add-entry')).toHaveText(['alpha', 'beta', 'readonly只读', 'team包含工作空间', 'work已是工作空间']);
});

test('adding registers the browsed folder or a row\'s, runs pf init and retries a failed init with pf\'s own text', async ({ page }) => {
  await openAdd(page, { initFailures: 1 });
  const posted = page.waitForRequest(request => new URL(request.url()).pathname === '/api/workspaces' && request.method() === 'POST');
  await entries(page).getByRole('button', { name: '将 alpha 添加为工作空间', exact: true }).click();
  expect((await posted).postDataJSON()).toEqual({ path: '/fixture/alpha' });
  await expect(dialog(page).getByRole('status')).toContainText('已添加工作空间 alpha');
  await expect(dialog(page).getByRole('status')).toContainText('初始化未全部成功');
  const results = dialog(page).getByRole('list', { name: '初始化结果' });
  await expect(results).toContainText('pf: init: open /fixture/x/AGENTS.md: permission denied');
  // The registration stays: the sidebar lists the workspace while its init failed.
  await expect(rail(page).getByTitle('/fixture/alpha', { exact: true })).toBeVisible();
  const retried = page.waitForRequest(request => new URL(request.url()).pathname === '/api/workspaces/init');
  await results.getByRole('button', { name: '重试初始化', exact: true }).click();
  expect((await retried).postDataJSON()).toEqual({ path: '/fixture/alpha', profile: null });
  await expect(results).toHaveText(['pf init已初始化。尚未配置项目：配置项目后会补写记忆策略。']);
  await dialog(page).getByRole('button', { name: '完成', exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);

  await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click();
  await expect(entries(page).getByRole('button', { name: /^alpha/ })).toHaveText('alpha已是工作空间');
  await expect(spaces(page).getByRole('listitem')).toHaveText([/^work/, /^app/, /^alpha/]);
  await entries(page).getByRole('button', { name: 'beta', exact: true }).click();
  await addHere(page).click();
  await expect(dialog(page).getByRole('status')).toContainText('已添加工作空间 beta');
  await expect(dialog(page).getByRole('list', { name: '初始化结果' })).toHaveText(['pf init已初始化。尚未配置项目：配置项目后会补写记忆策略。']);
  await dialog(page).getByRole('button', { name: '完成', exact: true }).click();
  await expect(rail(page).getByTitle('/fixture/beta', { exact: true })).toBeVisible();
});

test('the added workspaces rename their display name and are removed only as the workstation allows', async ({ page }) => {
  await openAdd(page, { list: [
    { path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] },
    { path: '/fixture/alpha', name: 'alpha', bindings: [] },
  ] });
  const rows = spaces(page).getByRole('listitem');
  await expect(rows).toHaveText(['work/fixture/work', 'alpha/fixture/alpha']);
  await spaces(page).getByRole('button', { name: '重命名工作空间 alpha', exact: true }).click();
  const display = spaces(page).getByRole('textbox', { name: '显示名称', exact: true });
  await expect(display).toHaveValue('alpha');
  await expect(spaces(page).getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  await display.fill('Alpha 项目');
  await display.press('Enter');
  await expect(rows).toHaveText(['work/fixture/work', 'Alpha 项目/fixture/alpha']);
  // The sidebar behind the dialog reads the workspaces again at once.
  const sidebarAlpha = rail(page).getByTitle('/fixture/alpha', { exact: true });
  await expect(sidebarAlpha).toContainText('Alpha 项目');

  // A Cell still maps work, and it is that Cell's only workspace: the refusal says both.
  await spaces(page).getByRole('button', { name: '移除工作空间 work', exact: true }).click();
  const confirm = spaces(page).getByRole('group', { name: '移除工作空间' });
  await expect(confirm).toContainText('目录和其中的文件都保留');
  await confirm.getByRole('button', { name: '移除', exact: true }).click();
  await expect(confirm.getByRole('alert')).toContainText('仍有 Cell 映射这个目录：default');
  await expect(confirm.getByRole('alert')).toContainText('这是 Cell default 唯一的工作空间：请先给 Cell default 绑定其他工作空间（默认 Cell 不能移除）。');
  await confirm.getByRole('button', { name: '取消', exact: true }).click();

  await spaces(page).getByRole('button', { name: '移除工作空间 Alpha 项目', exact: true }).click();
  await spaces(page).getByRole('group', { name: '移除工作空间' }).getByRole('button', { name: '移除', exact: true }).click();
  await expect(rows).toHaveText(['work/fixture/work']);
  await expect(sidebarAlpha).toHaveCount(0);
  // The folder stays and can be added again.
  await expect(entries(page).getByRole('button', { name: 'alpha', exact: true })).toBeVisible();
  await expect(entries(page).getByRole('button', { name: '将 alpha 添加为工作空间', exact: true })).toBeVisible();
});

test('the picker in light and dark', async ({ page }, testInfo) => {
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await openAdd(page, { list: [
      { path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] },
      { path: '/fixture/team/app', name: 'Team App', bindings: [] },
    ] });
    await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
    await entries(page).getByRole('button', { name: '重命名 beta', exact: true }).click();
    await entries(page).getByRole('textbox', { name: '新的目录名称', exact: true }).fill('beta-2');
    await dialog(page).screenshot({ path: testInfo.outputPath(`workspace-add-${colorScheme}.png`) });
    await page.screenshot({ path: testInfo.outputPath(`workspace-add-${colorScheme}-window.png`) });
  }
});
