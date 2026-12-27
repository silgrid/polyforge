// carries: packages/ui/src/session/PanePicker.tsx, packages/ui/src/session/pane-picker.ts, packages/ui/src/session/session-panes.css
// 「在当前窗格打开会话」 (a split pane's 「选择会话」): with real long titles — an owner's long name and unnamed sessions
// listed by their first message, Markdown and paths included — every row is a title of at most two lines over one line of
// workspace · Harness · status, and no row covers another, in a wide window and a narrow one. A search box filters the
// rows; the latest used come first, a deleted workspace's history after the rest.
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

const longName = '把 rc.2 的窗格选择弹框改成每行固定结构，标题最多两行，下面一行小字写工作空间、Harness 和状态，桌面与手机都要能看清，弹框加宽以后，一行能放下四十来个字，这个名字还要再长一些，两行才放不下，末尾用省略号收住';
const firstMessage = '请帮我把 /home/me/project/apps/desktop/src/renderer/App.tsx 里的'
  + '**窗格空状态**改一下。悬停时列出工作空间，点击后在当前窗格新建会话并打开，同时修好长标题重叠的问题，桌面和手机都要';
const hour = 3_600_000;

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function openPicker(page: Page) {
  const left = page.locator('.conversation-pane').first();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'Pi 历史' }).click();
  await left.locator('summary[aria-label="窗格布局"]').click();
  await left.getByRole('button', { name: '左右分屏', exact: true }).click();
  await page.locator('.conversation-pane[data-selected="true"]').getByRole('button', { name: '选择会话', exact: true }).click();
  return page.getByRole('dialog', { name: '在当前窗格打开会话' });
}

/** Each row's box and its parts: no row overlaps the next, the title takes at most two lines, the line under it one. */
async function checkRows(dialog: Locator, step: string) {
  const rows = await dialog.locator('.pane-session-rows .shell-button').evaluateAll(buttons => buttons.map(button => {
    const box = button.getBoundingClientRect();
    const title = button.querySelector('strong')!;
    const note = button.querySelector('small')!;
    const lines = (node: Element) => Math.round(node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight));
    return { text: title.textContent, top: box.top, bottom: box.bottom, inner: button.querySelector('span')!.getBoundingClientRect().bottom,
      titleLines: lines(title), noteLines: lines(note), cut: title.scrollHeight > title.clientHeight + 1 };
  }));
  expect(rows.length, step).toBeGreaterThan(3);
  for (const [index, row] of rows.entries()) {
    const name = `${step}: ${row.text}`;
    expect(row.titleLines, name).toBeLessThanOrEqual(2);
    expect(row.noteLines, name).toBe(1);
    expect(row.inner, name).toBeLessThanOrEqual(row.bottom);
    if (index) expect(row.top, name).toBeGreaterThanOrEqual(rows[index - 1].bottom);
  }
  return rows;
}

test.beforeEach(async ({ request }) => {
  const now = Date.now();
  expect((await request.post('/__fixture/reset', { data: {
    sessions: [
      { id: 'long-name', name: longName, cwd: '/fixture/work' },
      { id: 'first-message', message: firstMessage, cwd: '/fixture/work', harness: 'claude' },
      { id: 'weather', message: '你好，帮我查下天气', cwd: '/fixture/work' },
      { id: 'gone', message: '已删除工作空间里的旧会话', cwd: '/fixture/old' },
    ],
    lastMessageAt: { 'seed-pi': now - 5 * hour, 'seed-claude': now - 4 * hour, 'seed-unknown': now - 6 * hour, 'long-name': now - 3 * hour,
      'first-message': now - hour, weather: now - 2 * hour, gone: now - 10 },
    workspaces: { deleted: [{ path: '/fixture/old', name: 'old' }] },
  } })).ok()).toBe(true);
});

test('long titles: two lines at most, no row over another, wide and narrow; search; latest first, deleted last', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 980 });
  await signIn(page);
  const dialog = await openPicker(page);
  const search = dialog.getByRole('searchbox', { name: '搜索会话' });
  await expect(search).toBeFocused();
  expect((await dialog.boundingBox())!.width).toBeCloseTo(640, 0);
  const rows = await checkRows(dialog, '1440×980');
  // The first message reads as its first sentence, without Markdown or the path's directories; the tooltip keeps it all.
  const unnamed = dialog.getByRole('button', { name: /请帮我把 App\.tsx 里的窗格空状态改一下。/ });
  await expect(unnamed).toHaveAttribute('title', firstMessage);
  await expect(unnamed.locator('small')).toHaveText('work · Claude Code');
  await expect(dialog.getByRole('button', { name: /Pi 历史/ }).locator('small')).toHaveText('work · Pi · 已在窗格 1 打开');
  const long = rows.find(row => row.text === longName)!;
  expect(long.titleLines).toBe(2);
  expect(long.cut).toBe(true);
  // The latest used first; a deleted workspace's session after the rest, under a heading of its own.
  expect(rows.map(row => row.text)).toEqual(['请帮我把 App.tsx 里的窗格空状态改一下。', '你好，帮我查下天气', longName, 'Claude 历史',
    'Pi 历史', '未知会话', '已删除工作空间里的旧会话']);
  const deleted = dialog.getByRole('region', { name: '已注销的工作空间' });
  await expect(deleted.getByRole('button')).toHaveText([/已删除工作空间里的旧会话old（已注销） · Pi/]);
  await page.screenshot({ path: testInfo.outputPath('pane-picker-1440.png') });

  await search.fill('天气');
  await expect(dialog.locator('.pane-session-rows .shell-button')).toHaveCount(1);
  await search.fill('claude 窗格');
  await expect(dialog.locator('.pane-session-rows .shell-button strong')).toHaveText(['请帮我把 App.tsx 里的窗格空状态改一下。']);
  await search.fill('没有这样的会话');
  await expect(dialog.getByText('没有匹配的会话')).toBeVisible();
  await search.fill('');
  await dialog.getByRole('button', { name: /你好，帮我查下天气/ }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.conversation-pane[data-selected="true"]')).toHaveAttribute('data-session', 'weather');
});

test('a narrow window keeps the rows readable', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 980 });
  await signIn(page);
  const dialog = await openPicker(page);
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 420, height: 760 });
  await page.locator('.conversation-pane[data-selected="true"]').getByRole('button', { name: '选择会话', exact: true }).click();
  await expect(dialog).toBeVisible();
  const box = (await dialog.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(420);
  await checkRows(dialog, '420×760');
  await page.screenshot({ path: testInfo.outputPath('pane-picker-420.png') });
});
