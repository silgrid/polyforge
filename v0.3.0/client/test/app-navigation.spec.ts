// carries: v0.3.0/client/src/renderer/App.tsx, v0.3.0/client/src/renderer/app-shell.css, v0.3.0/client/src/renderer/WorkspaceAdd.tsx, v0.3.0/client/src/renderer/workspace-add.css, v0.3.0/client/src/renderer/session-filter.ts, v0.3.0/client/src/shared/workspace-wire.ts, v0.3.0/client/src/renderer/pane-layout.ts, v0.3.0/client/src/renderer/shell-preferences.ts, v0.3.0/client/src/renderer/client-state.ts, v0.3.0/client/src/renderer/settings/SettingsVersionPopover.tsx, v0.3.0/client/src/renderer/settings/settings-version.css, v0.3.0/client/src/renderer/pull-refresh.ts, v0.3.0/client/src/renderer/LocalUpdateStatus.tsx, v0.3.0/client/src/renderer/local-update-status.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const selected = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const composer = (page: Page) => selected(page).getByRole('textbox', { name: '消息', exact: true });
const topJobs = (page: Page) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '工单', exact: true });
const jobsPanel = (page: Page) => page.getByRole('complementary', { name: '工单', exact: true });
const tool = (page: Page, name: string) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name, exact: true });
const project = (page: Page, dir: string) => rail(page).getByTitle(dir, { exact: true });

/** `restored` expects the panes saved by an earlier visit instead of the empty first pane. */
async function signIn(page: Page, restored = false) {
  await page.getByRole('button', { name: '设置工作站', exact: true }).click();
  await page.getByLabel('工作站地址').fill(new URL(page.url()).origin);
  await page.getByLabel('Pi Web 密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  if (restored) await expect(page.getByRole('heading', { name: '连接工作站' })).toHaveCount(0);
  else await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function split(page: Page) {
  await selected(page).locator('summary[aria-label="窗格布局"]').click();
  await selected(page).getByRole('button', { name: '上下分屏', exact: true }).click();
}

/** The UI state the workstation keeps for this page. */
async function savedState(page: Page) {
  const response = await page.request.get('/api/client-state');
  expect(response.ok()).toBe(true);
  return (await response.json() as { state: Record<string, unknown> }).state;
}

const browserStorage = (page: Page) => page.evaluate(() => ({ local: Object.keys(localStorage).sort(), session: Object.keys(sessionStorage) }));

async function trace(page: Page) {
  return await (await page.request.get('/__fixture/trace')).json() as { method: string; pathname: string; type?: string }[];
}

test.use({ viewport: { width: 1440, height: 980 } });
test.beforeEach(async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack' } })).ok()).toBe(true);
  await page.goto('/');
});

test('work-item navigation opens a full-width central page and the toolbar controls the running panel independently', async ({ page }) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await composer(page).fill('返回会话后的草稿');
  await split(page);
  await rail(page).getByRole('button', { name: 'Claude 历史', exact: false }).click();
  await composer(page).fill('另一个窗格的草稿');
  await expect(jobsPanel(page)).toBeVisible();

  const workNav = rail(page).getByRole('button', { name: '工单入口', exact: true });
  const memoryNav = rail(page).getByRole('button', { name: '记忆', exact: true });
  const workPage = page.locator('.shell-center-page');
  const crumbs = page.getByRole('navigation', { name: '面包屑' });
  await workNav.click();
  await expect(workNav).toHaveAttribute('aria-current', 'page');
  await expect(crumbs.getByText('工单', { exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(workPage).toBeVisible();
  await expect(page.getByRole('region', { name: '会话分屏区域' })).toHaveCount(0);
  await expect(jobsPanel(page)).toBeHidden();
  const fullWidth = (await page.locator('.shell-main').boundingBox())!.width;
  expect((await workPage.boundingBox())!.width).toBeCloseTo(fullWidth, 0);

  await topJobs(page).click();
  await expect(topJobs(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(jobsPanel(page).getByRole('heading', { name: /进行中的工单/ })).toBeVisible();
  await expect(workNav).toHaveAttribute('aria-current', 'page');
  await expect(workPage).toBeVisible();
  await topJobs(page).click();
  await expect(jobsPanel(page)).toBeHidden();
  expect((await workPage.boundingBox())!.width).toBeCloseTo(fullWidth, 0);

  await memoryNav.click();
  await expect(memoryNav).toHaveAttribute('aria-current', 'page');
  await expect(workPage).toHaveCount(0);
  await workNav.click();
  await expect(memoryNav).not.toHaveAttribute('aria-current', 'page');
  await workPage.getByRole('button', { name: '返回会话', exact: true }).click();
  await expect(crumbs.getByText('会话', { exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-claude');
  await expect(composer(page)).toHaveValue('另一个窗格的草稿');
  await expect(page.locator('.conversation-pane[data-session="seed-pi"]').getByRole('textbox', { name: '消息', exact: true }))
    .toHaveValue('返回会话后的草稿');
});

test('Shell toolbar opens and closes the terminal panel for the active workstation transport', async ({ page }) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  const tool = page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: 'Shell', exact: true });
  const shell = page.getByRole('complementary', { name: 'Shell', exact: true });
  await tool.click();
  await expect(tool).toHaveAttribute('aria-expanded', 'true');
  await expect(shell).toBeVisible();
  await expect(shell.getByText('选择一个已连接工作站的会话以启动终端。')).toBeVisible();
  await expect(shell.getByRole('button', { name: '启动终端', exact: true })).toHaveCount(0);
  await shell.getByRole('button', { name: '关闭 Shell 栏', exact: true }).click();
  await expect(tool).toHaveAttribute('aria-expanded', 'false');
  await expect(shell).toBeHidden();
});

test('sidebar plus opens a tab directly in the selected pane and preserves navigation ownership', async ({ page }) => {
  await signIn(page);
  const dialog = page.getByRole('dialog');
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await split(page);
  const initialPane = selected(page);
  await expect(initialPane).toHaveAttribute('data-session', '');
  const requests: Array<{ type: string; cwd: string; harness: string }> = [];
  let releaseFirst!: () => void;
  const firstPending = new Promise<void>(resolve => { releaseFirst = resolve; });
  await page.route('**/api/agent/new', async route => {
    requests.push(route.request().postDataJSON());
    if (requests.length === 1) await firstPending;
    await route.continue();
  });
  const projectAdd = rail(page).getByRole('button', { name: '在 work 新建会话', exact: true });
  const generalAdd = rail(page).getByRole('button', { name: '新建普通对话', exact: true });
  const projectRows = rail(page).locator('.shell-directory').filter({
    has: page.getByRole('button', { name: '在 work 新建会话', exact: true }),
  });
  const generalRows = rail(page).locator('.shell-general-rows');

  await projectAdd.evaluate(button => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  try {
    await expect.poll(() => requests.length).toBe(1);
    await expect(generalAdd).toBeDisabled();
    await expect(dialog).toHaveCount(0);
    await page.locator('.conversation-pane').first().getByRole('tab', { name: 'Pi 历史', exact: true }).focus();
    await expect(selected(page)).toHaveAttribute('data-session', 'seed-pi');
  } finally { releaseFirst(); }
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-1');
  await expect(composer(page)).toBeFocused();
  await expect(projectRows.getByRole('button', { name: '新会话 Pi', exact: true })).toHaveAttribute('aria-current', 'true');
  await expect(page.locator('.conversation-pane').first()).toHaveAttribute('data-session', 'seed-pi');

  await generalAdd.click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-2');
  await expect(composer(page)).toBeFocused();
  await expect(dialog).toHaveCount(0);
  await expect(generalRows.getByRole('button', { name: '新对话 Pi', exact: true })).toHaveAttribute('aria-current', 'true');
  await expect(selected(page).getByRole('tab', { name: '新会话', exact: true })).toBeVisible();
  // A general conversation runs in the workstation root; a workspace session in its directory.
  expect(requests).toEqual([
    { type: 'ensure_session', cwd: '/fixture/work', harness: 'pi' },
    { type: 'ensure_session', cwd: '/fixture', harness: 'pi' },
  ]);
  expect((await trace(page)).filter(row => row.type === 'prompt' || row.type === 'resume')).toEqual([]);

  await composer(page).fill('普通对话保留归属');
  await selected(page).getByRole('button', { name: '发送', exact: true }).click();
  await expect(selected(page).locator('[data-streaming]')).toBeVisible();
  expect((await page.request.post('/__fixture/release', { data: { id: 'fixture-2' } })).ok()).toBe(true);
  const renamed = generalRows.getByRole('button', { name: '普通对话保留归属 Pi', exact: true });
  await expect(renamed).toBeVisible();
  await expect(rail(page).getByRole('region', { name: '未初始化目录' })).toHaveCount(0);
  // The workstation marks the session general by its cwd; nothing about it is kept in the page state.
  expect(await savedState(page)).not.toHaveProperty('generalSessions');
  await page.reload();
  await signIn(page, true);
  await expect(renamed).toBeVisible();
  await expect(page.locator('.conversation-pane')).toHaveCount(2);
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-2');
  expect((await trace(page)).filter(row => row.type === 'prompt')).toHaveLength(1);
});

test('a reload reopens the last panes and tabs of this workstation and skips sessions that are gone', async ({ page }) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await selected(page).locator('summary[aria-label="窗格布局"]').click();
  await selected(page).getByRole('button', { name: '左右分屏', exact: true }).click();
  await rail(page).getByRole('button', { name: 'Claude 历史', exact: false }).click();
  await rail(page).getByRole('button', { name: '未知会话', exact: false }).click();
  await selected(page).getByRole('tab', { name: 'Claude 历史', exact: true }).click();
  // The workstation keeps the layout; the browser keeps only the endpoints this test transport connects to.
  await expect.poll(async () => JSON.stringify((await savedState(page)).paneLayout)).toContain('"active":"seed-claude"');
  expect(await browserStorage(page)).toEqual({ local: ['polyforge.workstation.address', 'polyforge.workstation.names'], session: [] });

  await page.reload();
  await page.route(/\/api\/sessions\?summary=1$/, async route => {
    const response = await route.fetch();
    const body = await response.json() as { sessions: { id: string }[] };
    await route.fulfill({ response, json: { ...body, sessions: body.sessions.filter(row => row.id !== 'seed-claude') } });
  });
  await signIn(page, true);
  const panes = page.locator('.conversation-pane');
  await expect(panes).toHaveCount(2);
  await expect(panes.first()).toHaveAttribute('data-session', 'seed-pi');
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-unknown');
  await expect(selected(page).getByRole('tab')).toHaveText(['未知会话']);
});

test('general preferences persist and reach the conversation, the panes and the navigation', async ({ page }) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  const root = page.locator('html');
  const fontSize = () => root.evaluate(node => node.style.getPropertyValue('--pf-chat-font-size'));
  const send = page.locator('.conversation-pane[data-session="seed-pi"]').getByRole('button', { name: '发送', exact: true });
  const jump = page.getByRole('combobox', { name: '跳到会话窗格' });
  const row = rail(page).getByRole('button', { name: 'Pi 历史', exact: false });
  await selected(page).locator('summary[aria-label="窗格布局"]').click();
  await selected(page).getByRole('button', { name: '左右分屏', exact: true }).click();
  await expect(jump).toBeVisible();
  await expect(root).toHaveAttribute('data-chat-width', 'tiled');
  expect(await fontSize()).toBe('14px');
  await expect(send).toHaveAttribute('aria-keyshortcuts', 'Enter');
  expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(28);

  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Client App 设置' });
  await settings.getByLabel('对话字号').selectOption('18');
  await settings.getByLabel('会话宽度').selectOption('narrow');
  await settings.getByRole('button', { name: '使用偏好', exact: true }).click();
  await settings.getByLabel('发送快捷键').selectOption('modifier');
  await settings.getByLabel('窗格最小宽度').selectOption('280');
  await settings.getByRole('switch', { name: '紧凑列表' }).check();
  await expect(settings.getByRole('switch', { name: '接收权限与工单问题提醒' })).toBeDisabled();
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();

  const expectApplied = async () => {
    await expect(root).toHaveAttribute('data-chat-width', 'narrow');
    expect(await fontSize()).toBe('18px');
    await expect(send).toHaveAttribute('aria-keyshortcuts', 'Control+Enter Meta+Enter');
    await expect(jump).toHaveCount(0);
    await expect(page.locator('.app-shell')).toHaveAttribute('data-compact', 'true');
    expect((await row.boundingBox())!.height).toBeLessThanOrEqual(24);
  };
  await expectApplied();
  await expect.poll(() => savedState(page)).toMatchObject({
    chatFontSize: '18', chatContentWidth: 'narrow', chatSendKey: 'modifier', paneMinWidth: '280', compact: true,
  });
  await page.reload();
  await signIn(page, true);
  await expectApplied();
});

test('a fresh browser profile gets the preferences, panels and panes back from the workstation after signing in', async ({ page, browser, baseURL }) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await split(page);
  await rail(page).getByRole('button', { name: 'Claude 历史', exact: false }).click();
  await page.getByRole('button', { name: '切换深色主题', exact: true }).click();
  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Client App 设置' });
  await settings.getByLabel('对话字号').selectOption('18');
  await settings.getByRole('button', { name: '使用偏好', exact: true }).click();
  await settings.getByRole('switch', { name: '紧凑列表' }).check();
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
  await page.getByRole('separator', { name: '调整会话导航宽度', exact: true }).press('End');
  await tool(page, '团队消息').click();
  await expect.poll(() => savedState(page)).toMatchObject({
    theme: 'dark', chatFontSize: '18', compact: true, leftSidebarWidth: 340, conversationPanel: 'messages',
  });
  await expect.poll(async () => JSON.stringify((await savedState(page)).paneLayout)).toContain('"active":"seed-claude"');
  expect(await browserStorage(page)).toEqual({ local: ['polyforge.workstation.address', 'polyforge.workstation.names'], session: [] });

  // The desktop app opens a workstation in a memory-only profile: after a restart there is no cookie and no browser storage.
  const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 980 } });
  try {
    const next = await context.newPage();
    await next.goto('/');
    // The theme sits on the document element, so the page, dialogs and their backdrops share it.
    const shell = next.locator('.app-shell');
    const root = next.locator('html');
    await expect(root).toHaveAttribute('data-theme', 'light');
    await signIn(next, true);
    await expect(root).toHaveAttribute('data-theme', 'dark');
    await expect(shell).not.toHaveAttribute('data-theme');
    await expect(shell).toHaveAttribute('data-compact', 'true');
    expect(await next.locator('html').evaluate(node => (node as HTMLElement).style.getPropertyValue('--pf-chat-font-size'))).toBe('18px');
    await expect(next.getByRole('separator', { name: '调整会话导航宽度', exact: true })).toHaveAttribute('aria-valuenow', '340');
    await expect(next.getByRole('complementary', { name: '团队消息', exact: true })).toBeVisible();
    const panes = next.locator('.conversation-pane');
    await expect(panes).toHaveCount(2);
    await expect(panes.first()).toHaveAttribute('data-session', 'seed-pi');
    await expect(selected(next)).toHaveAttribute('data-session', 'seed-claude');
  } finally { await context.close(); }
});

test('the jobs tool counts running work items and the breadcrumb starts at Polyforge', async ({ page, request }) => {
  await signIn(page);
  await expect(page.getByRole('navigation', { name: '面包屑' })).toHaveText('Polyforge/会话');
  await expect(tool(page, '工单').locator('.shell-tool-count')).toHaveText('1');
  await expect(tool(page, '工单')).toHaveAccessibleDescription('1 个工单进行中');
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  // No toolbar refresh or workstation shortcut: the list refreshes by pulling past its top with the wheel.
  await expect(page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: /刷新会话|工作站设置/ })).toHaveCount(0);
  const list = rail(page).getByLabel('会话列表', { exact: true });
  await list.hover();
  // Scrolling down is no pull; a wheel gesture ends after 300ms without events.
  await page.mouse.wheel(0, 30);
  await page.waitForTimeout(500);
  await expect(tool(page, '工单').locator('.shell-tool-count')).toHaveText('1');
  await page.mouse.wheel(0, -120);
  await expect(tool(page, '工单').locator('.shell-tool-count')).toHaveCount(0);
  await rail(page).getByRole('button', { name: '工单入口', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '面包屑' })).toHaveText('Polyforge/工单');
});

test('without a workspace the sidebar says so in one line, and an empty list adds no line of its own', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { workspaces: { list: [] } } })).ok()).toBe(true);
  await signIn(page);
  await expect(rail(page).getByRole('region', { name: '工作空间', exact: true })).toHaveText('无工作空间，点 + 添加');
  await expect(rail(page).getByText('工作站暂无会话')).toHaveCount(0);
});

test('a local workstation update shows its steps in the window and ends with a toast; without the bridge nothing shows', async ({ page }) => {
  const strip = page.locator('.local-update-status');
  const notice = page.locator('.desktop-toast');
  await expect(strip).toHaveCount(0);
  // The desktop client's preload: update events, and the outcome of the update that reloaded this page, handed once.
  await page.addInitScript(() => {
    type Listener = (value: unknown) => void;
    const phases = new Set<Listener>();
    const results = new Set<Listener>();
    let pending: unknown = { status: 'switched', message: '本地工作站已更新到 0.3.1。' };
    Object.assign(window, {
      polyforgeLocalWorkstation: {
        update: async () => {},
        onUpdatePhase(listener: Listener) { phases.add(listener); return () => { phases.delete(listener); }; },
        onUpdateResult(listener: Listener) {
          results.add(listener);
          queueMicrotask(() => { if (pending && results.size) { const result = pending; pending = undefined; listener(result); } });
          return () => { results.delete(listener); };
        },
      },
      fixtureLocalUpdate: { phase: (value: unknown) => phases.forEach(listener => listener(value)),
        result: (value: unknown) => results.forEach(listener => listener(value)) },
    });
  });
  await page.reload();
  await expect(notice).toHaveText('本地工作站已更新到 0.3.1。');
  await expect(notice).toHaveAttribute('data-tone', 'info');
  const send = (kind: 'phase' | 'result', value: unknown) => page.evaluate(([which, payload]) =>
    (window as unknown as { fixtureLocalUpdate: Record<string, (value: unknown) => void> }).fixtureLocalUpdate[which as string](payload), [kind, value] as const);
  await send('phase', { step: 'downloading', text: '正在下载本地工作站 v0.3.2…' });
  await expect(strip).toHaveText('正在下载本地工作站 v0.3.2…');
  await expect(strip.getByRole('progressbar', { name: '本地工作站更新进度' })).toHaveAttribute('aria-valuenow', '2');
  await send('phase', { step: 'installing', text: '正在安装新镜像，服务会短暂中断…' });
  await expect(strip.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '3');
  await send('result', { status: 'rolled-back', message: '本地工作站更新失败，已恢复更新前的版本。' });
  await expect(strip).toHaveCount(0);
  await expect(notice).toHaveText('本地工作站更新失败，已恢复更新前的版本。');
  await expect(notice).toHaveAttribute('data-tone', 'error');
  // A cancelled update only clears the strip.
  await send('phase', { step: 'checking', text: '正在检查本地工作站更新…' });
  await expect(strip).toBeVisible();
  await send('result', { status: 'cancelled', message: '' });
  await expect(strip).toHaveCount(0);
  await expect(notice).toHaveText('本地工作站更新失败，已恢复更新前的版本。');
});

test('side panels take focus, close with Esc, keep a choice per page, and make covered panes inert', async ({ page }) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  const files = page.getByRole('complementary', { name: '文件', exact: true });
  const team = page.getByRole('complementary', { name: '团队消息', exact: true });
  await expect(jobsPanel(page)).toBeVisible();
  await tool(page, '文件').click();
  await expect(files.getByRole('button', { name: '关闭文件栏', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(files).toBeHidden();
  await expect(tool(page, '文件')).toBeFocused();
  await tool(page, '文件').click();
  await composer(page).click();
  await page.keyboard.press('Escape');
  await expect(files).toBeVisible();

  const workNav = rail(page).getByRole('button', { name: '工单入口', exact: true });
  await workNav.click();
  await expect(files).toBeHidden();
  await tool(page, '团队消息').click();
  await expect(team).toBeVisible();
  await page.locator('.shell-center-page').getByRole('button', { name: '返回会话', exact: true }).click();
  await expect(files).toBeVisible();
  await expect(team).toBeHidden();
  await workNav.click();
  await expect(team).toBeVisible();
  await rail(page).getByRole('button', { name: '记忆', exact: true }).click();
  await expect(files).toBeVisible();

  await page.getByRole('button', { name: '返回会话', exact: true }).click();
  await page.setViewportSize({ width: 900, height: 900 });
  const center = page.locator('.shell-center');
  await expect(files).toBeVisible();
  await expect(center).toHaveAttribute('inert', '');
  await page.keyboard.press('Escape');
  await expect(files).toBeHidden();
  await expect(center).not.toHaveAttribute('inert', '');
});

test('Esc that ends an input method composition in a panel text box keeps the panel open', async ({ page }) => {
  await signIn(page);
  await jobsPanel(page).getByRole('button', { name: /polyforge#999/ }).click();
  const reply = jobsPanel(page).getByRole('textbox', { name: '答复原文', exact: true });
  await reply.fill('选第二个方案');
  // Chromium reports isComposing; some input methods only send keyCode 229.
  for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
    await reply.dispatchEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init });
    await page.evaluate(() => new Promise(requestAnimationFrame));
    await expect(jobsPanel(page)).toBeVisible();
    await expect(topJobs(page)).toHaveAttribute('aria-expanded', 'true');
  }
  await expect(reply).toHaveValue('选第二个方案');
  await reply.press('Escape');
  await expect(jobsPanel(page)).toBeHidden();
});

test('workspace groups expand one at a time, follow the opened session, and the single pane adds a new session', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { workspaces: { list: [
    { path: '/fixture/work', name: 'work', bindings: [] }, { path: '/fixture/alpha', name: 'alpha', bindings: [] },
  ] } } })).ok()).toBe(true);
  await signIn(page);
  await expect(project(page, '/fixture/work')).toHaveAttribute('aria-expanded', 'true');
  await expect(project(page, '/fixture/alpha')).toHaveAttribute('aria-expanded', 'false');
  await expect(rail(page).locator('.shell-general-group').getByText('暂无普通对话', { exact: true })).toBeVisible();
  await rail(page).getByRole('button', { name: '在 alpha 新建会话', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-1');
  await expect(project(page, '/fixture/alpha')).toHaveAttribute('aria-expanded', 'true');
  await expect(project(page, '/fixture/work')).toHaveAttribute('aria-expanded', 'false');
  await expect(rail(page).getByRole('button', { name: 'Pi 历史', exact: false })).toHaveCount(0);

  await project(page, '/fixture/work').click();
  await expect(project(page, '/fixture/work')).toHaveAttribute('aria-expanded', 'true');
  await expect(project(page, '/fixture/alpha')).toHaveAttribute('aria-expanded', 'false');
  await selected(page).getByRole('tab', { name: '新会话', exact: true }).click();
  await expect(project(page, '/fixture/alpha')).toHaveAttribute('aria-expanded', 'true');
  await expect(project(page, '/fixture/work')).toHaveAttribute('aria-expanded', 'false');
  await project(page, '/fixture/alpha').click();
  await expect(rail(page).locator('.shell-directory-toggle[aria-expanded="true"]')).toHaveText(['普通对话']);
});

test('the sidebar groups sessions into workspaces with their Cell projects, general chats, and uninitialized directories', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: {
    sessions: [
      { id: 'general-1', name: '根目录闲聊', cwd: '/fixture' },
      { id: 'loose-1', name: '临时目录会话', cwd: '/fixture/scratch/tmp' },
    ],
    workspaces: {
      list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge', 'sandbox'] }] },
        { path: '/fixture/alpha', name: 'alpha', bindings: [] }],
      directories: ['/fixture/alpha', '/fixture/scratch', '/fixture/scratch/tmp'],
    },
  } })).ok()).toBe(true);
  await signIn(page);
  const spaces = rail(page).getByRole('region', { name: '工作空间', exact: true });
  await expect(spaces.locator('.shell-directory-toggle')).toHaveText([/^work.*default·polyforge default·sandbox.*3$/, /^alpha.*未配置项目.*0$/]);
  await expect(project(page, '/fixture/work')).toHaveAttribute('aria-expanded', 'true');
  await expect(spaces.getByRole('button', { name: 'Pi 历史', exact: false })).toBeVisible();
  await expect(rail(page).locator('.shell-general-rows').getByRole('button', { name: '根目录闲聊 Pi', exact: true })).toBeVisible();
  const loose = rail(page).getByRole('region', { name: '未初始化目录', exact: true });
  await expect(loose.locator('.shell-directory-toggle')).toHaveText(['tmp1']);
  await expect(loose.getByRole('button', { name: /在 .* 新建会话/ })).toHaveCount(0);
  await project(page, '/fixture/scratch/tmp').click();
  await expect(loose.getByRole('button', { name: '临时目录会话 Pi', exact: true })).toBeVisible();

  await loose.getByRole('button', { name: '将 /fixture/scratch/tmp 添加为工作空间', exact: true }).click();
  const add = page.getByRole('dialog', { name: '添加工作空间' });
  // The picker opens in the directory, ready to add it.
  await expect(add.getByText('将添加：/fixture/scratch/tmp')).toBeVisible();
  await expect(add.getByLabel('目录路径', { exact: true })).toHaveValue('/fixture/scratch/tmp');
  await add.getByRole('button', { name: '添加此文件夹', exact: true }).click();
  await expect(add.getByRole('status')).toContainText('已添加工作空间 tmp');
  await expect(add.getByRole('list', { name: '初始化结果' })).toHaveText(['pf init已初始化。尚未配置项目：配置项目后会补写记忆策略。']);
  await add.getByRole('button', { name: '完成', exact: true }).click();
  await expect(loose).toHaveCount(0);
  await expect(spaces.locator('.shell-directory-toggle')).toHaveText([/^work/, /^alpha/, /^tmp.*未配置项目.*1$/]);
  await expect(project(page, '/fixture/scratch/tmp')).toHaveAttribute('aria-expanded', 'true');
  await expect(spaces.getByRole('button', { name: '临时目录会话 Pi', exact: true })).toBeVisible();
});

test('a new tab takes its workspace from the context and starts general outside a workspace', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: {
    sessions: [{ id: 'loose-1', name: '临时目录会话', cwd: '/fixture/scratch/tmp' }],
    workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [] }, { path: '/fixture/alpha', name: 'alpha', bindings: [] }],
      directories: ['/fixture/alpha', '/fixture/scratch', '/fixture/scratch/tmp'] },
  } })).ok()).toBe(true);
  await signIn(page);
  const requests: unknown[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/agent/new') requests.push(request.postDataJSON()); });
  const plus = () => selected(page).getByRole('button', { name: '新建标签', exact: true });

  // The pane's session is in the workspace work: the new tab starts there.
  await rail(page).getByRole('button', { name: '未知会话', exact: false }).click();
  await plus().click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-1');
  await expect(project(page, '/fixture/work')).toHaveAttribute('aria-expanded', 'true');
  // A session outside any workspace gives no workspace: the new tab is a general conversation.
  await project(page, '/fixture/scratch/tmp').click();
  await rail(page).getByRole('button', { name: '临时目录会话 Pi', exact: true }).click();
  await plus().click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-2');
  await expect(rail(page).locator('.shell-general-rows').getByRole('button', { name: '新对话 Pi', exact: true })).toHaveAttribute('aria-current', 'true');
  // From a general conversation the next one is general again; a group's 「+」 uses its own workspace.
  await plus().click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-3');
  await rail(page).getByRole('button', { name: '在 alpha 新建会话', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-4');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(requests).toEqual([
    { type: 'ensure_session', cwd: '/fixture/work', harness: 'pi' },
    { type: 'ensure_session', cwd: '/fixture', harness: 'pi' },
    { type: 'ensure_session', cwd: '/fixture', harness: 'pi' },
    { type: 'ensure_session', cwd: '/fixture/alpha', harness: 'pi' },
  ]);
});

test('before its first message a new tab switches Harness in the composer, deletes the left session, and the first message uses it', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [] }] } } })).ok()).toBe(true);
  await signIn(page);
  const requests: unknown[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/agent/new') requests.push(request.postDataJSON()); });
  const chip = selected(page).getByRole('button', { name: '选择 Harness', exact: true });
  const tabs = selected(page).getByRole('tab');
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  // A session with messages offers no Harness choice.
  await expect(selected(page).getByRole('button', { name: '选择模型', exact: true })).toBeVisible();
  await expect(chip).toHaveCount(0);

  await rail(page).getByRole('button', { name: '在 work 新建会话', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-1');
  await expect(tabs).toHaveText(['Pi 历史', '新会话']);
  await expect(chip).toHaveText('pi');
  await expect(chip).toHaveAttribute('title', '选择 Harness，当前为 pi');
  await composer(page).fill('先写好的草稿');
  await chip.click();
  const menu = page.getByRole('listbox', { name: '选择 Harness', exact: true });
  await expect(menu.getByRole('option')).toHaveCount(2);
  await expect(menu.getByRole('option', { name: 'pi', exact: true })).toHaveAttribute('aria-selected', 'true');
  await menu.getByRole('option', { name: 'Claude Code', exact: true }).click();

  // The tab keeps its place and draft, now on a Claude Code session; the left Pi session, which nobody used, is deleted.
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-2');
  await expect(tabs).toHaveCount(2);
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(chip).toHaveText('Claude Code');
  await expect(composer(page)).toHaveValue('先写好的草稿');
  await expect(composer(page)).toHaveAttribute('placeholder', '给 Claude Code 发消息…');
  await expect(rail(page).getByRole('button', { name: '新会话 Pi', exact: true })).toHaveCount(0);
  await expect(rail(page).getByRole('button', { name: / Claude Code$/ }).and(page.locator('[aria-current="true"]'))).toHaveCount(1);
  const deletes = async () => (await trace(page)).filter(row => row.method === 'DELETE').map(row => row.pathname);
  await expect.poll(deletes).toEqual(['/api/sessions/fixture-1']);

  // Back to pi and on to Claude Code again: each switch starts a session and deletes the one it left.
  await chip.click();
  await page.getByRole('option', { name: 'pi', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-3');
  await expect(chip).toHaveText('pi');
  await chip.click();
  await page.getByRole('option', { name: 'Claude Code', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-4');
  await expect(composer(page)).toHaveValue('先写好的草稿');
  await expect.poll(deletes).toEqual(['/api/sessions/fixture-1', '/api/sessions/fixture-2', '/api/sessions/fixture-3']);
  await expect(rail(page).getByRole('button', { name: /^(新会话|未命名会话) Claude Code$/ })).toHaveCount(1);
  await expect(page.locator('.desktop-toast')).toHaveCount(0);
  expect(requests).toEqual([
    { type: 'ensure_session', cwd: '/fixture/work', harness: 'pi' },
    { type: 'ensure_session', cwd: '/fixture/work', harness: 'claude' },
    { type: 'ensure_session', cwd: '/fixture/work', harness: 'pi' },
    { type: 'ensure_session', cwd: '/fixture/work', harness: 'claude' },
  ]);

  await selected(page).getByRole('button', { name: '发送', exact: true }).click();
  await expect(selected(page).locator('[data-streaming]')).toBeVisible();
  // Once the conversation has its first message, the Harness is fixed.
  await expect(chip).toHaveCount(0);
  expect((await trace(page)).filter(row => row.type === 'prompt').map(row => row.pathname)).toEqual(['/api/agent/fixture-4']);
  expect((await page.request.post('/__fixture/release', { data: { id: 'fixture-4' } })).ok()).toBe(true);
  await expect(rail(page).getByRole('button', { name: '先写好的草稿 Claude Code', exact: true })).toBeVisible();

  // The session picker of a split pane opens a new tab directly too, in that pane; an empty pane starts a general one.
  await split(page);
  await selected(page).getByRole('button', { name: '选择会话', exact: true }).click();
  await page.getByRole('dialog', { name: '在当前窗格打开会话' }).getByRole('button', { name: '新建会话', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-5');
  await expect(page.locator('.conversation-pane')).toHaveCount(2);
  expect(requests.at(-1)).toEqual({ type: 'ensure_session', cwd: '/fixture', harness: 'pi' });
});

test('a refused delete of the left session keeps the new one, leaves the old one listed and only says so in a toast', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { deleteRefusals: 2,
    workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [] }] } } })).ok()).toBe(true);
  await signIn(page);
  const chip = selected(page).getByRole('button', { name: '选择 Harness', exact: true });
  await rail(page).getByRole('button', { name: '在 work 新建会话', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-1');
  await composer(page).fill('草稿');
  await chip.click();
  await page.getByRole('option', { name: 'Claude Code', exact: true }).click();
  await expect(page.locator('.desktop-toast')).toHaveText('切换前的空会话未能删除，仍列在侧栏：会话正在运行，不能删除。');
  await expect(page.locator('.desktop-toast')).toHaveAttribute('role', 'status');
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-2');
  await expect(selected(page).getByRole('tab')).toHaveCount(1);
  await expect(chip).toHaveText('Claude Code');
  await expect(composer(page)).toHaveValue('草稿');
  // Back to pi, refused again: the left Claude Code session (listed by the workstation) stays in the sidebar.
  await chip.click();
  await page.getByRole('option', { name: 'pi', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-3');
  await expect(page.locator('.desktop-toast')).toHaveText('切换前的空会话未能删除，仍列在侧栏：会话正在运行，不能删除。');
  await expect(rail(page).getByRole('button', { name: '未命名会话 Claude Code', exact: true })).toBeVisible();
  await expect(composer(page)).toHaveValue('草稿');
  await selected(page).getByRole('button', { name: '发送', exact: true }).click();
  await expect(selected(page).locator('[data-streaming]')).toBeVisible();
  expect((await trace(page)).filter(row => row.type === 'prompt').map(row => row.pathname)).toEqual(['/api/agent/fixture-3']);
});

test('the workspace menu renames, initializes again, and removes only an unmapped workspace', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { workspaces: { list: [
    { path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] },
    { path: '/fixture/alpha', name: 'alpha', bindings: [] },
  ] } } })).ok()).toBe(true);
  await signIn(page);
  const menu = async (name: string, item: string) => {
    await rail(page).locator(`summary[aria-label="${name} 工作空间菜单"]`).click();
    await rail(page).getByRole('menu', { name: `${name} 工作空间菜单` }).getByRole('menuitem', { name: item, exact: true }).click();
  };
  await menu('work', '重命名');
  const rename = page.getByRole('dialog', { name: '重命名工作空间' });
  await rename.getByLabel('名称').fill('Polyforge 主仓');
  await rename.getByRole('button', { name: '保存', exact: true }).click();
  await expect(rename).toHaveCount(0);
  await expect(project(page, '/fixture/work')).toContainText('Polyforge 主仓');

  await menu('Polyforge 主仓', '重新初始化');
  const again = page.getByRole('dialog', { name: '重新初始化工作空间' });
  await expect(again.getByRole('list', { name: '初始化结果' })).toHaveText(['Cell default已初始化，并写入默认记忆策略。']);
  await again.getByRole('button', { name: '完成', exact: true }).click();

  await menu('Polyforge 主仓', '移除');
  const remove = page.getByRole('dialog', { name: '移除工作空间' });
  await expect(remove.getByRole('button', { name: '移除', exact: true })).toHaveAttribute('data-kind', 'danger');
  await remove.getByRole('button', { name: '移除', exact: true }).click();
  await expect(remove.getByRole('alert')).toContainText('仍有 Cell 映射这个目录：default');
  await remove.getByRole('button', { name: '配置项目', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Client App 设置' });
  const detail = settings.getByRole('region', { name: '工作空间详情' });
  await expect(detail.getByRole('heading', { name: 'Polyforge 主仓' })).toBeVisible();
  await expect(detail.getByRole('region', { name: 'Cell default' }).getByRole('list', { name: '项目', exact: true })).toHaveText('polyforge');
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();

  await menu('alpha', '移除');
  await remove.getByRole('button', { name: '移除', exact: true }).click();
  await expect(remove).toHaveCount(0);
  await expect(rail(page).getByTitle('/fixture/alpha', { exact: true })).toHaveCount(0);
});

test('the sidebar filter hides sessions by rule and last activity, shows the hidden count, and lists them again on request', async ({ page, request }) => {
  const day = 24 * 60 * 60 * 1000;
  expect((await request.post('/__fixture/reset', { data: {
    sessions: [{ id: 'worker-1', name: 'Execute the pinned skill entry: build', cwd: '/fixture/work', modified: Date.now() - day }],
    modified: { 'seed-unknown': Date.now() - 40 * day, 'seed-pi': Date.now() - day },
  } })).ok()).toBe(true);
  await signIn(page);
  const note = rail(page).locator('.shell-filter-note');
  await expect(rail(page).getByRole('button', { name: '未知会话', exact: false })).toHaveCount(0);
  await expect(note).toHaveText('另有 1 个会话早于 15 天，未列出');

  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Client App 设置' });
  await settings.getByRole('button', { name: '使用偏好', exact: true }).click();
  await settings.getByRole('textbox', { name: /^隐藏规则/ }).fill('EXECUTE\n\n');
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
  await expect(rail(page).getByRole('button', { name: /Execute the pinned/ })).toHaveCount(0);
  await expect(note.getByRole('checkbox', { name: '显示已过滤的 1 个会话' })).not.toBeChecked();
  await note.getByRole('checkbox', { name: '显示已过滤的 1 个会话' }).check();
  await expect(rail(page).getByRole('button', { name: /Execute the pinned/ })).toBeVisible();
  await expect.poll(() => savedState(page)).toMatchObject({ sessionHideRules: ['EXECUTE'], showFilteredSessions: true });

  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  await settings.getByRole('button', { name: '使用偏好', exact: true }).click();
  await expect(settings.getByRole('textbox', { name: /^隐藏规则/ })).toHaveValue('EXECUTE');
  await expect(settings.getByRole('switch', { name: '显示已过滤的会话' })).toBeChecked();
  await settings.getByRole('switch', { name: '显示已过滤的会话' }).uncheck();
  const days = settings.getByLabel('只显示最近 N 天');
  await expect(days).toHaveValue('15');
  await days.fill('400');
  await expect(settings.getByRole('alert')).toHaveText('请填写 0–365 的整数天数。');
  await days.fill('0');
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
  await expect(rail(page).getByRole('button', { name: '未知会话', exact: false })).toBeVisible();
  await expect(rail(page).getByRole('button', { name: /Execute the pinned/ })).toHaveCount(0);
  await expect(note).toHaveText('显示已过滤的 1 个会话');
  await expect.poll(() => savedState(page)).toMatchObject({ sessionHideRules: ['EXECUTE'], showFilteredSessions: false, sessionRecentDays: 0 });
});

test('the version popover shows the workstation only; the desktop client updates itself from its app menu', async ({ page }) => {
  const trigger = page.locator('summary[aria-label="Polyforge 版本"]');
  const panel = page.getByRole('region', { name: '当前版本', exact: true });
  await expect(trigger).toHaveText('Polyforgev0.3.0');
  await trigger.click();
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('region', { name: 'Client App 版本', exact: true })).toHaveCount(0);
  await expect(panel.getByText(/Client App|自动更新/)).toHaveCount(0);
  await expect(panel.locator('.pf-version-body')).toHaveText('工作站版本 · 未知');
  await expect(panel.getByRole('link', { name: '查看发布', exact: true }))
    .toHaveAttribute('href', 'https://github.com/silgrid/polyforge/releases');
});
