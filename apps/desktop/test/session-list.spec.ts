// carries: apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/session/SessionRows.tsx, packages/ui/src/session/session-reload.ts, packages/ui/src/session/live/link.ts, packages/ui/src/kit/session-time.ts, apps/desktop/src/renderer/app-shell.css, packages/ui/src/kit/settings/inline.tsx, packages/ui/src/kit/requests/page-transport.ts, packages/ui/src/kit/requests/page-client.ts, packages/ui/src/session/connection/index.ts, packages/ui/src/kit/browser/host-connection.ts, packages/ui/src/session/list/index.ts, packages/ui/src/workspace/workspace-read.ts, packages/ui/src/session/model/session-groups.ts, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/TicketInput.tsx, packages/ui/src/session/quoted-message.ts
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page, Request } from '@playwright/test';
import { letterText } from '@polyforge/contract';
import { plainSession } from './new-session.ts';
import { signIn } from './page-fixture.ts';
import { advanceClock, flushPage, installFakeClock, sendHeartbeat } from './page-requests.ts';
import { factProblems } from './row-facts.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const selected = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const row = (page: Page, name: string) => rail(page).getByRole('button', { name, exact: true });
const item = (page: Page, name: string) => rail(page).locator('.shell-session-item')
  .filter({ has: page.getByRole('button', { name, exact: true }) });
const renameField = (page: Page) => rail(page).getByRole('textbox', { name: '会话名称' });
const minute = 60_000;
const sessionPatches = (page: Page) => {
  const seen: { path: string; body: unknown }[] = [];
  page.on('request', (request: Request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'PATCH' && path.startsWith('/api/sessions/')) seen.push({ path, body: request.postDataJSON() });
  });
  return seen;
};

async function start(page: Page, request: APIRequestContext, options: Record<string, unknown> = {}) {
  expect((await request.post('/__fixture/reset', { data: { backgrounds: [], ...options } })).ok()).toBe(true);
  const told = page.waitForResponse(response => new URL(response.url()).pathname === '/api/stream');
  await signIn(page);
  await told;
}

async function menu(page: Page, title: string, choice?: string) {
  const summary = page.locator(`summary[aria-label="${title} 会话菜单"]`);
  await rail(page).locator('.shell-session-item').filter({ has: summary }).hover();
  await rail(page).locator(`summary[aria-label="${title} 会话菜单"]`).click();
  const list = rail(page).getByRole('menu', { name: `${title} 会话菜单` });
  if (choice) await list.getByRole('menuitem', { name: choice, exact: true }).click();
  return list;
}

test.use({ viewport: { width: 1280, height: 860 } });

test('a row shows under its title the time of its latest message and its message count, and keeps its Harness in the tooltip and description', async ({ page, request }) => {
  const now = Date.now();
  await start(page, request, { lastMessageAt: { 'seed-pi': now - 5 * minute, 'seed-claude': now - 3 * 24 * 60 * minute },
    messageCounts: { 'seed-pi': 128, 'seed-claude': 12_345, 'seed-unknown': null } });
  const time = item(page, 'Pi 历史 Pi').locator('time');
  await expect(time).toHaveText('5分钟前');
  await expect(time).toHaveAttribute('title', /^最新消息：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  await expect(item(page, 'Pi 历史 Pi').locator('.shell-session-meta')).toHaveText('5分钟前 · 128 条');
  await expect(item(page, 'Pi 历史 Pi').locator('.shell-session-meta')).toHaveAttribute('title', '5分钟前 · 128 条消息 · pi');
  await expect(row(page, 'Pi 历史 Pi')).toHaveAccessibleDescription('5分钟前 · 128 条消息 · pi');
  await expect(item(page, 'Claude 历史 Claude Code').locator('.shell-session-meta')).toHaveText('3天前 · 12345 条');
  await expect(item(page, '未知会话 未知').locator('.shell-session-meta')).toHaveText('2小时前');
  for (const meta of await rail(page).locator('.shell-session-meta').all()) {
    const [height, right, end] = await meta.evaluate(element => [element.getClientRects().length && element.scrollHeight / parseFloat(getComputedStyle(element).fontSize),
      element.getBoundingClientRect().right, element.closest('.shell-session-item')!.getBoundingClientRect().right]);
    expect(height).toBeLessThan(1.6);
    expect(right).toBeLessThanOrEqual(end);
  }
  expect(await page.evaluate(() => [Object.keys(localStorage), Object.keys(sessionStorage)])).toEqual([[], []]);
});

test('the time and count stay inside the row, clear of the pin and menu', async ({ page, request }) => {
  test.setTimeout(60_000);
  const now = Date.now(), rows = rail(page).locator('.shell-session-item');
  for (const font of ['13', '18']) for (const width of [176, 224, 340]) {
    if (font === '18' && width === 176) continue;
    await start(page, request, { lastMessageAt: { 'seed-pi': now - 12 * minute, 'seed-claude': now - 58 * minute }, messageCounts: { 'seed-pi': 128, 'seed-claude': 12_345 },
      clientState: { leftSidebarWidth: width, uiFontSizeStandard: font } });
    if (await item(page, 'Pi 历史 Pi').locator('.shell-session-pin').count() === 0) await menu(page, 'Pi 历史', '固定');
    await page.mouse.move(700, 400);
    const at = `${width} wide, font ${font}`, line = (name: string) => item(page, name).locator('.shell-session-meta');
    await expect(line('Pi 历史 Pi')).toHaveText('12分钟前 · 128 条');
    expect(await factProblems(rows, /条$/), at).toEqual([]);
    for (const name of ['Pi 历史 Pi', 'Claude 历史 Claude Code']) {
      const { height } = (await item(page, name).boundingBox())!, lines = await line(name).evaluate(element => element.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight));
      expect(lines, `${at}: one line`).toBeLessThan(1.5);
      await item(page, name).hover();
      expect(await factProblems(rows, /条$/), `${at}, pointed at ${name}`).toEqual([]);
      expect((await item(page, name).boundingBox())!.height, `${at}, pointed at ${name}`).toBe(height);
    }
  }
});

test('rename happens in place: Enter saves, Esc and focus leaving cancel, and an empty name goes back to the first message', async ({ page, request }) => {
  await start(page, request);
  const patches = sessionPatches(page);
  await row(page, 'Pi 历史 Pi').click();

  await menu(page, 'Pi 历史', '重命名');
  await expect(renameField(page)).toBeFocused();
  await expect(renameField(page)).toHaveValue('Pi 历史');
  expect(await renameField(page).evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd])).toEqual([0, 5]);
  await renameField(page).pressSequentially('发布检查');
  await renameField(page).press('Enter');
  await expect(renameField(page)).toHaveCount(0);
  await expect(row(page, '发布检查 Pi')).toBeFocused();
  expect(patches).toEqual([{ path: '/api/sessions/seed-pi', body: { name: '发布检查' } }]);
  await expect(selected(page).getByRole('tab', { name: /发布检查/ })).toBeVisible();

  await menu(page, '发布检查', '重命名');
  await renameField(page).fill('不要保存');
  await renameField(page).press('Escape');
  await expect(renameField(page)).toHaveCount(0);
  await expect(row(page, '发布检查 Pi')).toBeFocused();

  await menu(page, '发布检查', '重命名');
  await renameField(page).fill('也不要保存');
  await selected(page).getByText('Pi 历史回答').click();
  await expect(renameField(page)).toHaveCount(0);
  await expect(row(page, '发布检查 Pi')).toBeVisible();
  await menu(page, '发布检查', '重命名');
  await renameField(page).press('Enter');
  await expect(renameField(page)).toHaveCount(0);
  expect(patches).toHaveLength(1);

  await menu(page, '发布检查', '重命名');
  await renameField(page).fill('');
  await renameField(page).press('Enter');
  await expect(row(page, '历史提问 Pi')).toBeVisible();
  expect(patches.at(-1)).toEqual({ path: '/api/sessions/seed-pi', body: { name: '' } });

  await menu(page, '历史提问', '重命名');
  await renameField(page).fill('留到明天');
  await renameField(page).press('Enter');
  await expect(row(page, '留到明天 Pi')).toBeVisible();
  await page.reload();
  await expect(row(page, '留到明天 Pi')).toBeVisible();
});

test('archive moves a session to the 已归档 list at the bottom; there it opens read only and 恢复 puts it back', async ({ page, request }) => {
  await start(page, request);
  const patches = sessionPatches(page);
  await menu(page, 'Pi 历史', '归档');
  await expect(row(page, 'Pi 历史 Pi')).toHaveCount(0);
  expect(patches).toEqual([{ path: '/api/sessions/seed-pi', body: { archived: true } }]);
  const toggle = rail(page).getByRole('button', { name: '已归档 1', exact: true });
  await expect(toggle).toBeVisible();
  await page.reload();
  await toggle.click();
  const archive = rail(page).getByRole('region', { name: '已归档的会话' });
  await expect(archive.getByRole('heading', { name: '已归档 1' })).toBeVisible();
  await expect(archive.getByRole('region', { name: 'work' }).getByRole('button', { name: 'Pi 历史 Pi · 已归档', exact: true })).toBeVisible();
  await expect(rail(page).getByRole('button', { name: 'Claude 历史 Claude Code', exact: true })).toHaveCount(0);
  await archive.getByRole('button', { name: 'Pi 历史 Pi · 已归档', exact: true }).click();
  await expect(selected(page).getByText('已归档会话不可发送消息。')).toBeVisible();
  await expect(selected(page).getByRole('textbox', { name: '消息' })).toHaveCount(0);

  await archive.getByRole('button', { name: '恢复会话 Pi 历史', exact: true }).click();
  expect(patches.at(-1)).toEqual({ path: '/api/sessions/seed-pi', body: { archived: false } });
  await expect(archive).toHaveCount(0);
  await expect(toggle).toHaveCount(0);
  await expect(row(page, 'Pi 历史 Pi')).toBeVisible();
  await expect(selected(page).getByRole('textbox', { name: '消息' })).toBeVisible();

  await menu(page, 'Claude 历史', '归档');
  await rail(page).getByRole('button', { name: '已归档 1', exact: true }).click();
  await rail(page).getByRole('button', { name: '返回', exact: true }).click();
  await expect(row(page, 'Pi 历史 Pi')).toBeVisible();
  await expect(rail(page).getByRole('button', { name: '已归档 1', exact: true })).toBeVisible();
});

test('delete asks first, naming the session and the harness file it removes; its open tab closes', async ({ page, request }) => {
  await start(page, request);
  await row(page, 'Pi 历史 Pi').click();
  await expect(selected(page).getByText('Pi 历史回答')).toBeVisible();
  await selected(page).getByRole('textbox', { name: '消息', exact: true }).click();
  await page.keyboard.type('写了一半');
  const deletes: string[] = [];
  page.on('request', request => { if (request.method() === 'POST' && request.url().endsWith('/delete')) deletes.push(new URL(request.url()).pathname); });

  await menu(page, 'Pi 历史', '删除');
  const confirm = page.getByRole('dialog', { name: '删除会话' });
  await expect(confirm).toContainText('Pi 历史');
  await expect(confirm).toContainText('消息记录会永久删除，包括 Pi 自己保存的那份。工作目录的文件不受影响。');
  await expect(confirm).toContainText('只想收起，可以用「归档」。');
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  expect(deletes).toEqual([]);

  await menu(page, 'Pi 历史', '删除');
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  expect(deletes).toEqual(['/api/sessions/seed-pi/delete']);
  await expect(row(page, 'Pi 历史 Pi')).toHaveCount(0);
  await expect(selected(page).getByRole('tab', { name: /Pi 历史/ })).toHaveCount(0);
  const asked: string[] = [];
  page.on('dialog', dialog => { asked.push(dialog.type()); void dialog.accept(); });
  await page.reload();
  expect(asked).toEqual([]);
  await expect(row(page, 'Claude 历史 Claude Code')).toBeVisible();
  await expect(row(page, 'Pi 历史 Pi')).toHaveCount(0);

  await menu(page, 'Claude 历史', '删除');
  await expect(confirm).toContainText('包括 Claude Code 自己保存的那份');
});

test('the delete confirmation cuts a long title at two lines and shows all of it on hover', async ({ page, request }) => {
  await start(page, request);
  const title = '@你是谁？ 你在看下 polyforge 项目 [要联系的会话] - 地址 agent:9f8d2669-b8e7-4bbe-afae-4c0891671ff2@localhost';
  await menu(page, 'Pi 历史', '重命名');
  await renameField(page).fill(title);
  await renameField(page).press('Enter');
  await menu(page, title, '删除');
  const name = page.getByRole('dialog', { name: '删除会话' }).locator('.session-delete-name');
  await expect(name).toHaveAttribute('title', title);
  expect(await name.evaluate(node => Math.round(node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight)))).toBe(2);
});

test('a delete the host refuses after its confirmation closed says so in a toast; the session stays', async ({ page, request }) => {
  await start(page, request);
  const gate = Promise.withResolvers<void>();
  await page.route(url => url.pathname === '/api/sessions/seed-pi/delete', async route => {
    await gate.promise;
    await route.fulfill({ status: 409, json: { error: '会话正在运行，不能删除。' } });
  });
  await menu(page, 'Pi 历史', '删除');
  const confirm = page.getByRole('dialog', { name: '删除会话' });
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm.getByRole('button', { name: '正在删除…', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  gate.resolve();
  await expect(page.locator('.desktop-toast')).toHaveText(/^删除会话未完成：/);
  await expect(page.locator('.desktop-toast')).toHaveAttribute('data-tone', 'error');
  await expect(row(page, 'Pi 历史 Pi')).toBeVisible();
});

test('a delete that finishes after its confirmation closed (Esc, owner 12-03) removes the session and leaves a confirmation opened since alone', async ({ page, request }) => {
  await start(page, request);
  const gate = Promise.withResolvers<void>();
  let held = false;
  await page.route(url => url.pathname === '/api/sessions/seed-pi/delete', async route => {
    if (held) return route.fallback();
    held = true;
    await gate.promise;
    await route.fallback();
  });
  await menu(page, 'Pi 历史', '删除');
  const confirm = page.getByRole('dialog', { name: '删除会话' });
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm.getByRole('button', { name: '正在删除…', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await menu(page, 'Claude 历史', '删除');
  await expect(confirm).toContainText('Claude 历史');
  gate.resolve();
  await expect(row(page, 'Pi 历史 Pi')).toHaveCount(0);
  await expect(page.locator('.desktop-toast')).toHaveText('已删除。');
  await expect(confirm).toContainText('Claude 历史');
  await expect(confirm.getByRole('button', { name: '删除', exact: true })).toBeEnabled();
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(row(page, 'Claude 历史 Claude Code')).toBeVisible();
});

test('a running session shows a spinner before its title and can be renamed, archived or deleted; its new messages show a green dot until viewed', async ({ page, request }) => {
  await page.clock.install();
  await start(page, request);
  const patches = sessionPatches(page);
  const claude = item(page, 'Claude 历史 Claude Code');
  await expect(claude.locator('[data-activity]')).toHaveCount(0);
  await expect(claude.locator('.shell-session-meta')).toHaveText('2小时前 · 2 条');
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-claude', event: { type: 'agent_start' } } })).ok()).toBe(true);
  await page.clock.runFor(5_000);
  await expect(claude.locator('[data-activity="running"]')).toBeVisible({ timeout: 12_000 });
  await expect(row(page, 'Claude 历史 Claude Code')).toHaveAccessibleDescription('2小时前 · 2 条消息 · Claude Code · 运行中');
  const options = await menu(page, 'Claude 历史');
  await expect(options.getByRole('menuitem', { name: '归档', exact: true })).toBeEnabled();
  await expect(options.getByRole('menuitem', { name: '删除', exact: true })).toBeEnabled();
  await expect(options.getByRole('menuitem', { name: '重命名', exact: true })).toBeEnabled();
  await page.keyboard.press('Escape');

  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude' } })).ok()).toBe(true);
  await page.clock.runFor(5_000);
  await expect(claude.locator('[data-activity="unread"]')).toBeVisible({ timeout: 12_000 });
  await expect(row(page, 'Claude 历史 Claude Code')).toHaveAccessibleDescription('刚刚 · 3 条消息 · Claude Code · 有新消息');
  await expect(claude.locator('.shell-session-meta')).toHaveText('刚刚 · 3 条');
  expect(patches).toEqual([]);

  await row(page, 'Claude 历史 Claude Code').click();
  await expect(claude.locator('[data-activity]')).toHaveCount(0);
  await expect.poll(() => patches.length).toBe(1);
  expect(patches[0].path).toBe('/api/sessions/seed-claude');
  expect(Object.keys(patches[0].body as object)).toEqual(['seenAt']);
  await page.reload();
  await expect(row(page, 'Claude 历史 Claude Code')).toBeVisible();
  await expect(item(page, 'Claude 历史 Claude Code').locator('[data-activity]')).toHaveCount(0);
  await expect(item(page, 'Claude 历史 Claude Code').locator('.shell-session-meta')).toContainText('3 条');

  await row(page, 'Pi 历史 Pi').click();
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-pi', event: { type: 'agent_start' } } })).ok()).toBe(true);
  await page.clock.runFor(5_000);
  await expect(item(page, 'Pi 历史 Pi').locator('[data-activity="running"]')).toBeVisible({ timeout: 12_000 });
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await page.clock.runFor(5_000);
  await expect(item(page, 'Pi 历史 Pi').locator('[data-activity="running"]')).toHaveCount(0, { timeout: 12_000 });
  await expect(item(page, 'Pi 历史 Pi').locator('[data-activity]')).toHaveCount(0);
  await expect.poll(() => patches.filter(entry => entry.path === '/api/sessions/seed-pi').length, { timeout: 12_000 }).toBe(1);
});

test('every group lists the latest message first, the 已归档 list too; a new message moves its session to the top', async ({ page, request }) => {
  const now = Date.now();
  await start(page, request, {
    sessions: [{ id: 'chat-1', name: '闲聊甲', cwd: '/fixture' }, { id: 'chat-2', name: '闲聊乙', cwd: '/fixture' },
      { id: 'old-1', name: '旧会话甲', cwd: '/fixture' }, { id: 'old-2', name: '旧会话乙', cwd: '/fixture' }],
    lastMessageAt: { 'seed-pi': now - 300 * minute, 'seed-claude': now - 30 * minute, 'seed-unknown': now - 3 * minute,
      'chat-1': now - 90 * minute, 'chat-2': now - 9 * minute, 'old-1': now - 50 * minute, 'old-2': now - 5 * minute },
    archived: ['old-1', 'old-2'],
  });
  const titles = (scope: string) => rail(page).locator(`${scope} .shell-session-title`);
  await expect(titles('.shell-workspace .shell-directory-rows')).toHaveText(['未知会话', 'Claude 历史', 'Pi 历史']);
  await expect(titles('.shell-general-rows')).toHaveText(['闲聊乙', '闲聊甲']);
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-pi', event: { type: 'agent_start' } } })).ok()).toBe(true);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(titles('.shell-workspace .shell-directory-rows')).toHaveText(['Pi 历史', '未知会话', 'Claude 历史'], { timeout: 12_000 });
  await plainSession(rail(page).getByRole('button', { name: '新建对话', exact: true }));
  const pane = page.locator('.conversation-pane[data-selected="true"]');
  await pane.getByRole('textbox', { name: '消息', exact: true }).fill('第一句话');
  await expect(titles('.shell-general-rows')).toHaveText(['闲聊乙', '闲聊甲']);
  await pane.getByRole('button', { name: '发送', exact: true }).click();
  await expect(titles('.shell-general-rows')).toHaveText(['第一句话', '闲聊乙', '闲聊甲']);
  await rail(page).getByRole('button', { name: '已归档 2', exact: true }).click();
  await expect(titles('.shell-archive')).toHaveText(['旧会话乙', '旧会话甲']);
});

test('已归档 groups by place, not by name: a workspace renamed app and the folder /fixture/app stay two groups', async ({ page, request }) => {
  const now = Date.now();
  await start(page, request, {
    workspaces: { list: [{ path: '/fixture/work', name: 'app', bindings: [] }] },
    sessions: [{ id: 'in-folder', name: '目录里的旧会话', cwd: '/fixture/app' }],
    lastMessageAt: { 'seed-pi': now - 5 * minute, 'in-folder': now - 50 * minute },
    archived: ['seed-pi', 'in-folder'],
  });
  await rail(page).getByRole('button', { name: '已归档 2', exact: true }).click();
  const groups = rail(page).getByRole('region', { name: '已归档的会话' }).locator('.shell-archive-group');
  await expect(groups).toHaveCount(2);
  await expect(groups.locator('h3')).toHaveText(['app', 'app']);
  await expect(groups.nth(0).locator('.shell-session-title')).toHaveText(['Pi 历史']);
  await expect(groups.nth(1).locator('.shell-session-title')).toHaveText(['目录里的旧会话']);
});

test('deleting a running session says it will be stopped first; confirming stops it, then deletes it', async ({ page, request }) => {
  await start(page, request);
  await row(page, 'Pi 历史 Pi').click();
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-pi', event: { type: 'agent_start' } } })).ok()).toBe(true);
  await expect(item(page, 'Pi 历史 Pi').locator('[data-activity="running"]')).toBeVisible({ timeout: 12_000 });
  await menu(page, 'Pi 历史', '删除');
  const confirm = page.getByRole('dialog', { name: '删除会话' });
  await expect(confirm).toContainText('会话正在运行，会先停止再删除。');
  await expect(confirm).not.toContainText('归档');
  const removed = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/sessions/seed-pi/delete');
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await removed;
  await expect(confirm).toHaveCount(0);
  await expect(row(page, 'Pi 历史 Pi')).toHaveCount(0);
  await expect(selected(page).getByRole('tab', { name: /Pi 历史/ })).toHaveCount(0);
  await page.reload();
  await expect(row(page, 'Claude 历史 Claude Code')).toBeVisible();
  await expect(row(page, 'Pi 历史 Pi')).toHaveCount(0);
});

test('archiving a running session says what it stops first; confirming archives it, a refusal stays in the dialog', async ({ page, request }) => {
  await start(page, request);
  const patches = sessionPatches(page);
  await row(page, 'Pi 历史 Pi').click();
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-pi', event: { type: 'agent_start' } } })).ok()).toBe(true);
  await expect(item(page, 'Pi 历史 Pi').locator('[data-activity="running"]')).toBeVisible({ timeout: 20_000 });
  await menu(page, 'Pi 历史', '归档');
  const confirm = page.getByRole('dialog', { name: '归档会话？' });
  await expect(confirm).toContainText('归档「Pi 历史」会停掉：正在跑的这一轮。');
  await expect(confirm).not.toContainText('定时任务');
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirm).toHaveCount(0);

  expect((await request.post('/__fixture/dialog', { data: { id: 'seed-pi', dialog: { id: 'ask-1', method: 'confirm', title: '继续？', message: '继续吗' } } })).ok()).toBe(true);
  await expect(item(page, 'Pi 历史 Pi').locator('[data-activity="awaiting"]')).toBeVisible({ timeout: 20_000 });
  await menu(page, 'Pi 历史', '归档');
  await expect(confirm).toContainText('归档「Pi 历史」会停掉：正在跑的这一轮、待答的提问。');
  expect(patches.filter(patch => 'archived' in (patch.body as object))).toEqual([]);

  const refused = '会话没能在 10 秒内停止，未归档。';
  await page.route('**/api/sessions/seed-pi', route => route.request().method() === 'PATCH'
    ? route.fulfill({ status: 409, json: { error: refused, ok: false, outcome: 'refused' } }) : route.fallback());
  await confirm.getByRole('button', { name: '归档', exact: true }).click();
  await expect(confirm).toContainText(refused);
  await expect(row(page, 'Pi 历史 Pi')).toHaveCount(1);
  await page.unroute('**/api/sessions/seed-pi');

  await confirm.getByRole('button', { name: '归档', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(row(page, 'Pi 历史 Pi')).toHaveCount(0);
  await expect(rail(page).getByRole('button', { name: '已归档 1', exact: true })).toBeVisible();
  await expect(selected(page).getByText('已归档会话不可发送消息。')).toBeVisible();
});

test('archiving asks also when the page does not know what the session holds', async ({ page, request }) => {
  await start(page, request, { backgrounds: null });
  const patches = sessionPatches(page);
  await menu(page, 'Pi 历史', '归档');
  const confirm = page.getByRole('dialog', { name: '归档会话？' });
  await expect(confirm).toContainText('归档「Pi 历史」会停掉它还在跑的东西，定时任务也会停。');
  await expect(confirm).toContainText('取消归档后再发一句话，循环的定时任务会接着跑。');
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(row(page, 'Pi 历史 Pi')).toBeVisible();
  expect(patches).toEqual([]);
});

test('a session is made public to teammates, and not any more, in its menu', async ({ page, request }) => {
  await start(page, request);
  const patches = sessionPatches(page);
  const item = (open: ReturnType<Page['getByRole']>) => open.getByRole('menuitemcheckbox', { name: '公开给队友', exact: true });
  for (const shared of [true, false]) {
    const toggle = item(await menu(page, 'Pi 历史'));
    await expect(toggle).toBeChecked({ checked: !shared });
    await expect(toggle.locator('svg')).toHaveCount(shared ? 0 : 1);
    await toggle.click();
    await expect.poll(() => patches.at(-1)).toEqual({ path: '/api/sessions/seed-pi', body: { public: shared } });
  }
  await expect(item(await menu(page, 'Pi 历史'))).toBeChecked({ checked: false });
});

test('pinned sessions stay on top of their workspace in the order they were pinned, over a line; a new message or a reload moves none', async ({ page, request }) => {
  const now = Date.now();
  await start(page, request, { lastMessageAt: { 'seed-pi': now - 300 * minute, 'seed-claude': now - 30 * minute, 'seed-unknown': now - 3 * minute } });
  const patches = sessionPatches(page);
  const rows = rail(page).locator('.shell-workspace .shell-directory-rows');
  const titles = rows.locator('.shell-session-title');
  const line = rows.getByRole('separator');
  const pin = (name: string) => item(page, name).getByTitle('已固定');
  await expect(titles).toHaveText(['未知会话', 'Claude 历史', 'Pi 历史']);
  await expect(line).toHaveCount(0);

  await menu(page, 'Pi 历史', '固定');
  await expect(titles).toHaveText(['Pi 历史', '未知会话', 'Claude 历史']);
  await menu(page, 'Claude 历史', '固定');
  await expect(titles).toHaveText(['Pi 历史', 'Claude 历史', '未知会话']);
  expect(patches).toEqual(['seed-pi', 'seed-claude'].map(id => ({ path: `/api/sessions/${id}`, body: { pinned: true } })));
  await expect(rows.getByTitle('已固定')).toHaveCount(2);
  await expect(rows.locator('hr + .shell-session-item .shell-session-title')).toHaveText(['未知会话']);
  await expect(row(page, 'Pi 历史 Pi')).toHaveAccessibleDescription(/ · 已固定$/);
  await expect(row(page, '未知会话 未知')).not.toHaveAccessibleDescription(/已固定/);
  await item(page, 'Pi 历史 Pi').hover();
  await expect(pin('Pi 历史 Pi')).toBeHidden();
  await expect(pin('Claude 历史 Claude Code')).toBeVisible();

  expect((await request.post('/__fixture/emit', { data: { id: 'seed-claude', event: { type: 'agent_start' } } })).ok()).toBe(true);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude' } })).ok()).toBe(true);
  await expect(item(page, 'Claude 历史 Claude Code').locator('time')).toHaveText('刚刚', { timeout: 12_000 });
  await expect(titles).toHaveText(['Pi 历史', 'Claude 历史', '未知会话']);
  await page.reload();
  await expect(titles).toHaveText(['Pi 历史', 'Claude 历史', '未知会话']);

  await menu(page, 'Pi 历史', '取消固定');
  await expect(titles).toHaveText(['Claude 历史', '未知会话', 'Pi 历史']);
  await expect(line).toHaveCount(1);
  await menu(page, 'Claude 历史', '取消固定');
  await expect(line).toHaveCount(0);
  await expect(rows.getByTitle('已固定')).toHaveCount(0);
  await expect(titles).toHaveText(['Claude 历史', '未知会话', 'Pi 历史']);

  await page.route('**/api/sessions/seed-pi', route => route.fulfill({ status: 400, json: { error: '主机没有同意。', ok: false, outcome: 'refused' } }));
  await menu(page, 'Pi 历史', '固定');
  await expect(page.getByText('固定会话失败：主机没有同意。', { exact: true })).toBeVisible();
  await expect(titles).toHaveText(['Claude 历史', '未知会话', 'Pi 历史']);
});

const state = (page: Page) => selected(page).locator('.session-state');
const composer = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true });
const bar = (page: Page) => page.locator('.connection-bar');
const lease = /\/api\/agent\/seed-pi\/lease$/;
const deleteElsewhere = async (page: Page) => expect((await page.request.post('/api/sessions/seed-pi/delete', { data: {},
  headers: { origin: new URL(page.url()).origin } })).status()).toBe(200);
async function openPi(page: Page, request: APIRequestContext, running: boolean) {
  await start(page, request);
  await row(page, 'Pi 历史 Pi').click();
  await expect(selected(page).getByText('Pi 历史回答', { exact: true })).toBeVisible();
  if (!running) return;
  await composer(page).fill('跑起来');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state(page)).toHaveText('运行中');
}
async function pass(page: Page, ms: number, step = 3_000) {
  for (let left = ms; left > 0; left -= step) {
    await sendHeartbeat(page);
    await page.clock.runFor(Math.min(step, left));
    await flushPage(page);
  }
}

for (const running of [false, true]) {
  test(`a host that refuses the status of a session deleted elsewhere, ${running ? 'running' : 'idle'}: the session says so, and no connection bar`, async ({ page, request }) => {
    await page.clock.install();
    await openPi(page, request, running);
    await deleteElsewhere(page);
    await pass(page, 48_000);
    await expect(bar(page)).toHaveCount(0);
    await expect(selected(page).getByText(/Session not found/).first()).toBeVisible();
  });
}

test('a host that refuses the status once: the session says so until it answers, then shows what it missed', async ({ page, request }) => {
  await page.clock.install();
  await openPi(page, request, false);
  await page.route(lease, route => route.fulfill({ status: 403, json: { error: '主机现在不让读。' } }));
  await pass(page, 42_000);
  const notice = selected(page).getByText(/主机现在不让读/);
  await expect(notice).toBeVisible();
  await expect(bar(page)).toHaveCount(0);
  expect((await request.post('/__fixture/outage', { data: { offline: false, id: 'seed-pi', missedText: '期间写的' } })).ok()).toBe(true);
  await page.unroute(lease);
  await pass(page, 33_000);
  await expect(notice).toHaveCount(0);
  await expect(selected(page).getByText('期间写的')).toBeVisible();
});

for (const [when, running, wait] of [['idle', false, 0], ['running', true, 0], ['its link already lost', false, 1_500]] as const) {
  test(`a host that refuses the status of a deleted session, ${when}: a message sent there says 未送达 with the reason`, async ({ page, request }) => {
    await installFakeClock(page);
    await openPi(page, request, running);
    await page.evaluate(() => {
      const seen: string[] = [];
      Object.assign(window, { __bars: seen });
      new MutationObserver(() => {
        const text = document.querySelector('.connection-bar')?.textContent;
        if (text) seen.push(text);
      }).observe(document, { subtree: true, childList: true, characterData: true });
    });
    await deleteElsewhere(page);
    if (wait) await advanceClock(page, wait);
    await composer(page).fill('删掉以后发的');
    await page.getByRole('button', { name: running ? '引导' : '发送', exact: true }).click();
    const undelivered = page.getByText(/未送达：.*Session not found/);
    await expect(undelivered).toHaveCount(1, { timeout: 5_000 });
    if (wait) {
      await page.getByRole('button', { name: '重试', exact: true }).click();
      await expect(undelivered).toHaveCount(0);
      await expect(undelivered).toHaveCount(1, { timeout: 5_000 });
    }
    await advanceClock(page, 8_000);
    await expect(undelivered).toHaveCount(1);
    expect(await page.evaluate(() => (window as Window & { __bars?: string[] }).__bars)).toEqual([]);
    if (!running) return;
    let reads = 0;
    page.on('request', sent => { if (lease.test(sent.url())) reads++; });
    await pass(page, 22_000, 2_500);
    expect(reads).toBeLessThanOrEqual(1);
  });
}

test('a host that answers the status with a 503, in its own words, is a lost connection still', async ({ page, request }) => {
  await page.clock.install();
  await openPi(page, request, false);
  await page.route(lease, route => route.fulfill({ status: 503, json: { error: '主机正在升级。' } }));
  await pass(page, 33_000);
  await pass(page, 6_000, 1_500);
  await expect(bar(page)).toContainText('网络断开');
  await expect(selected(page).locator('.session-notice').filter({ hasText: '主机正在升级' })).toHaveCount(0);
  await page.unroute(lease);
  await pass(page, 24_000);
  await expect(bar(page)).toHaveCount(0);
});

test('the menu of the last row of a list that scrolls opens in view', async ({ page, request }) => {
  await start(page, request, { sessions: Array.from({ length: 24 }, (_, n) => ({ id: `more-${n}`, name: `会话 ${n}`, cwd: '/fixture/work' })) });
  const items = rail(page).locator('.shell-session-item');
  await expect(items.nth(20)).toBeAttached();
  const title = (await items.last().locator('summary').getAttribute('aria-label'))!.replace(' 会话菜单', '');
  await items.last().scrollIntoViewIfNeeded();
  const open = await menu(page, title);
  await expect(open.getByRole('menuitem').last()).toBeInViewport({ ratio: 1 });
});

const reloadItem = '重新加载插件和 MCP';
const said = '已重新加载插件和 MCP：docs 3 个工具，files 5 个工具。要登录：jira，在终端运行 claude mcp login --no-browser jira ，登录好再加载一次。';
const thread = (page: Page) => selected(page).getByRole('region', { name: '会话历史' });
const note = (page: Page) => thread(page).locator('.session-account-note');
const toasts = (page: Page) => page.locator('.desktop-toast');
const send = async (page: Page, text: string) => {
  await page.getByRole('textbox', { name: '消息', exact: true }).fill(text);
  await page.getByRole('button', { name: '发送', exact: true }).click();
};

test('the session menu reloads plugins and MCP: a line comes after the last turn, outside its fold, and the next message goes below it', async ({ page, request }) => {
  await start(page, request);
  await row(page, 'Claude 历史 Claude Code').click();
  await expect(thread(page).getByText('Claude 历史回答')).toBeVisible();
  const open = await menu(page, 'Claude 历史');
  const height = async (name: string) => (await open.getByRole('menuitem', { name, exact: true }).boundingBox())!.height;
  expect(await height(reloadItem)).toBe(await height('重命名'));
  await open.getByRole('menuitem', { name: reloadItem, exact: true }).click();
  await expect(toasts(page)).toHaveText('正在重新加载…');
  await expect(note(page)).toHaveText(said);
  await expect(note(page)).toBeVisible();
  await send(page, '接着聊');
  await expect(selected(page).locator('.session-state')).toHaveText('运行中');
  const top = async (text: string) => (await thread(page).getByText(text, { exact: true }).boundingBox())!.y;
  expect(await top('Claude 历史回答')).toBeLessThan(await top(said));
  expect(await top(said)).toBeLessThan(await top('接着聊'));
  await menu(page, 'Claude 历史', reloadItem);
  await expect(toasts(page)).toHaveText('这一轮还在运行：等它结束或先停止，再重新加载。');
  await expect(toasts(page)).toHaveAttribute('role', 'alert');
  await expect(note(page)).toHaveCount(1);
});

test('a line written before the reload has answered shows as well', async ({ page, request }) => {
  await start(page, request);
  await row(page, 'Pi 历史 Pi').click();
  await expect(thread(page).getByText('Pi 历史回答', { exact: true })).toBeVisible();
  await menu(page, 'Pi 历史', reloadItem);
  await expect(note(page)).toHaveText('已重新加载插件和 MCP。连没连上，看「设置 › Harness › MCP」。');
});

test('a message sent while the session reloads waits in the send list and goes once by itself', async ({ page, request }) => {
  await start(page, request);
  await row(page, 'Claude 历史 Claude Code').click();
  await expect(thread(page).getByText('Claude 历史回答')).toBeVisible();
  const reloaded = Promise.withResolvers<void>();
  let reloading = false;
  await page.route('**/api/agent/seed-claude', async route => {
    const { type } = route.request().postDataJSON();
    if (type === 'reload') {
      reloading = true;
      await reloaded.promise;
    } else if (type === 'prompt' && reloading) {
      return route.fulfill({ status: 409, json: { error: '会话正在处理另一条命令，请稍后再试。', accepted: false, reason: 'session-busy' } });
    }
    return route.continue();
  });
  await menu(page, 'Claude 历史', reloadItem);
  await expect.poll(() => reloading).toBe(true);
  await send(page, '加载中发的');
  const waiting = page.getByRole('region', { name: '待发送', exact: true }).getByRole('listitem');
  await expect(waiting).toHaveText(/加载中发的/);
  await expect(waiting).toHaveAttribute('data-state', 'held');
  reloading = false;
  reloaded.resolve();
  await expect(selected(page).locator('.session-state')).toHaveText('运行中', { timeout: 10_000 });
  await expect(waiting).toHaveCount(0);
  await expect(thread(page).getByText('加载中发的', { exact: true })).toHaveCount(1);
});

test('an Antigravity session has no reload, in its menu or among its commands', async ({ page, request }) => {
  const ready = { state: 'ready', version: '1.6.1' };
  await start(page, request, { harnesses: { pi: ready, claude: ready, antigravity: ready },
    sessions: [{ id: 'agy', name: 'Agy 会话', harness: 'antigravity', cwd: '/fixture/work' }] });
  await rail(page).locator('.shell-session-item').filter({ has: page.locator('summary[aria-label="Agy 会话 会话菜单"]') }).locator('.shell-session-row').click();
  await expect((await menu(page, 'Agy 会话')).getByRole('menuitem')).toHaveText(['重命名', '固定', '归档', '删除']);
  await page.keyboard.press('Escape');
  await page.getByRole('textbox', { name: '消息', exact: true }).pressSequentially('/');
  const commands = page.locator('.composer-menu[data-menu="slash"] .composer-menu-name');
  await expect(commands).toContainText(['/compact', '/model', '/new', '/review']);
  await expect(commands.filter({ hasText: '/reload' })).toHaveCount(0);
});

for (const [label, size] of [['a wide window', { width: 1280, height: 860 }], ['a phone\'s width', { width: 390, height: 844 }]] as const) {
  test(`a letter from the system is a notice of the system's, not words of the owner's, in ${label}`, async ({ page, request }) => {
    await page.setViewportSize(size);
    await start(page, request);
    const words = '主机刚重启过，后台任务已停。先看做到哪一步，再接着做；做完的不要重做。';
    for (const history of [
      { role: 'user', requestId: 'go-on', timestamp: Date.now(),
        content: [{ type: 'text', text: letterText({ id: 'go-on', from: 'agent:seed-claude@localhost', source: 'system' }, words) }] },
      { role: 'assistant', content: [{ type: 'text', text: '接着做第二步。' }] },
    ]) expect((await request.post('/__fixture/emit', { data: { id: 'seed-claude', history } })).ok()).toBe(true);
    const phone = size.width === 390;
    if (phone) await page.getByRole('button', { name: /^会话导航/ }).click();
    await row(page, 'Claude 历史 Claude Code').click();
    const said = (text: string) => thread(page).locator('.session-message[data-role="user"]').filter({ hasText: text });
    const notice = said('主机刚重启过'), typed = said('Claude 历史问题');
    await expect(notice.getByRole('heading')).toHaveText('系统 · 通知');
    await expect(notice.locator('time')).toHaveText(/^\d\d:\d\d$/);
    await expect(notice.locator('.session-message-body')).toHaveText(words);
    await expect(typed.getByRole('button', { name: '从此处编辑', includeHidden: true })).toHaveCount(1);
    await expect(notice.getByRole('button', { includeHidden: true })).toHaveText(['复制']);
    await expect(thread(page)).not.toContainText('local message');
    await expect(page.getByRole('navigation', { name: '会话轮次', includeHidden: true }).getByRole('button', { includeHidden: true }).last())
      .toHaveAttribute('aria-label', `第 2 轮：${words}`);
    const [body, column] = [(await notice.locator('.session-message-body').boundingBox())!, (await thread(page).boundingBox())!];
    expect(body.x).toBeGreaterThanOrEqual(column.x);
    expect(body.x + body.width).toBeLessThanOrEqual(column.x + column.width);
    if (process.env.SESSION_NOTICE_SHOTS) await page.screenshot({ path: `${process.env.SESSION_NOTICE_SHOTS}/notice-${size.width}.png`, animations: 'disabled' });
  });
}
