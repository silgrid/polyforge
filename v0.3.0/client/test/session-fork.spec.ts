// carries: v0.3.0/client/src/renderer/**, v0.3.0/client/src/shared/**
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const source = '/api/sessions/seed-pi';
const forkPost = /\/api\/agent\/seed-pi$/;
const anchors = [
  { entryId: 'native-old', text: '分页之外的原生用户消息', imageCount: 0 },
  { entryId: 'native-image', text: '', imageCount: 2 },
  { entryId: 'native-mixed', text: '带图说明', imageCount: 1 },
];
const receipt = { success: true, sessionId: 'forked-pi', harness: 'pi', cwd: '/fixture/fork' };
const entry = (page: Page) => page.getByRole('button', { name: '从消息分支', exact: true });
const dialog = (page: Page) => page.getByRole('dialog', { name: '创建会话分支', exact: true });
const confirm = (page: Page) => dialog(page).getByRole('button', { name: '创建分支', exact: true });
const close = (page: Page) => dialog(page).getByRole('button', { name: '关闭', exact: true }).click();
const sourceRow = (page: Page) => page.getByRole('button', { name: 'Pi 历史 Pi', exact: true });
const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true });

async function connect(page: Page) {
  const settings = page.getByRole('dialog', { name: '工作站设置' });
  await settings.getByLabel('工作站地址').fill(new URL(page.url()).origin);
  await settings.getByLabel('Pi Web 密码').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  await expect(sourceRow(page)).toBeVisible();
}

async function chooseImage(page: Page) {
  await entry(page).click();
  await dialog(page).getByRole('radio', { name: '图片消息（2 张图片）', exact: true }).check();
}

test.beforeEach(async ({ page, request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置工作站', exact: true }).click();
  await connect(page);
});

test('selects native user anchors and opens a new tab while retaining the source draft and history', async ({ page, request }) => {
  const posts: unknown[] = [];
  await page.route(`**${source}/fork-anchors`, route => {
    expect(route.request().method()).toBe('GET');
    return route.fulfill({ json: { anchors } });
  });
  await page.route(forkPost, route => {
    expect(route.request().method()).toBe('POST');
    if (route.request().postDataJSON()?.type !== 'fork') return route.fallback();
    posts.push(route.request().postDataJSON());
    return route.fulfill({ json: receipt });
  });
  await page.route('**/api/sessions/forked-pi?*', route => route.fulfill({ json: {
    sessionId: receipt.sessionId,
    context: { messages: [{ role: 'user', content: [{ type: 'text', text: '前缀用户消息' }] }], entryIds: ['native-old'] },
  } }));
  await page.route('**/api/agent/forked-pi/lease', route => route.fulfill({ json: { success: true, running: false } }));
  await sourceRow(page).click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  await page.getByRole('textbox', { name: '消息' }).fill('源标签的草稿');
  await entry(page).click();
  await expect(dialog(page).getByText('新会话将保留所选消息之前的历史。')).toBeVisible();
  await expect(dialog(page).getByRole('radio')).toHaveCount(3);
  await expect(dialog(page).getByRole('radio', { name: anchors[0].text, exact: true })).toBeVisible();
  await expect(dialog(page).getByRole('radio', { name: anchors[2].text, exact: true })).toHaveAccessibleDescription('1 张图片');
  await expect(confirm(page)).toBeDisabled();
  await dialog(page).getByRole('radio', { name: '图片消息（2 张图片）', exact: true }).check();
  expect(posts).toEqual([]);
  await confirm(page).click();
  await expect(tab(page, '分支会话')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('前缀用户消息')).toBeVisible();
  await expect(page.getByText('Pi 历史回答')).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: '消息' })).toHaveValue('');
  await expect(page.locator('.conversation-pane[data-selected="true"] .session-location').getByTitle(receipt.cwd)).toBeVisible();
  await tab(page, 'Pi 历史').click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  await expect(page.getByRole('textbox', { name: '消息' })).toHaveValue('源标签的草稿');
  expect(posts).toEqual([{ type: 'fork', entryId: 'native-image' }]);
  const trace: { pathname: string }[] = await (await request.get('/__fixture/trace')).json();
  expect(trace.some(row => row.pathname.endsWith('/events'))).toBe(false);
});

test('empty and malformed anchor responses never offer a confirmation', async ({ page }) => {
  let reads = 0;
  await page.route(`**${source}/fork-anchors`, route => route.fulfill({ json: {
    anchors: ++reads === 1 ? [{ entryId: 'bad', text: '', imageCount: -1 }] : [],
  } }));
  await sourceRow(page).click();
  await entry(page).click();
  await expect(dialog(page).getByRole('alert')).toContainText('未返回有效的分支锚点');
  await expect(confirm(page)).toBeDisabled();
  await dialog(page).getByRole('button', { name: '重试读取' }).click();
  await expect(dialog(page).getByRole('status')).toHaveText('没有可用于分支的用户消息。');
  await expect(confirm(page)).toBeDisabled();
});

test('only an open writable idle session can enter a fork and a late busy lease prevents the POST', async ({ page }) => {
  let running = false;
  let awaiting = false;
  let posts = 0;
  await page.route('**/api/sessions?summary=1', async route => {
    const response = await route.fetch();
    const list = await response.json();
    list.sessions.push({ id: 'archived-pi', harness: 'pi', name: '归档会话', cwd: '/fixture/work', archived: true, workspace: '/fixture/work', general: false });
    await route.fulfill({ json: list });
  });
  await page.route('**/api/sessions/archived-pi?*', route => route.fulfill({ json: {
    sessionId: 'archived-pi', context: { messages: [], entryIds: [] },
  } }));
  await page.route('**/api/agent/archived-pi/lease', route => route.fulfill({ json: { success: true, running: false } }));
  await page.route('**/api/agent/seed-pi/lease', route => route.fulfill({ json: { success: true, running, awaitingInput: awaiting } }));
  await page.route(`**${source}/fork-anchors`, route => route.fulfill({ json: { anchors } }));
  await page.route(forkPost, route => {
    if (route.request().postDataJSON()?.type !== 'fork') return route.fallback();
    posts++;
    return route.fulfill({ json: receipt });
  });
  await expect(entry(page)).toHaveCount(0);
  await page.getByRole('button', { name: '未知会话 未知', exact: true }).click();
  await expect(entry(page)).toHaveCount(0);
  await page.locator('.shell-station-menu summary').click();
  await page.getByRole('button', { name: '刷新会话列表', exact: true }).click();
  await page.getByRole('button', { name: /归档会话 Pi/ }).click();
  await expect(entry(page)).toHaveCount(0);
  awaiting = true;
  await sourceRow(page).click();
  await expect(page.getByText('等待权限或输入', { exact: true })).toBeVisible();
  await expect(entry(page)).toBeDisabled();
  awaiting = false;
  await page.getByRole('button', { name: '刷新历史', exact: true }).click();
  await chooseImage(page);
  running = true;
  await confirm(page).click();
  await expect(dialog(page).getByRole('alert')).toContainText('会话当前不空闲');
  await expect(dialog(page).getByRole('radio', { name: '图片消息（2 张图片）', exact: true })).toBeChecked();
  expect(posts).toBe(0);
});

test('a late anchor read cannot populate another tab’s picker', async ({ page }) => {
  const sourceRead = Promise.withResolvers<void>();
  const releaseSource = Promise.withResolvers<void>();
  await page.route(`**${source}/fork-anchors`, async route => {
    sourceRead.resolve();
    await releaseSource.promise;
    await route.fulfill({ json: { anchors } });
  });
  await page.route('**/api/sessions/seed-claude/fork-anchors', route => route.fulfill({ json: {
    anchors: [{ entryId: 'claude-native-user', text: 'Claude 原生用户消息', imageCount: 0 }],
  } }));
  await sourceRow(page).click();
  await entry(page).click();
  await sourceRead.promise;
  await close(page);
  await page.getByRole('button', { name: 'Claude 历史 Claude Code', exact: true }).click();
  await entry(page).click();
  await expect(dialog(page).getByRole('radio', { name: 'Claude 原生用户消息', exact: true })).toBeVisible();
  const lateRead = page.waitForResponse(`**${source}/fork-anchors`);
  releaseSource.resolve();
  await lateRead;
  await expect(dialog(page).getByRole('radio')).toHaveCount(1);
  await expect(confirm(page)).toBeDisabled();
});

test('a successful fork after leaving the dialog is listed without taking over another tab', async ({ page }) => {
  const posted = Promise.withResolvers<void>();
  const releasePost = Promise.withResolvers<void>();
  await page.route(`**${source}/fork-anchors`, route => route.fulfill({ json: { anchors } }));
  await page.route(forkPost, async route => {
    if (route.request().postDataJSON()?.type !== 'fork') return route.fallback();
    posted.resolve();
    await releasePost.promise;
    await route.fulfill({ json: receipt });
  });
  await sourceRow(page).click();
  await chooseImage(page);
  await confirm(page).click();
  await posted.promise;
  await close(page);
  await page.getByRole('button', { name: 'Claude 历史 Claude Code', exact: true }).click();
  releasePost.resolve();
  // The new session lands in its directory's group, which the sidebar may show collapsed.
  const group = page.getByRole('button', { name: /^fork\b/ });
  await expect(group).toBeVisible();
  if (await group.getAttribute('aria-expanded') === 'false') await group.click();
  await expect(page.getByRole('button', { name: '分支会话 Pi', exact: true })).toBeVisible();
  await expect(tab(page, 'Claude 历史')).toHaveAttribute('aria-selected', 'true');
  await expect(tab(page, '分支会话')).toHaveCount(0);
});

for (const failure of ['lost', 'invalid receipt'] as const) {
  test(`keeps the selected anchor after ${failure} and never replays the POST on refresh or tab switches`, async ({ page }) => {
    let posts = 0;
    await page.route(`**${source}/fork-anchors`, route => route.fulfill({ json: { anchors } }));
    await page.route(forkPost, route => {
      if (route.request().postDataJSON()?.type !== 'fork') return route.fallback();
      posts++;
      return failure === 'lost' ? route.abort('failed') : route.fulfill({ json: { success: true, sessionId: 'seed-pi', harness: 'pi' } });
    });
    await sourceRow(page).click();
    await chooseImage(page);
    await confirm(page).click();
    await expect(dialog(page).getByRole('alert')).toContainText('分支提交结果未知');
    await close(page);
    await page.getByRole('button', { name: 'Claude 历史 Claude Code', exact: true }).click();
    await expect(page.getByText(/分支提交结果未知/)).toHaveCount(0);
    await tab(page, 'Pi 历史').click();
    await expect(page.getByRole('alert')).toContainText('分支提交结果未知');
    await page.locator('.shell-station-menu summary').click();
    await page.getByRole('button', { name: '刷新会话列表' }).click();
    await entry(page).click();
    await expect(dialog(page).getByText('图片消息（2 张图片）', { exact: true })).toBeVisible();
    await expect(confirm(page)).toHaveCount(0);
    await dialog(page).getByRole('button', { name: '已核对，清除提示' }).click();
    await expect(dialog(page).getByRole('radio')).toHaveCount(3);
    await expect(confirm(page)).toBeDisabled();
    expect(posts).toBe(1);
  });
}

test('an in-flight fork cannot add a tab or a directory row to a replacement connection', async ({ page }) => {
  const posted = Promise.withResolvers<void>();
  const releasePost = Promise.withResolvers<void>();
  await page.route(`**${source}/fork-anchors`, route => route.fulfill({ json: { anchors } }));
  await page.route(forkPost, async route => {
    if (route.request().postDataJSON()?.type !== 'fork') return route.fallback();
    posted.resolve();
    await releasePost.promise;
    await route.fulfill({ json: receipt });
  });
  await sourceRow(page).click();
  await chooseImage(page);
  await confirm(page).click();
  await posted.promise;
  await close(page);
  await page.locator('.shell-station-menu summary').click();
  await page.getByRole('button', { name: '编辑当前连接', exact: true }).click();
  await connect(page);
  releasePost.resolve();
  await page.getByRole('button', { name: 'Claude 历史 Claude Code', exact: true }).click();
  await expect(page.getByText('Claude 历史回答')).toBeVisible();
  await expect(tab(page, 'Claude 历史')).toHaveAttribute('aria-selected', 'true');
  await expect(tab(page, '分支会话')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '分支会话 Pi', exact: true })).toHaveCount(0);
  await sourceRow(page).click();
  await expect(page.getByRole('alert')).toContainText('分支提交结果未知');
});
