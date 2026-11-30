// carries: v0.3.0/client/src/renderer/FileExplorer.tsx, v0.3.0/client/src/renderer/file-explorer.css, v0.3.0/client/src/renderer/App.tsx, v0.3.0/client/src/renderer/client-state.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { preview, routeFiles } from './file-explorer-fixture.ts';

const selected = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const pane = (page: Page, id: string) => page.locator(`.conversation-pane[data-session="${id}"]`);
const composer = (page: Page, id: string) => pane(page, id).getByRole('textbox', { name: '消息', exact: true });
const explorer = (page: Page) => page.getByRole('complementary', { name: '文件', exact: true });
const filePreview = (page: Page) => explorer(page).getByRole('region', { name: '文件预览', exact: true });
const entry = (page: Page, name: string) => explorer(page).getByRole('button', { name, exact: true });
const jump = (page: Page, label: string) => page.getByRole('combobox', { name: '跳到会话窗格' }).selectOption({ label });
const openSession = (page: Page, title: string) => page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: title }).click();

async function split(page: Page) {
  await selected(page).locator('summary[aria-label="窗格布局"]').click();
  await selected(page).getByRole('button', { name: '左右分屏', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', '');
}

async function openFile(page: Page, name: string) {
  await entry(page, 'docs').click();
  await entry(page, name).click();
}

test.use({ viewport: { width: 1440, height: 980 } });
test.beforeEach(async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await page.goto('/');
  const login = page.getByRole('button', { name: '设置工作站', exact: true });
  await login.click();
  await page.getByLabel('工作站地址').fill(new URL(page.url()).origin);
  await page.getByLabel('Pi Web 密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
});

test('the selected split owns the tree, inline preview and draft insertion', async ({ page, request }, testInfo) => {
  const requests = await routeFiles(page);
  await page.getByRole('button', { name: '文件', exact: true }).click();
  await expect(explorer(page).getByText('当前窗格没有打开会话。', { exact: true })).toBeVisible();
  expect(requests).toEqual([]);

  await openSession(page, 'Pi 历史');
  await composer(page, 'seed-pi').fill('左侧草稿');
  await split(page);
  await expect(explorer(page).getByText('当前窗格没有打开会话。', { exact: true })).toBeVisible();
  await openSession(page, 'Claude 历史');
  await composer(page, 'seed-claude').fill('右侧草稿');
  await expect(explorer(page).getByLabel('当前目录')).toHaveText('/fixture/work');
  await openFile(page, 'design brief #1.md');
  await expect(filePreview(page).locator('pre')).toHaveText('文件名包含空格和井号。');
  await filePreview(page).getByRole('button', { name: '插入草稿', exact: true }).click();
  await expect(composer(page, 'seed-claude')).toHaveValue('右侧草稿 @"docs/design brief #1.md" ');
  await expect(composer(page, 'seed-pi')).toHaveValue('左侧草稿');

  await jump(page, 'Pi 历史');
  await expect(filePreview(page)).toHaveCount(0);
  await openFile(page, 'upgrade.md');
  await expect(filePreview(page).locator('pre')).toContainText('首启记录、工作机命令及模型设置的修改见本次更新。');
  await expect(entry(page, 'upgrade.md')).toHaveAttribute('aria-current', 'true');
  await page.screenshot({ path: testInfo.outputPath('client-file-explorer-1440x980.png') });
  await filePreview(page).getByRole('button', { name: '插入草稿', exact: true }).click();
  await expect(composer(page, 'seed-pi')).toHaveValue('左侧草稿 @docs/upgrade.md ');
  await expect(composer(page, 'seed-claude')).toHaveValue('右侧草稿 @"docs/design brief #1.md" ');
  await filePreview(page).getByRole('button', { name: '关闭文件预览', exact: true }).click();
  await expect(entry(page, 'upgrade.md')).toBeFocused();
  await expect(filePreview(page)).toHaveCount(0);

  expect(requests).toContainEqual({ id: 'seed-pi', endpoint: 'files', path: '', method: 'GET' });
  expect(requests).toContainEqual({ id: 'seed-pi', endpoint: 'files', path: 'docs', method: 'GET' });
  expect(requests).toContainEqual({ id: 'seed-claude', endpoint: 'file-preview', path: 'docs/design brief #1.md', method: 'GET' });
  const trace: { type?: string }[] = await (await request.get('/__fixture/trace')).json();
  expect(trace.filter(call => call.type === 'prompt')).toEqual([]);
});

test('late directory and preview responses stay in their original pane scope', async ({ page }) => {
  const root = Promise.withResolvers<void>();
  const oldPreview = Promise.withResolvers<void>();
  let roots = 0;
  const requests = await routeFiles(page, async request => {
    if (request.id !== 'seed-pi') return;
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
    await page.getByRole('button', { name: '文件', exact: true }).click();
    await expect.poll(() => roots).toBe(1);
    const cancelledRoot = page.waitForEvent('requestfailed', request => request.url().endsWith('/seed-pi/files?path='));
    await split(page);
    await cancelledRoot;
    await openSession(page, 'Claude 历史');
    await expect(entry(page, 'docs')).toBeVisible();
    root.resolve();
    await expect(entry(page, 'docs')).toBeVisible();
    await expect(entry(page, '旧目录')).toHaveCount(0);

    await jump(page, 'Pi 历史');
    await openFile(page, 'upgrade.md');
    await expect.poll(() => requests.some(request => request.id === 'seed-pi' && request.endpoint === 'file-preview')).toBe(true);
    await expect(filePreview(page).getByText('正在读取文件…', { exact: true })).toBeVisible();
    const cancelledPreview = page.waitForEvent('requestfailed', request => request.url().includes('/seed-pi/file-preview?'));
    await jump(page, 'Claude 历史');
    await cancelledPreview;
    await openFile(page, 'upgrade.md');
    await expect(filePreview(page).locator('pre')).toHaveText('右侧窗格中的独立文件。');
    oldPreview.resolve();
    await filePreview(page).getByRole('button', { name: '插入草稿', exact: true }).click();
    await expect(filePreview(page).locator('pre')).toHaveText('右侧窗格中的独立文件。');
    await expect(composer(page, 'seed-pi')).toHaveValue('');
    await expect(composer(page, 'seed-claude')).toHaveValue('@docs/upgrade.md ');
  } finally {
    root.resolve();
    oldPreview.resolve();
  }
});

test('renders endpoint errors, literal preview text, and truncation', async ({ page }) => {
  await routeFiles(page);
  await openSession(page, 'Pi 历史');
  await page.getByRole('button', { name: '文件', exact: true }).click();
  await entry(page, 'pi-web').click();
  await expect(explorer(page).getByRole('alert')).toHaveText('工作站拒绝读取 pi-web。');
  await entry(page, 'pi-web').click();
  await openFile(page, 'workstation.md');
  await expect(filePreview(page).getByRole('alert')).toHaveText('此文件无法预览为文本。');
  await filePreview(page).getByRole('button', { name: '插入草稿', exact: true }).click();
  await expect(composer(page, 'seed-pi')).toHaveValue('@docs/workstation.md ');
  await entry(page, 'README.md').click();
  await expect(filePreview(page).locator('pre')).toHaveText('<img src="/unexpected">\n真实预览内容');
  await expect(filePreview(page).locator('img')).toHaveCount(0);
  await expect(filePreview(page).getByText('文件预览已截断。')).toBeVisible();
  await openSession(page, 'Claude 历史');
  await expect(explorer(page).getByText('目录列表已截断。')).toBeVisible();
  await expect(filePreview(page)).toHaveCount(0);
});

test('collapsing and reopening the panel keeps the expanded folders and the preview', async ({ page }) => {
  const requests = await routeFiles(page);
  const tools = page.getByRole('group', { name: '工作区工具' });
  const files = tools.getByRole('button', { name: '文件', exact: true });
  await openSession(page, 'Pi 历史');
  await files.click();
  await openFile(page, 'upgrade.md');
  await expect(filePreview(page).locator('pre')).toContainText('首启记录');
  const read = requests.length;

  await files.click();
  await expect(explorer(page)).toBeHidden();
  await files.click();
  await expect(explorer(page).getByRole('button', { name: '关闭文件栏', exact: true })).toBeFocused();
  await expect(entry(page, 'docs')).toHaveAttribute('aria-expanded', 'true');
  await expect(entry(page, 'upgrade.md')).toHaveAttribute('aria-current', 'true');
  await expect(filePreview(page).locator('pre')).toContainText('首启记录');

  await tools.getByRole('button', { name: '工单', exact: true }).click();
  await expect(explorer(page)).toBeHidden();
  await files.click();
  await expect(filePreview(page).locator('pre')).toContainText('首启记录');
  expect(requests).toHaveLength(read);

  await openSession(page, 'Claude 历史');
  await expect(filePreview(page)).toHaveCount(0);
});

test('expanded folders come back from the workstation after a reload', async ({ page }) => {
  await routeFiles(page);
  await openSession(page, 'Pi 历史');
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true }).click();
  await entry(page, 'docs').click();
  await expect(entry(page, 'upgrade.md')).toBeVisible();
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.fileTrees)
    .toEqual({ 'seed-pi': ['', 'docs'] });

  await page.reload();
  await page.getByRole('button', { name: '设置工作站', exact: true }).click();
  await page.getByLabel('工作站地址').fill(new URL(page.url()).origin);
  await page.getByLabel('Pi Web 密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-pi');
  await expect(entry(page, 'docs')).toHaveAttribute('aria-expanded', 'true');
  await expect(entry(page, 'upgrade.md')).toBeVisible();
  await expect(entry(page, 'pi-web')).toHaveAttribute('aria-expanded', 'false');
});
