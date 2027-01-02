// carries: packages/ui/src/files/FileTree.tsx, packages/ui/src/files/FileTreePopover.tsx, packages/ui/src/files/file-explorer.css, packages/ui/src/files/file-entry.ts, packages/ui/src/files/WorkspaceShell.tsx, apps/desktop/src/renderer/useDesktopFiles.ts, apps/desktop/src/renderer/pages/DesktopFiles.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/session/connection/index.ts, packages/ui/src/kit/browser/host-connection.ts
import { expect, test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';
import { routeFiles, side, twoWorkspaces, work } from './file-explorer-fixture.ts';
import { signIn } from './page-fixture.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const fileButton = (page: Page) => rail(page).locator('.shell-projects-heading').getByRole('button', { name: '文件', exact: true });
const popover = (page: Page) => page.getByRole('dialog', { name: '文件', exact: true });
const selected = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const row = (page: Page, name: string) => popover(page).locator('.file-explorer-item').filter({ has: page.getByRole('button', { name, exact: true }) });
const menu = (page: Page) => page.getByRole('menu');
const fileTab = (page: Page, name: string) => selected(page).locator('.pane-tab[data-kind="file"]').getByRole('tab', { name, exact: true });

type Change = { method: string; body?: Record<string, unknown>; path?: string | null };

async function fakeTree(page: Page, onChange?: (method: string) => 'fail' | 'abort' | undefined) {
  const entries = new Map<string, 'file' | 'directory'>([['docs', 'directory'], ['docs/guide.md', 'file'], ['README.md', 'file'], ['src', 'directory']]);
  const changes: Change[] = [];
  const parentOf = (path: string) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  const nameOf = (path: string) => path.split('/').at(-1)!;
  await routeFiles(page, async request => {
    if (request.id !== work) return undefined;
    if (request.endpoint === 'file-preview' && entries.get(request.path!) === 'file') {
      return { json: { path: request.path, text: '# 指南\n', truncated: false, size: 9, version: 'a'.repeat(64), writable: true } };
    }
    if (request.endpoint !== 'files') return undefined;
    const children = [...entries].filter(([path]) => parentOf(path) === request.path)
      .map(([path, kind]) => ({ path, name: nameOf(path), kind }))
      .sort((a, b) => a.kind !== b.kind ? (a.kind === 'directory' ? -1 : 1) : a.name.localeCompare(b.name));
    return { json: { path: request.path, entries: children, truncated: false } };
  });
  await page.route(/\/api\/sessions\/(?:seed-pi|workspace-\w+)\/file-entry/, async route => {
    const method = route.request().method();
    const url = new URL(route.request().url());
    const body = method === 'DELETE' ? undefined : route.request().postDataJSON() as Record<string, unknown>;
    changes.push({ method, body, path: url.searchParams.get('path') });
    const mode = onChange?.(method);
    if (mode === 'abort') return route.abort('failed');
    if (mode === 'fail') return route.fulfill({ status: 500, json: { error: '主机暂时出错。' } });
    const taken = (path: string) => route.fulfill({ status: 409, json: { error: `已有同名的文件或文件夹：${nameOf(path)}` } });
    if (method === 'POST') {
      const path = body!.parent ? `${body!.parent}/${body!.name}` : String(body!.name);
      if (entries.has(path)) return taken(path);
      entries.set(path, body!.kind as 'file' | 'directory');
      return route.fulfill({ status: 201, json: { path, kind: body!.kind } });
    }
    if (method === 'PATCH') {
      const from = String(body!.path);
      const to = parentOf(from) ? `${parentOf(from)}/${body!.name}` : String(body!.name);
      if (entries.has(to)) return taken(to);
      const kind = entries.get(from)!;
      for (const [path, entryKind] of [...entries]) {
        if (path === from || path.startsWith(`${from}/`)) {
          entries.delete(path);
          entries.set(to + path.slice(from.length), entryKind);
        }
      }
      return route.fulfill({ json: { path: to, kind } });
    }
    const path = url.searchParams.get('path')!;
    const kind = entries.get(path)!;
    for (const key of [...entries.keys()]) if (key === path || key.startsWith(`${path}/`)) entries.delete(key);
    return route.fulfill({ json: { path, kind } });
  });
  return changes;
}

test.use({ viewport: { width: 1440, height: 900 } });
test.beforeEach(async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: twoWorkspaces })).ok()).toBe(true);
  await signIn(page);
});

async function openTree(page: Page, onChange?: (method: string) => 'fail' | 'abort' | undefined) {
  const changes = await fakeTree(page, onChange);
  await rail(page).getByRole('button', { name: /^Pi 历史/ }).click();
  await fileButton(page).click();
  await expect(row(page, 'README.md')).toBeVisible();
  return changes;
}

test('a right click opens the row menu; 新建文件 and 新建文件夹 type the name in place inside the folder', async ({ page }) => {
  test.setTimeout(60_000);
  const changes = await openTree(page);
  await row(page, 'docs').click({ button: 'right' });
  await expect(menu(page).getByRole('menuitem')).toHaveText(['新建文件', '新建文件夹', '重命名', '删除', '复制路径', '在终端打开']);
  await expect(menu(page).getByRole('menuitem').first()).toBeFocused();
  await menu(page).getByRole('menuitem', { name: '新建文件', exact: true }).click();
  await expect(menu(page)).toHaveCount(0);
  const name = popover(page).getByRole('textbox', { name: '新文件的名称' });
  await expect(name).toBeFocused();
  await expect(row(page, 'guide.md')).toBeVisible();
  await name.fill('notes.md');
  await name.press('Enter');
  await expect(row(page, 'notes.md')).toBeVisible();
  expect(changes.at(-1)).toEqual({ method: 'POST', body: { parent: 'docs', name: 'notes.md', kind: 'file' }, path: null });
  await expect(popover(page).getByRole('button', { name: 'notes.md', exact: true })).toBeFocused();
  await row(page, 'README.md').click({ button: 'right' });
  await menu(page).getByRole('menuitem', { name: '新建文件夹', exact: true }).click();
  await popover(page).getByRole('textbox', { name: '新文件夹的名称' }).fill('assets');
  await popover(page).getByRole('textbox', { name: '新文件夹的名称' }).press('Enter');
  await expect(row(page, 'assets')).toBeVisible();
  expect(changes.at(-1)?.body).toEqual({ parent: '', name: 'assets', kind: 'directory' });
  await popover(page).locator('.file-explorer-tree').click({ button: 'right', position: { x: 60, y: 300 } });
  await expect(menu(page)).toHaveCount(0);
  await row(page, 'work').click({ button: 'right' });
  await expect(menu(page).getByRole('menuitem')).toHaveText(['新建文件', '新建文件夹', '复制路径', '在终端打开']);
  await menu(page).getByRole('menuitem', { name: '新建文件', exact: true }).click();
  const again = popover(page).getByRole('textbox', { name: '新文件的名称' });
  await again.fill('README.md');
  await again.press('Enter');
  await expect(popover(page).getByRole('alert')).toHaveText('已有同名的文件或文件夹：README.md');
  await expect(again).toBeVisible();
  await again.press('Escape');
  await expect(again).toHaveCount(0);
});

test('重命名 edits the name in place: Enter saves, a taken name is refused and kept, Esc cancels', async ({ page }) => {
  test.setTimeout(60_000);
  const changes = await openTree(page);
  await row(page, 'README.md').click({ button: 'right' });
  await menu(page).getByRole('menuitem', { name: '重命名', exact: true }).click();
  const field = popover(page).getByRole('textbox', { name: 'README.md 的新名称' });
  await expect(field).toHaveValue('README.md');
  await field.fill('docs');
  await field.press('Enter');
  await expect(popover(page).getByRole('alert')).toHaveText('已有同名的文件或文件夹：docs');
  await expect(field).toBeVisible();
  await field.press('Escape');
  await expect(field).toHaveCount(0);
  await expect(popover(page).getByRole('button', { name: 'README.md', exact: true })).toBeFocused();
  await row(page, 'README.md').click({ button: 'right' });
  await menu(page).getByRole('menuitem', { name: '重命名', exact: true }).click();
  await field.fill('INTRO.md');
  await field.press('Enter');
  await expect(row(page, 'INTRO.md')).toBeVisible();
  await expect(row(page, 'README.md')).toHaveCount(0);
  expect(changes.filter(change => change.method === 'PATCH').map(change => change.body)).toEqual([
    { path: 'README.md', name: 'docs' }, { path: 'README.md', name: 'INTRO.md' }]);
});

test('重命名 of a folder moves the open file tab below it, and failure or disconnect leaves the tab untouched until a retry succeeds', async ({ page }) => {
  test.setTimeout(60_000);
  let nextMode: 'fail' | 'abort' | undefined;
  await openTree(page, method => method === 'PATCH' ? nextMode : undefined);
  const saved: string[] = [];
  await page.route(/\/api\/sessions\/[^/?]+\/file-text\?/, route => {
    const url = new URL(route.request().url());
    saved.push(`${url.pathname.split('/')[3]} ${url.searchParams.get('path')}`);
    return route.fulfill({ json: { path: url.searchParams.get('path'), version: 'b'.repeat(64) } });
  });
  await popover(page).getByRole('button', { name: 'docs', exact: true }).click();
  await popover(page).getByRole('button', { name: 'guide.md', exact: true }).click();
  await expect(fileTab(page, 'guide.md')).toHaveAttribute('title', '/fixture/work/docs/guide.md');

  nextMode = 'fail';
  await row(page, 'docs').click({ button: 'right' });
  await menu(page).getByRole('menuitem', { name: '重命名', exact: true }).click();
  const field = popover(page).getByRole('textbox', { name: 'docs 的新名称' });
  await field.fill('manual');
  await field.press('Enter');
  await expect(popover(page).getByRole('alert')).toContainText('主机暂时出错');
  await expect(fileTab(page, 'guide.md')).toHaveAttribute('title', '/fixture/work/docs/guide.md');

  nextMode = 'abort';
  await field.press('Enter');
  await expect(popover(page).getByRole('alert')).toContainText('无法连接主机');
  await expect(fileTab(page, 'guide.md')).toHaveAttribute('title', '/fixture/work/docs/guide.md');

  nextMode = undefined;
  await field.press('Enter');
  await expect(popover(page).getByRole('button', { name: 'manual', exact: true })).toHaveAttribute('aria-expanded', 'true');
  await expect(fileTab(page, 'guide.md')).toHaveAttribute('title', '/fixture/work/manual/guide.md');
  await page.keyboard.press('Escape');
  await expect(selected(page).locator('.file-view-path')).toHaveText('work/manual/guide.md');
  await selected(page).getByRole('button', { name: '源码', exact: true }).click();
  await selected(page).getByRole('textbox', { name: '编辑 guide.md', exact: true }).fill('# 手册\n');
  await selected(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => saved).toEqual([`${work} manual/guide.md`]);
});

test('删除 closes open file tabs and clears unsaved edits, while failure or disconnect keeps them until a retry succeeds', async ({ page }) => {
  test.setTimeout(60_000);
  let nextMode: 'fail' | 'abort' | undefined;
  const changes = await openTree(page, method => method === 'DELETE' ? nextMode : undefined);
  await popover(page).getByRole('button', { name: 'docs', exact: true }).click();
  await popover(page).getByRole('button', { name: 'guide.md', exact: true }).click();
  await popover(page).getByRole('button', { name: 'README.md', exact: true }).click();
  await page.keyboard.press('Escape');

  await fileTab(page, 'guide.md').click();
  await selected(page).getByRole('button', { name: '源码', exact: true }).click();
  await selected(page).getByRole('textbox', { name: '编辑 guide.md', exact: true }).fill('# 未保存改动\n');
  await expect(selected(page).locator('.pane-tab[data-kind="file"]').getByRole('img', { name: '未保存' })).toHaveCount(1);

  await fileButton(page).click();
  await row(page, 'docs').click({ button: 'right' });
  await menu(page).getByRole('menuitem', { name: '删除', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '删除 docs？' });
  await expect(dialog).toContainText('将删除 /fixture/work/docs，会删除文件夹里的全部内容。删除后无法恢复，不会放进回收站。');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(changes.filter(change => change.method === 'DELETE')).toEqual([]);

  for (const mode of ['fail', 'abort'] as const) {
    nextMode = mode;
    await row(page, 'docs').click({ button: 'right' });
    await menu(page).getByRole('menuitem', { name: '删除', exact: true }).click();
    await dialog.getByRole('button', { name: '删除', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.desktop-toast[data-tone="error"]')).toContainText('无法删除 /fixture/work/docs');
    await expect(row(page, 'docs')).toBeVisible();
    await expect(selected(page).locator('.pane-tab[data-kind="file"][title], .pane-tab[data-kind="file"] [title="/fixture/work/docs/guide.md"]')).toHaveCount(1);
    await expect(selected(page).locator('.pane-tab[data-kind="file"]').getByRole('img', { name: '未保存' })).toHaveCount(1);
  }

  nextMode = undefined;
  await row(page, 'docs').click({ button: 'right' });
  await menu(page).getByRole('menuitem', { name: '删除', exact: true }).click();
  await dialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(row(page, 'docs')).toHaveCount(0);
  await expect(selected(page).locator('.pane-tab[data-kind="file"] [title="/fixture/work/docs/guide.md"]')).toHaveCount(0);
  await expect(selected(page).locator('.pane-tab[data-kind="file"]').getByRole('img', { name: '未保存' })).toHaveCount(0);
  await expect(fileTab(page, 'README.md')).toBeVisible();

  await row(page, 'README.md').click({ button: 'right' });
  await menu(page).getByRole('menuitem', { name: '删除', exact: true }).click();
  const readmeDialog = page.getByRole('dialog', { name: '删除 README.md？' });
  await expect(readmeDialog).toContainText('将删除 /fixture/work/README.md。删除后无法恢复');
  await readmeDialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(row(page, 'README.md')).toHaveCount(0);
  await expect(fileTab(page, 'README.md')).toHaveCount(0);
});

test('the keyboard opens the same menu from a row\'s 「⋯」: arrows move, Esc closes it back on the 「⋯」', async ({ page }) => {
  test.setTimeout(60_000);
  await openTree(page);
  const folder = popover(page).getByRole('button', { name: 'src', exact: true });
  await folder.focus();
  await page.keyboard.press('Tab');
  const more = popover(page).getByRole('button', { name: 'src 的操作', exact: true });
  await expect(more).toBeFocused();
  await expect(more).toHaveCSS('opacity', '1');
  await page.keyboard.press('Enter');
  const items = menu(page).getByRole('menuitem');
  await expect(items.first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press('End');
  await expect(items.last()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu(page)).toHaveCount(0);
  await expect(more).toBeFocused();
  await page.keyboard.press('Enter');
  await menu(page).getByRole('menuitem', { name: '复制路径', exact: true }).press('Enter');
  await expect(page.getByRole('status').filter({ hasText: '已复制路径 /fixture/work/src' })).toBeVisible();
  await expect(more).toBeFocused();
});

function terminalsOpened(page: Page) {
  const opened: Record<string, unknown>[] = [];
  page.on('request', (request: Request) => {
    if (/\/api\/stream\/[^/]+\/shell$/.test(new URL(request.url()).pathname)) {
      const body = request.postDataJSON() as Record<string, unknown>;
      if (body.type === 'open') opened.push(body);
    }
  });
  return opened;
}

test('在终端打开 opens a terminal in the folder, or a file\'s folder', async ({ page }) => {
  test.setTimeout(60_000);
  await openTree(page);
  const opened = terminalsOpened(page);
  await popover(page).getByRole('button', { name: 'docs', exact: true }).click();
  await row(page, 'guide.md').click({ button: 'right' });
  await menu(page).getByRole('menuitem', { name: '在终端打开', exact: true }).click();
  const terminal = page.getByRole('complementary', { name: '终端', exact: true });
  await expect(terminal).toBeVisible();
  await expect(terminal.getByRole('tab')).toHaveCount(1);
  await expect.poll(() => opened.map(body => body.path)).toEqual(['docs']);
  expect(opened[0].session).toBe(work);
  await expect(terminal.getByRole('tab').first()).toHaveAttribute('title', /\/fixture\/work\/docs/);
});

test('在终端打开 in another workspace sends its place id and the folder below it', async ({ page }) => {
  test.setTimeout(60_000);
  await openTree(page);
  const opened = terminalsOpened(page);
  await popover(page).getByRole('button', { name: 'side', exact: true }).click();
  await popover(page).locator('.file-explorer-row[title="/fixture/side/docs"]').click({ button: 'right' });
  await menu(page).getByRole('menuitem', { name: '在终端打开', exact: true }).click();
  const terminal = page.getByRole('complementary', { name: '终端', exact: true });
  await expect(terminal.getByRole('tab')).toHaveCount(1);
  await expect.poll(() => opened.map(({ session, path }) => ({ session, path }))).toEqual([{ session: side, path: 'docs' }]);
  await expect(terminal.getByRole('tab').first()).toHaveAttribute('title', /\/fixture\/side\/docs/);
  await expect(terminal.getByText('会话不在当前主机的列表中。')).toHaveCount(0);
});

test('a row lights up whole under the pointer and with keyboard focus; its 「⋯」 adds a layer', async ({ page }) => {
  test.setTimeout(60_000);
  await openTree(page);
  const token = (name: string) => page.evaluate(variable => {
    const probe = document.createElement('span');
    probe.style.background = `var(${variable})`;
    document.body.append(probe);
    const value = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return value;
  }, name);
  const bg = (locator: ReturnType<Page['locator']>) => locator.evaluate(element => getComputedStyle(element).backgroundColor);
  const readme = row(page, 'README.md');
  const name = readme.getByRole('button', { name: 'README.md', exact: true });
  const more = readme.getByRole('button', { name: 'README.md 的操作', exact: true });
  await name.hover();
  expect(await bg(readme)).toBe(await token('--nav-hover'));
  expect(await bg(name)).toBe('rgba(0, 0, 0, 0)');
  await expect(more).toHaveCSS('opacity', '1');
  await more.hover();
  expect(await bg(readme)).toBe(await token('--nav-hover'));
  expect(await bg(more)).toBe(await token('--nav-hover-layer'));
  await page.mouse.move(10, 880);
  const src = row(page, 'src');
  await src.getByRole('button', { name: 'src', exact: true }).focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  expect(await bg(src)).toBe(await token('--nav-hover'));
});
