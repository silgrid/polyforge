// carries: packages/ui/src/files/FileExplorer.tsx, packages/ui/src/files/file-explorer.css, packages/ui/src/kit/SidePanelTabs.tsx, packages/ui/src/kit/side-panel-tabs.css, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/kit/client-state.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { directory, file, listing, preview, routeFiles, side, twoWorkspaces, work } from './file-explorer-fixture.ts';
import { signIn } from './page-fixture.ts';

const selected = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const pane = (page: Page, id: string) => page.locator(`.conversation-pane[data-session="${id}"]`);
const composer = (page: Page, id: string) => pane(page, id).getByRole('textbox', { name: '消息', exact: true });
const explorer = (page: Page) => page.getByRole('complementary', { name: '文件', exact: true });
const tabs = (page: Page) => explorer(page).getByRole('tablist', { name: '文件标签', exact: true });
const tab = (page: Page, name: string) => tabs(page).getByRole('tab', { name, exact: true });
const rows = (page: Page) => explorer(page).locator('.file-explorer-row');
const fileView = (page: Page) => explorer(page).locator('.file-view');
const entry = (page: Page, name: string) => explorer(page).getByRole('button', { name, exact: true });
const filesTool = (page: Page) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true });

async function openSession(page: Page, title: 'Pi 历史' | 'Claude 历史') {
  const rail = page.getByRole('complementary', { name: '会话导航' });
  const group = rail.getByRole('button', { name: title === 'Pi 历史' ? /^work 未配置项目/ : /^side 未配置项目/ });
  if (await group.getAttribute('aria-expanded') !== 'true') await group.click();
  await rail.getByRole('button', { name: title }).click();
}

async function split(page: Page) {
  await selected(page).locator('summary[aria-label="窗格布局"]').click();
  await selected(page).getByRole('button', { name: '左右分屏', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', '');
}

async function openFile(page: Page, name: string) {
  await tab(page, '文件').click();
  if (await entry(page, 'docs').getAttribute('aria-expanded') !== 'true') await entry(page, 'docs').click();
  await entry(page, name).click();
}

test.use({ viewport: { width: 1440, height: 980 } });
test.beforeEach(async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { ...twoWorkspaces, clientState: { rightSidebarWidth: 389 } } })).ok()).toBe(true);
  await signIn(page);
});

test('the selected split says whose workspace comes first and gets the draft insertion; the file tabs are one set', async ({ page, request }, testInfo) => {
  const requests = await routeFiles(page);
  await filesTool(page).click();
  await expect(rows(page)).toHaveText(['work', 'side']);
  await expect(tab(page, '文件')).toHaveAttribute('aria-selected', 'true');
  expect(requests).toEqual([]);

  await openSession(page, 'Pi 历史');
  await composer(page, 'seed-pi').fill('左侧草稿');
  await split(page);
  await expect(rows(page)).toHaveText(['work', 'side']);
  await openSession(page, 'Claude 历史');
  await composer(page, 'seed-claude').fill('右侧草稿');
  await expect(tab(page, '文件')).toHaveAttribute('title', '所有工作空间的文件');
  await expect(rows(page)).toHaveText(['side', 'docs', 'work']);
  await openFile(page, 'design brief #1.md');
  await expect(tab(page, 'design brief #1.md')).toHaveAttribute('aria-selected', 'true');
  await expect(tab(page, 'design brief #1.md')).toBeFocused();
  await expect(tab(page, 'design brief #1.md')).toHaveAttribute('title', '/fixture/side/docs/design brief #1.md');
  await expect(entry(page, 'docs')).toBeHidden();
  await expect(fileView(page).locator('.session-markdown')).toHaveText('文件名包含空格和井号。');
  await fileView(page).getByRole('button', { name: '插入草稿', exact: true }).click();
  await expect(composer(page, 'seed-claude')).toHaveValue('右侧草稿 @"docs/design brief #1.md" ');
  await expect(composer(page, 'seed-pi')).toHaveValue('左侧草稿');

  await openSession(page, 'Pi 历史');
  await expect(tabs(page).getByRole('tab')).toHaveCount(2);
  await expect(fileView(page)).toContainText('文件名包含空格和井号。');
  await openFile(page, 'upgrade.md');
  await expect(fileView(page).getByRole('heading', { name: '升级说明' })).toBeVisible();
  await expect(fileView(page)).toContainText('首启记录、工作机命令及模型设置的修改见本次更新。');
  await page.screenshot({ path: testInfo.outputPath('client-file-explorer-1440x980.png') });
  await fileView(page).getByRole('button', { name: '插入草稿', exact: true }).click();
  await expect(composer(page, 'seed-pi')).toHaveValue('左侧草稿 @docs/upgrade.md ');
  await expect(composer(page, 'seed-claude')).toHaveValue('右侧草稿 @"docs/design brief #1.md" ');
  await tab(page, '文件').click();
  await expect(entry(page, 'upgrade.md')).toHaveAttribute('aria-current', 'true');
  await entry(page, 'upgrade.md').click();
  await expect(tabs(page).getByRole('tab')).toHaveCount(3);
  await explorer(page).getByRole('button', { name: '关闭 upgrade.md', exact: true }).click();
  await expect(tab(page, 'design brief #1.md')).toBeFocused();
  await explorer(page).getByRole('button', { name: '关闭 design brief #1.md', exact: true }).click();
  await expect(tab(page, '文件')).toBeFocused();
  await expect(tab(page, '文件')).toHaveAttribute('aria-selected', 'true');
  await expect(fileView(page)).toHaveCount(0);

  expect(requests).toContainEqual({ id: work, endpoint: 'files', path: '', method: 'GET' });
  expect(requests).toContainEqual({ id: work, endpoint: 'files', path: 'docs', method: 'GET' });
  expect(requests).toContainEqual({ id: side, endpoint: 'file-preview', path: 'docs/design brief #1.md', method: 'GET' });
  const trace: { type?: string }[] = await (await request.get('/__fixture/trace')).json();
  expect(trace.filter(call => call.type === 'prompt')).toEqual([]);
});

test('a 260px tree reads file names whole, and shows 「下载」 and ⋯ on the row under the pointer', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { clientState: { rightSidebarWidth: 900, fileTreeWidth: 260 } } })).ok()).toBe(true);
  const code = 'const one = 1;\nconst two = 2;\n';
  await routeFiles(page, async ({ endpoint, path }) => endpoint === 'files' && path === '' ? listing('', ['README.md', 'package.json', 'release-checklist-for-hosts.md', 'app.ts'].map(file))
    : endpoint === 'file-preview' && path === 'app.ts' ? preview(path, code) : undefined);
  await page.reload();
  await openSession(page, 'Pi 历史');
  await filesTool(page).click();
  await expect(explorer(page).locator('.file-ide-tree')).toHaveCSS('width', '260px');
  const item = (name: string) => explorer(page).locator('.file-explorer-item').filter({ has: page.getByRole('button', { name, exact: true }) });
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
  await expect(fileView(page).locator('.file-code-gutter')).toBeVisible();
  const ground = await fileView(page).evaluate(node => {
    const gutter = getComputedStyle(node.querySelector('.file-code-gutter')!);
    let behind = node.querySelector('.file-code-body')!;
    while (getComputedStyle(behind).backgroundColor === 'rgba(0, 0, 0, 0)') behind = behind.parentElement!;
    return { gutter: gutter.backgroundColor, code: getComputedStyle(behind).backgroundColor, line: gutter.borderInlineEndWidth };
  });
  expect(ground).toEqual({ gutter: ground.code, code: ground.code, line: '0px' });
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
    await filesTool(page).click();
    await expect.poll(() => roots).toBe(1);
    const cancelledRoot = page.waitForEvent('requestfailed', request => request.url().endsWith(`/${work}/files?path=`));
    await split(page);
    await cancelledRoot;
    await openSession(page, 'Claude 历史');
    await expect(entry(page, 'docs')).toBeVisible();
    root.resolve();
    await expect(entry(page, 'docs')).toBeVisible();
    await expect(entry(page, '旧目录')).toHaveCount(0);

    await openSession(page, 'Pi 历史');
    await openFile(page, 'upgrade.md');
    await expect.poll(() => requests.some(request => request.id === work && request.endpoint === 'file-preview')).toBe(true);
    await expect(fileView(page).getByText('正在读取文件…', { exact: true })).toBeVisible();
    const cancelledPreview = page.waitForEvent('requestfailed', request => request.url().includes(`/${work}/file-preview?`));
    await openSession(page, 'Claude 历史');
    await cancelledPreview;
    await openFile(page, 'upgrade.md');
    await expect(fileView(page).locator('.session-markdown')).toHaveText('右侧窗格中的独立文件。');
    oldPreview.resolve();
    await fileView(page).getByRole('button', { name: '插入草稿', exact: true }).click();
    await expect(fileView(page).locator('.session-markdown')).toHaveText('右侧窗格中的独立文件。');
    await expect(composer(page, 'seed-pi')).toHaveValue('');
    await expect(composer(page, 'seed-claude')).toHaveValue('@docs/upgrade.md ');
  } finally {
    root.resolve();
    oldPreview.resolve();
  }
});

test('renders endpoint errors, a binary file, literal source and truncation', async ({ page }) => {
  await routeFiles(page);
  await openSession(page, 'Pi 历史');
  await filesTool(page).click();
  await entry(page, 'pi-web').click();
  await expect(explorer(page).getByRole('alert')).toHaveText('无权读取此目录。');
  await entry(page, 'pi-web').click();
  await openFile(page, 'workstation.md');
  await expect(fileView(page).getByRole('status').first()).toHaveText('二进制文件（3.4 KB），不预览。');
  await fileView(page).getByRole('button', { name: '插入草稿', exact: true }).click();
  await expect(composer(page, 'seed-pi')).toHaveValue('@docs/workstation.md ');
  await tab(page, '文件').click();
  await entry(page, 'README.md').click();
  await expect(fileView(page).getByText('已显示前 256 KB，共 391 KB。')).toBeVisible();
  await expect(fileView(page).locator('.file-code-body')).toHaveText('<img src="/unexpected">\n真实预览内容');
  await expect(fileView(page).locator('img')).toHaveCount(0);
  await expect(fileView(page).getByRole('group', { name: '显示方式' })).toHaveCount(0);
  await openSession(page, 'Claude 历史');
  await expect(fileView(page).getByText('已显示前 256 KB，共 391 KB。')).toBeVisible();
  await tab(page, '文件').click();
  await expect(explorer(page).getByText('目录列表已截断。')).toBeVisible();
});

test('collapsing and reopening the panel keeps the expanded folders and the open tab', async ({ page }) => {
  const requests = await routeFiles(page);
  const tools = page.getByRole('group', { name: '工作区工具' });
  await openSession(page, 'Pi 历史');
  await filesTool(page).click();
  await openFile(page, 'upgrade.md');
  await expect(fileView(page)).toContainText('首启记录');
  const read = requests.length;

  await filesTool(page).click();
  await expect(explorer(page)).toBeHidden();
  await filesTool(page).click();
  await expect(explorer(page).getByRole('button', { name: '关闭文件栏', exact: true })).toBeFocused();
  await expect(tab(page, 'upgrade.md')).toHaveAttribute('aria-selected', 'true');
  await expect(fileView(page)).toContainText('首启记录');

  await tools.getByRole('button', { name: '运行中的工作流', exact: true }).click();
  await expect(explorer(page)).toBeHidden();
  await filesTool(page).click();
  await expect(fileView(page)).toContainText('首启记录');
  await tab(page, '文件').click();
  await expect(entry(page, 'docs')).toHaveAttribute('aria-expanded', 'true');
  await expect(entry(page, 'upgrade.md')).toHaveAttribute('aria-current', 'true');
  expect(requests).toHaveLength(read);

  await tab(page, 'upgrade.md').click();
  await openSession(page, 'Claude 历史');
  await expect(tab(page, 'upgrade.md')).toHaveAttribute('aria-selected', 'true');
  await expect(fileView(page)).toContainText('首启记录');
});

test('expanded folders and open file tabs come back from the host after a reload', async ({ page }) => {
  await routeFiles(page);
  await openSession(page, 'Pi 历史');
  await filesTool(page).click();
  await openFile(page, 'upgrade.md');
  await expect(fileView(page)).toContainText('首启记录');
  await expect.poll(async () => {
    const { state } = await (await page.request.get('/api/client-state')).json();
    return [state.fileTrees, state.fileTabs];
  }).toEqual([['/fixture/work/docs'], { paths: ['/fixture/work/docs/upgrade.md'], active: '/fixture/work/docs/upgrade.md' }]);

  await page.reload();
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-pi');
  await expect(tab(page, 'upgrade.md')).toHaveAttribute('aria-selected', 'true');
  await expect(fileView(page)).toContainText('首启记录');
  await tab(page, '文件').click();
  await expect(entry(page, 'docs')).toHaveAttribute('aria-expanded', 'true');
  await expect(entry(page, 'pi-web')).toHaveAttribute('aria-expanded', 'false');
  await explorer(page).getByRole('button', { name: '关闭 upgrade.md', exact: true }).click();
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.fileTabs).toEqual({ paths: [], active: '' });
});

test('tree rows are 24px without gaps; at most ten file tabs, the least recently viewed closing first', async ({ page }) => {
  const names = Array.from({ length: 12 }, (_, index) => `note-${String(index + 1).padStart(2, '0')}.txt`);
  await routeFiles(page, async request => {
    if (request.id !== work) return;
    if (request.endpoint === 'files' && request.path === 'many') {
      return listing('many', [...names, 'upgrade.md'].map(name => file(`many/${name}`)));
    }
    if (request.endpoint === 'files' && request.path === '') {
      return listing('', [{ path: 'docs', name: 'docs', kind: 'directory' }, { path: 'many', name: 'many', kind: 'directory' }, file('README.md')]);
    }
    if (request.endpoint === 'file-preview' && request.path?.startsWith('many/')) return preview(request.path, `内容 ${request.path}`);
    if (request.endpoint === 'file-preview' && request.path === 'docs/upgrade.md') return preview(request.path, '另一个 upgrade');
  });
  await openSession(page, 'Pi 历史');
  await filesTool(page).click();
  await entry(page, 'many').click();
  await expect(rows(page)).toHaveCount(2 + 3 + names.length + 1);
  const boxes = await rows(page).evaluateAll(elements => elements.slice(1, 5).map(element => element.getBoundingClientRect()));
  expect(boxes.map(box => box.height)).toEqual([24, 24, 24, 24]);
  expect(boxes[2].top - boxes[1].top).toBe(24);
  expect(boxes[2].left - boxes[1].left).toBe(14);
  await expect(entry(page, 'docs').locator('.file-type-icon')).toHaveAttribute('data-icon', 'folder');
  await expect(entry(page, 'README.md').locator('.file-type-icon')).toHaveAttribute('data-icon', 'markdown');

  for (const name of names.slice(0, 10)) {
    await tab(page, '文件').click();
    await entry(page, name).click();
    await expect(fileView(page).locator('.file-view-text')).toHaveText(`内容 many/${name}`);
  }
  await expect(tabs(page).getByRole('tab')).toHaveCount(11);
  await tab(page, 'note-01.txt').click();
  await tab(page, '文件').click();
  await entry(page, 'note-11.txt').click();
  await expect(tabs(page).getByRole('tab')).toHaveCount(11);
  await expect(tab(page, 'note-02.txt')).toHaveCount(0);
  await expect(tab(page, 'note-01.txt')).toBeVisible();
  await expect(explorer(page).getByRole('status').filter({ hasText: '已关闭最久未看的 note-02.txt' })).toHaveCount(1);
  await expect(tab(page, 'note-11.txt')).toHaveAttribute('aria-selected', 'true');

  await tab(page, 'note-11.txt').focus();
  await page.keyboard.press('ArrowLeft');
  await expect(tab(page, 'note-10.txt')).toBeFocused();
  await expect(tab(page, 'note-10.txt')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Delete');
  await expect(tab(page, 'note-10.txt')).toHaveCount(0);
  await expect(tab(page, 'note-11.txt')).toBeFocused();
  await page.keyboard.press('Home');
  await expect(tab(page, '文件')).toBeFocused();
  await page.keyboard.press('Delete');
  await expect(tab(page, '文件')).toBeVisible();
  await tab(page, 'note-03.txt').click({ button: 'middle' });
  await expect(tab(page, 'note-03.txt')).toHaveCount(0);
  await expect(tabs(page).getByRole('tab')).toHaveCount(9);

  await tab(page, '文件').click();
  await entry(page, 'docs').click();
  await explorer(page).locator('.file-explorer-row[title="/fixture/work/docs/upgrade.md"]').click();
  await expect(tab(page, 'upgrade.md')).toHaveAttribute('title', '/fixture/work/docs/upgrade.md');
  await tab(page, '文件').click();
  await explorer(page).locator('.file-explorer-row[title="/fixture/work/many/upgrade.md"]').click();
  await expect(tab(page, 'upgrade.md · docs')).toHaveAttribute('title', '/fixture/work/docs/upgrade.md');
  await expect(tab(page, 'upgrade.md · many')).toHaveAttribute('aria-selected', 'true');
});

test('a folder the host cannot read says why in the page\'s language: missing, refused or a host failure', async ({ page }) => {
  await routeFiles(page, async ({ endpoint, path }) => endpoint !== 'files' ? undefined
    : path === 'docs' ? { status: 404, json: { error: 'Session file or directory not found.' } }
      : path === 'pi-web' ? { status: 500, json: { error: 'Could not read session files.' } } : undefined);
  await openSession(page, 'Pi 历史');
  await filesTool(page).click();
  await entry(page, 'docs').click();
  await expect(explorer(page).getByRole('alert')).toHaveText('目录不存在。');
  await entry(page, 'docs').click();
  await entry(page, 'pi-web').click();
  await expect(explorer(page).getByRole('alert')).toHaveText('主机暂时无法读取目录（HTTP 500），请稍后重试。');
});

test('「刷新文件」 reads the tree and the open file again, so a file the agent wrote shows without another session', async ({ page }) => {
  let written = false;
  const requests = await routeFiles(page, async ({ id, endpoint, path }) => {
    if (!written || id !== work) return;
    if (endpoint === 'files' && path === '') return listing('', [directory('docs'), directory('pi-web'), file('README.md'), file('NOTES.md')]);
    if (endpoint === 'file-preview' && path === 'docs/upgrade.md') return preview(path, '# 升级说明\n\n已补充回退步骤。');
  });
  await openSession(page, 'Pi 历史');
  await filesTool(page).click();
  await openFile(page, 'upgrade.md');
  await expect(fileView(page)).toContainText('首启记录');
  const refresh = explorer(page).getByRole('button', { name: '刷新文件', exact: true });
  written = true;
  await refresh.click();
  await expect(fileView(page)).toContainText('已补充回退步骤。');
  await expect(refresh).toBeFocused();
  await tab(page, '文件').click();
  await expect(entry(page, 'NOTES.md')).toBeVisible();
  await expect(entry(page, 'docs')).toHaveAttribute('aria-expanded', 'true');
  expect(requests.filter(request => request.endpoint === 'files' && request.path === '')).toHaveLength(2);
});
