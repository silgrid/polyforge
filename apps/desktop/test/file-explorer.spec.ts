// carries: packages/ui/src/files/FileTree.tsx, packages/ui/src/files/FileTreePopover.tsx, packages/ui/src/files/FileView.tsx, packages/ui/src/files/file-explorer.css, apps/desktop/src/renderer/useDesktopFiles.ts, apps/desktop/src/renderer/pages/DesktopFiles.tsx, apps/desktop/src/renderer/pages/SessionNavigation.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, packages/ui/src/session/SessionPanes.tsx, packages/ui/src/session/pane-layout.ts, packages/ui/src/kit/client-state.ts
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { directory, file, listing, preview, routeFiles, side, twoWorkspaces, work } from './file-explorer-fixture.ts';
import { signIn } from './page-fixture.ts';
import { dragTab } from './session-tabs.ts';
import { chooseTheme } from './theme-mist-fixture.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const selected = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const pane = (page: Page, id: string) => page.locator(`.conversation-pane[data-session="${id}"]`);
const composer = (page: Page, id: string) => pane(page, id).getByRole('textbox', { name: '消息', exact: true });
const fileButton = (page: Page) => rail(page).locator('.shell-projects-heading').getByRole('button', { name: '文件', exact: true });
const foldFileButton = (page: Page) => rail(page).locator('.shell-fold-strip').getByRole('button', { name: '文件', exact: true });
const popover = (page: Page) => page.getByRole('dialog', { name: '文件', exact: true });
const rows = (page: Page) => popover(page).locator('.file-explorer-row');
const entry = (page: Page, name: string) => popover(page).getByRole('button', { name, exact: true });
const fileView = (page: Page, inPane: Locator = selected(page)) => inPane.locator('.file-view');
const fileTabs = (page: Page, inPane: Locator = selected(page)) => inPane.locator('.pane-tab[data-kind="file"]').getByRole('tab');
const fileTab = (page: Page, name: string, inPane: Locator = selected(page)) =>
  inPane.locator('.pane-tab[data-kind="file"]').getByRole('tab', { name, exact: true });

async function openSession(page: Page, title: 'Pi 历史' | 'Claude 历史') {
  const group = rail(page).getByRole('button', { name: title === 'Pi 历史' ? /^work 未配置项目/ : /^side 未配置项目/ });
  if (await group.getAttribute('aria-expanded') !== 'true') await group.click();
  await rail(page).getByRole('button', { name: title }).click();
}

async function split(page: Page) {
  await selected(page).locator('summary[aria-label="窗格布局"]').click();
  await selected(page).getByRole('button', { name: '左右分屏', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', '');
}

async function openTree(page: Page) {
  if (!(await popover(page).isVisible())) await fileButton(page).click();
  await expect(popover(page)).toBeVisible();
}

async function openFile(page: Page, name: string) {
  await openTree(page);
  if (await entry(page, 'docs').getAttribute('aria-expanded') !== 'true') await entry(page, 'docs').click();
  await entry(page, name).click();
}

test.use({ viewport: { width: 1440, height: 980 } });
test.beforeEach(async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { ...twoWorkspaces, clientState: { conversationPanel: 'closed' } } })).ok()).toBe(true);
  await signIn(page);
});

test('the rail folder button sits left of +, pops the tree right, keeps it open on file click, and closes on outside click or Esc', async ({ page }) => {
  await routeFiles(page);
  await expect(page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true })).toHaveCount(0);
  const folderBtn = fileButton(page);
  const addBtn = rail(page).locator('.shell-projects-heading').getByRole('button', { name: '添加工作空间', exact: true });
  const [folderBox, addBox] = [await folderBtn.boundingBox(), await addBtn.boundingBox()];
  expect(folderBox!.x + folderBox!.width).toBeLessThanOrEqual(addBox!.x + 1);

  await openSession(page, 'Pi 历史');
  await folderBtn.click();
  await expect(popover(page)).toBeVisible();
  await expect(folderBtn).toHaveAttribute('aria-expanded', 'true');
  const popBox = (await popover(page).boundingBox())!;
  expect(popBox.x).toBeGreaterThanOrEqual(folderBox!.x + folderBox!.width);

  await entry(page, 'docs').click();
  await entry(page, 'upgrade.md').click();
  await expect(fileTab(page, 'upgrade.md')).toHaveAttribute('aria-selected', 'true');
  await expect(fileTab(page, 'upgrade.md')).toHaveAttribute('title', '/fixture/work/docs/upgrade.md');
  await expect(fileView(page).getByRole('heading', { name: '升级说明' })).toBeVisible();
  await expect(popover(page)).toBeVisible();
  await expect(entry(page, 'upgrade.md')).toHaveAttribute('aria-current', 'true');

  await entry(page, 'upgrade.md').click();
  await expect(fileTabs(page)).toHaveCount(1);

  await entry(page, 'upgrade.md').click({ button: 'right' });
  const menu = page.getByRole('menu', { name: 'upgrade.md 的操作' });
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(popover(page)).toBeVisible();

  await entry(page, 'upgrade.md').click({ button: 'right' });
  await menu.getByRole('menuitem', { name: '重命名', exact: true }).click();
  const rename = popover(page).getByRole('textbox', { name: 'upgrade.md 的新名称' });
  await expect(rename).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(rename).toHaveCount(0);
  await expect(popover(page)).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(popover(page)).toHaveCount(0);
  await expect(folderBtn).toBeFocused();

  await folderBtn.click();
  await expect(popover(page)).toBeVisible();
  await fileView(page).click({ position: { x: 40, y: 40 } });
  await expect(popover(page)).toHaveCount(0);
});

test('opening a file from a non-session page, folded rail strip, or narrow non-phone window shows the interactive file tab without closing the tree', async ({ page, request }) => {
  await routeFiles(page);
  await openSession(page, 'Pi 历史');
  await rail(page).getByRole('button', { name: '工单入口', exact: true }).click();
  await expect(page.locator('.shell-conversations')).toHaveAttribute('inert', '');
  await openFile(page, 'upgrade.md');
  await expect(page.locator('.shell-conversations')).not.toHaveAttribute('inert');
  await expect(fileTab(page, 'upgrade.md')).toHaveAttribute('aria-selected', 'true');
  await expect(fileView(page)).toContainText('首启记录');
  await expect(popover(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(popover(page)).toHaveCount(0);

  await rail(page).getByRole('button', { name: '记忆', exact: true }).click();
  await expect(page.locator('.shell-conversations')).toHaveAttribute('inert', '');
  await openTree(page);
  await entry(page, 'README.md').click();
  await expect(page.locator('.shell-conversations')).not.toHaveAttribute('inert');
  await expect(fileTab(page, 'README.md')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Escape');

  await rail(page).getByRole('button', { name: '收起侧栏', exact: true }).click();
  await expect(foldFileButton(page)).toBeVisible();
  await foldFileButton(page).click();
  await expect(popover(page)).toBeVisible();
  await entry(page, 'upgrade.md').click();
  await expect(fileTab(page, 'upgrade.md')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Escape');
  await expect(popover(page)).toHaveCount(0);
  await expect(foldFileButton(page)).toBeFocused();
  await rail(page).getByRole('button', { name: '展开侧栏', exact: true }).click();

  for (const width of [740, 700]) {
    await page.setViewportSize({ width, height: 800 });
    await page.getByRole('button', { name: '会话导航', exact: true }).click();
    await expect(page.locator('.shell-center')).toHaveAttribute('inert', '');
    await fileButton(page).click();
    await expect(popover(page)).toBeVisible();
    expect(await popover(page).evaluate(node => Boolean(node.closest('[inert]')))).toBe(false);
    await entry(page, 'README.md').click();
    await expect(page.locator('.shell-rail.is-open')).toHaveCount(0);
    await expect(page.locator('.shell-center')).not.toHaveAttribute('inert');
    await expect(fileTab(page, 'README.md')).toHaveAttribute('aria-selected', 'true');
    await expect(popover(page)).toBeVisible();
    const clickPoint = await fileView(page).evaluate(node => {
      const box = node.getBoundingClientRect();
      return { x: box.right - 20, y: box.bottom - 20 };
    });
    await page.mouse.click(clickPoint.x, clickPoint.y);
    await expect(popover(page)).toHaveCount(0);
    await expect(fileView(page).locator('.file-code-body')).toBeVisible();
  }
});

test('at 700px with conversation right panel saved open, opening a file from a non-session page closes it and clears inert', async ({ page, request }) => {
  await page.goto('about:blank');
  expect((await request.post('/__fixture/reset', { data: { ...twoWorkspaces, clientState: { conversationPanel: 'jobs', workItemsPanel: 'closed' } } })).ok()).toBe(true);
  await routeFiles(page);
  await page.setViewportSize({ width: 700, height: 800 });
  await signIn(page, { ready: false });
  await expect(page.locator('#workstation-panels')).toBeVisible();
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await rail(page).getByRole('button', { name: '工单入口', exact: true }).click();
  await expect(page.locator('#workstation-panels')).toBeHidden();
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await fileButton(page).click();
  await entry(page, 'work').click();
  await entry(page, 'README.md').click();
  await expect(page.locator('#workstation-panels')).toBeHidden();
  await expect(page.locator('.shell-center')).not.toHaveAttribute('inert');
  await expect(fileTab(page, 'README.md')).toHaveAttribute('aria-selected', 'true');
  await expect(popover(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(popover(page)).toHaveCount(0);
  await expect(fileView(page).locator('.file-code-body')).toBeVisible();
});

test('split panes open files in the selected pane, insert drafts to the recent session, drag across panes, collapse and survive reload', async ({ page, request }) => {
  const requests = await routeFiles(page);
  await openTree(page);
  await expect(rows(page)).toHaveText(['work', 'side']);
  expect(requests).toEqual([]);
  await page.keyboard.press('Escape');

  await openSession(page, 'Pi 历史');
  await composer(page, 'seed-pi').fill('左侧草稿');
  await split(page);
  await openSession(page, 'Claude 历史');
  await composer(page, 'seed-claude').fill('右侧草稿');
  await openTree(page);
  await expect(rows(page)).toHaveText(['side', 'docs', 'work']);

  await openFile(page, 'design brief #1.md');
  await page.keyboard.press('Escape');
  const leftPane = page.locator('.conversation-pane').nth(0);
  const rightPane = page.locator('.conversation-pane').nth(1);
  await expect(fileTab(page, 'design brief #1.md', rightPane)).toHaveAttribute('aria-selected', 'true');
  await expect(fileView(page, rightPane).locator('.session-markdown')).toHaveText('文件名包含空格和井号。');
  await fileView(page, rightPane).getByRole('button', { name: '插入草稿', exact: true }).click();
  await rightPane.getByRole('tab', { name: 'Claude 历史', exact: true }).click();
  await expect(composer(page, 'seed-claude')).toHaveValue('右侧草稿 @"docs/design brief #1.md" ');
  await expect(composer(page, 'seed-pi')).toHaveValue('左侧草稿');

  await rightPane.getByRole('tab', { name: 'design brief #1.md', exact: true }).click();
  await leftPane.getByRole('tab', { name: 'Pi 历史', exact: true }).click();
  await fileView(page, rightPane).getByRole('button', { name: '插入草稿', exact: true }).click();
  await expect(composer(page, 'seed-pi')).toHaveValue('左侧草稿 @"/fixture/side/docs/design brief #1.md" ');

  const leftStrip = (await leftPane.locator('.pane-tabs').boundingBox())!;
  const release = await dragTab(page, fileTab(page, 'design brief #1.md', rightPane), { x: leftStrip.x + leftStrip.width - 10, y: leftStrip.y + leftStrip.height / 2 });
  await release();
  await expect(fileTab(page, 'design brief #1.md', leftPane)).toHaveAttribute('aria-selected', 'true');
  await expect(fileTab(page, 'design brief #1.md', rightPane)).toHaveCount(0);

  await leftPane.getByRole('button', { name: '收起窗格', exact: true }).click();
  await expect(page.locator('.pane-collapsed-trigger')).toBeVisible();
  await page.locator('.pane-collapsed-trigger').click();
  await expect(fileTab(page, 'design brief #1.md', leftPane)).toHaveAttribute('aria-selected', 'true');

  await expect.poll(async () => {
    const { state } = await (await page.request.get('/api/client-state')).json();
    return JSON.stringify(state.paneLayout);
  }).toContain('file:/fixture/side/docs/design brief #1.md');

  await page.reload();
  const reloadedLeft = page.locator('.conversation-pane').nth(0);
  await expect(fileTab(page, 'design brief #1.md', reloadedLeft)).toHaveAttribute('aria-selected', 'true');
  await expect(fileView(page, reloadedLeft).locator('.session-markdown')).toHaveText('文件名包含空格和井号。');

  const trace: { type?: string }[] = await (await request.get('/__fixture/trace')).json();
  expect(trace.filter(call => call.type === 'prompt')).toEqual([]);
});

test('closing the most recently active session inserts drafts into the previously active open session', async ({ page, request }) => {
  await page.goto('about:blank');
  expect((await request.post('/__fixture/reset', { data: {
    workspaces: twoWorkspaces.workspaces,
    sessions: [
      { id: 'seed-claude', harness: 'claude', name: 'Claude 历史', cwd: '/fixture/side' },
      { id: 'seed-third', harness: 'pi', name: '第三会话', cwd: '/fixture/work' },
    ],
    clientState: { conversationPanel: 'closed' },
  } })).ok()).toBe(true);
  await routeFiles(page);
  await signIn(page);

  await openSession(page, 'Pi 历史');
  await openSession(page, 'Claude 历史');
  await rail(page).getByRole('button', { name: /^work 未配置项目/ }).click();
  await rail(page).getByRole('button', { name: '第三会话' }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-third');

  await openFile(page, 'upgrade.md');
  await page.keyboard.press('Escape');
  await expect(fileTab(page, 'upgrade.md')).toHaveAttribute('aria-selected', 'true');

  await selected(page).getByRole('tab', { name: '第三会话', exact: true }).hover();
  await selected(page).getByRole('button', { name: '关闭 第三会话', exact: true }).click();
  await expect(selected(page).getByRole('tab', { name: '第三会话', exact: true })).toHaveCount(0);
  await expect(fileTab(page, 'upgrade.md')).toHaveAttribute('aria-selected', 'true');

  await fileView(page).getByRole('button', { name: '插入草稿', exact: true }).click();
  await selected(page).getByRole('tab', { name: 'Claude 历史', exact: true }).click();
  await expect(composer(page, 'seed-claude')).toHaveValue('@/fixture/work/docs/upgrade.md ');
  await selected(page).getByRole('tab', { name: 'Pi 历史', exact: true }).click();
  await expect(composer(page, 'seed-pi')).toHaveValue('');
});

test('late directory and file responses stay in their own workspace', async ({ page }) => {
  const root = Promise.withResolvers<void>();
  const oldPreview = Promise.withResolvers<void>();
  let roots = 0;
  const requests = await routeFiles(page, async request => {
    if (request.id !== work) return;
    if (request.endpoint === 'files' && request.path === '' && roots++ === 0) {
      await root.promise;
      return { json: { path: '', entries: [{ name: '旧目录', path: '旧目录', kind: 'directory' }], truncated: false } };
    }
    if (request.endpoint === 'file-preview') {
      await oldPreview.promise;
      return preview('docs/upgrade.md', '旧窗格的迟到预览。');
    }
  });

  try {
    await openSession(page, 'Pi 历史');
    await openTree(page);
    await expect.poll(() => roots).toBe(1);
    const cancelledRoot = page.waitForEvent('requestfailed', request => request.url().endsWith(`/${work}/files?path=`));
    await split(page);
    await cancelledRoot;
    await openSession(page, 'Claude 历史');
    await openTree(page);
    await expect(entry(page, 'docs')).toBeVisible();
    root.resolve();
    await expect(entry(page, 'docs')).toBeVisible();
    await expect(entry(page, '旧目录')).toHaveCount(0);
    await page.keyboard.press('Escape');

    const leftPane = page.locator('.conversation-pane').nth(0);
    const rightPane = page.locator('.conversation-pane').nth(1);
    await leftPane.getByRole('tab', { name: 'Pi 历史', exact: true }).click();
    await openFile(page, 'upgrade.md');
    await expect.poll(() => requests.some(request => request.id === work && request.endpoint === 'file-preview')).toBe(true);
    await expect(fileView(page, leftPane).getByText('正在读取文件…', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');

    const cancelledPreview = page.waitForEvent('requestfailed', request => request.url().includes(`/${work}/file-preview?`));
    await rightPane.getByRole('tab', { name: 'Claude 历史', exact: true }).click();
    await cancelledPreview;
    await openTree(page);
    await popover(page).locator('.file-explorer-row[title="/fixture/side/docs"]').click();
    await popover(page).locator('.file-explorer-row[title="/fixture/side/docs/upgrade.md"]').click();
    await page.keyboard.press('Escape');
    await expect(fileView(page, rightPane).locator('.session-markdown')).toHaveText('右侧窗格中的独立文件。');

    oldPreview.resolve();
    await fileView(page, rightPane).getByRole('button', { name: '插入草稿', exact: true }).click();
    await expect(fileView(page, rightPane).locator('.session-markdown')).toHaveText('右侧窗格中的独立文件。');
    await leftPane.getByRole('tab', { name: 'Pi 历史', exact: true }).click();
    await expect(composer(page, 'seed-pi')).toHaveValue('');
    await rightPane.getByRole('tab', { name: 'Claude 历史', exact: true }).click();
    await expect(composer(page, 'seed-claude')).toHaveValue('@docs/upgrade.md ');
  } finally {
    root.resolve();
    oldPreview.resolve();
  }
});

test('a collapsed session folder stays collapsed on reopen, and resets when switching sessions while the popover is closed', async ({ page }) => {
  await routeFiles(page);
  await openSession(page, 'Pi 历史');
  await openTree(page);
  await expect(entry(page, 'work')).toHaveAttribute('aria-expanded', 'true');
  await entry(page, 'work').click();
  await expect(entry(page, 'work')).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Escape');
  await expect(popover(page)).toHaveCount(0);

  await openTree(page);
  await expect(entry(page, 'work')).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Escape');
  await expect(popover(page)).toHaveCount(0);

  await openSession(page, 'Claude 历史');
  await openSession(page, 'Pi 历史');
  await openTree(page);
  await expect(entry(page, 'work')).toHaveAttribute('aria-expanded', 'true');
});

test('the tree reads file names whole, shows 「下载」 and ⋯ on hover, and opens code tabs with gutter styling', async ({ page }) => {
  const code = 'const one = 1;\nconst two = 2;\n';
  await routeFiles(page, async ({ endpoint, path }) => endpoint === 'files' && path === ''
    ? listing('', ['README.md', 'package.json', 'release-checklist-for-hosts.md', 'app.ts'].map(file))
    : endpoint === 'file-preview' && path === 'app.ts' ? preview(path, code) : undefined);
  await openSession(page, 'Pi 历史');
  await openTree(page);
  const item = (name: string) => popover(page).locator('.file-explorer-item').filter({ has: page.getByRole('button', { name, exact: true }) });
  for (const name of ['README.md', 'package.json', 'release-checklist-for-hosts.md']) {
    expect(await item(name).locator('.file-explorer-row > span:last-child').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    for (const kind of ['.file-explorer-download', '.file-explorer-more']) await expect(item(name).locator(kind)).toHaveCSS('opacity', '0');
  }
  await item('package.json').hover();
  for (const kind of ['.file-explorer-download', '.file-explorer-more']) await expect(item('package.json').locator(kind)).toHaveCSS('opacity', '1');
  const download = page.waitForRequest(sent => sent.url().includes('package.json') && !sent.url().includes('/file-preview?'));
  await item('package.json').locator('.file-explorer-download').click();
  await download;
  await item('package.json').locator('.file-explorer-more').click();
  await expect(page.getByRole('menu')).toBeVisible();
  await page.keyboard.press('Escape');

  await entry(page, 'app.ts').click();
  await page.keyboard.press('Escape');
  await expect(fileView(page).locator('.file-code-gutter')).toBeVisible();
  const ground = await fileView(page).evaluate(node => {
    const gutter = getComputedStyle(node.querySelector('.file-code-gutter')!);
    let behind = node.querySelector('.file-code-body')!;
    while (getComputedStyle(behind).backgroundColor === 'rgba(0, 0, 0, 0)') behind = behind.parentElement!;
    return { gutter: gutter.backgroundColor, code: getComputedStyle(behind).backgroundColor, line: gutter.borderInlineEndWidth };
  });
  expect(ground).toEqual({ gutter: ground.code, code: ground.code, line: '0px' });
});

test('renders endpoint errors, a binary file, literal source, truncation, disambiguated twins, and refreshes tree and open file together', async ({ page }) => {
  let written = false;
  const requests = await routeFiles(page, async ({ id, endpoint, path }) => {
    if (!written || id !== work) return;
    if (endpoint === 'files' && path === '') return listing('', [directory('docs'), directory('pi-web'), file('README.md'), file('NOTES.md')]);
    if (endpoint === 'file-preview' && path === 'docs/upgrade.md') return preview(path, '# 升级说明\n\n已补充回退步骤。');
  });
  await openSession(page, 'Pi 历史');
  await openTree(page);
  await entry(page, 'pi-web').click();
  await expect(popover(page).getByRole('alert')).toHaveText('无权读取此目录。');
  await entry(page, 'pi-web').click();

  await entry(page, 'docs').click();
  await entry(page, 'workstation.md').click();
  await expect(fileView(page).getByRole('status').first()).toHaveText('二进制文件（3.4 KB），不预览。');
  await entry(page, 'README.md').click();
  await expect(fileView(page).getByText('已显示前 256 KB，共 391 KB。')).toBeVisible();
  await expect(fileView(page).locator('.file-code-body')).toHaveText('<img src="/unexpected">\n真实预览内容');
  await expect(fileView(page).locator('img')).toHaveCount(0);

  await entry(page, 'side').click();
  await expect(popover(page).getByText('目录列表已截断。')).toBeVisible();
  await popover(page).locator('.file-explorer-row[title="/fixture/side/docs"]').click();
  await popover(page).locator('.file-explorer-row[title="/fixture/work/docs/upgrade.md"]').click();
  await popover(page).locator('.file-explorer-row[title="/fixture/side/docs/upgrade.md"]').click();
  await expect(fileTab(page, 'upgrade.md · work/docs')).toHaveAttribute('title', '/fixture/work/docs/upgrade.md');
  await expect(fileTab(page, 'upgrade.md · side/docs')).toHaveAttribute('aria-selected', 'true');
  await fileTab(page, 'upgrade.md · work/docs').click();
  await expect(fileView(page)).toContainText('首启记录');

  await openTree(page);
  const refresh = popover(page).getByRole('button', { name: '刷新文件', exact: true });
  const beforeRefresh = requests.filter(request => request.id === work && request.endpoint === 'files' && request.path === '').length;
  written = true;
  await refresh.click();
  await expect(fileView(page)).toContainText('已补充回退步骤。');
  await expect(entry(page, 'NOTES.md')).toBeVisible();
  await expect(popover(page).locator('.file-explorer-row[title="/fixture/work/docs"]')).toHaveAttribute('aria-expanded', 'true');
  expect(requests.filter(request => request.id === work && request.endpoint === 'files' && request.path === '')).toHaveLength(beforeRefresh + 1);
});

test('a folder the host cannot read says why in the page\'s language: missing or host failure', async ({ page }) => {
  await routeFiles(page, async ({ endpoint, path }) => endpoint !== 'files' ? undefined
    : path === 'docs' ? { status: 404, json: { error: 'Session file or directory not found.' } }
      : path === 'pi-web' ? { status: 500, json: { error: 'Could not read session files.' } } : undefined);
  await openSession(page, 'Pi 历史');
  await openTree(page);
  await entry(page, 'docs').click();
  await expect(popover(page).getByRole('alert')).toHaveText('目录不存在。');
  await entry(page, 'docs').click();
  await entry(page, 'pi-web').click();
  await expect(popover(page).getByRole('alert')).toHaveText('主机暂时无法读取目录（HTTP 500），请稍后重试。');
});

test('tree rows are 24px without gaps and pane file tabs support middle-click and Delete close', async ({ page }) => {
  await routeFiles(page);
  await openSession(page, 'Pi 历史');
  await openTree(page);
  await entry(page, 'docs').click();
  const boxes = await rows(page).evaluateAll(elements => elements.slice(1, 5).map(element => element.getBoundingClientRect()));
  expect(boxes.map(box => box.height)).toEqual([24, 24, 24, 24]);
  expect(boxes[1].top - boxes[0].top).toBe(24);
  expect(boxes[1].left - boxes[0].left).toBe(14);
  await expect(entry(page, 'docs').locator('.file-type-icon')).toHaveAttribute('data-icon', 'folder');
  await expect(entry(page, 'README.md').locator('.file-type-icon')).toHaveAttribute('data-icon', 'markdown');

  await entry(page, 'upgrade.md').click();
  await entry(page, 'README.md').click();
  await page.keyboard.press('Escape');
  await fileTab(page, 'README.md').click({ button: 'middle' });
  await expect(fileTab(page, 'README.md')).toHaveCount(0);
  await fileTab(page, 'upgrade.md').focus();
  await page.keyboard.press('Delete');
  await expect(fileTab(page, 'upgrade.md')).toHaveCount(0);
});

test('expanded rail folder button, floating tree and pane file tab fit cleanly across themes and 1280/2560 widths', async ({ page }, testInfo) => {
  await routeFiles(page);
  await openSession(page, 'Pi 历史');
  await openFile(page, 'upgrade.md');
  await expect(fileView(page).getByRole('heading', { name: '升级说明' })).toBeVisible();

  for (const width of [1280, 2560] as const) {
    await page.setViewportSize({ width, height: width === 1280 ? 860 : 1200 });
    await openTree(page);
    for (const [label, slug, attr] of [['浅色', 'light', 'light'], ['深色', 'dark', 'dark'], ['雾青', 'mist', 'mist']] as const) {
      await chooseTheme(page, label);
      await expect(page.locator('html')).toHaveAttribute('data-theme', attr);
      await openTree(page);
      const popBox = (await popover(page).boundingBox())!;
      const btnBox = (await fileButton(page).boundingBox())!;
      const tabBox = (await fileTab(page, 'upgrade.md').boundingBox())!;
      expect(popBox.x).toBeGreaterThanOrEqual(btnBox.x + btnBox.width - 1);
      expect(popBox.x + popBox.width).toBeLessThanOrEqual(width);
      expect(popBox.y).toBeGreaterThanOrEqual(0);
      expect(tabBox.width).toBeGreaterThan(40);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.screenshot({ path: testInfo.outputPath(`files-${width}-${slug}.png`), animations: 'disabled' });
    }
  }
});
