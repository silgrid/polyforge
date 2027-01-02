// carries: apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/NewSession.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/app-shell.css, packages/ui/src/workspace/WorkspaceAdd.tsx, packages/ui/src/workspace/workspace-add.css, packages/ui/src/kit/session-filter.ts, packages/contract/src/wire/client/workspace-wire.ts, packages/ui/src/session/pane-layout.ts, packages/ui/src/kit/shell-preferences.ts, packages/ui/src/kit/client-state.ts, packages/ui/src/kit/pull-refresh.ts, apps/brand/icon-small.svg, apps/desktop/src/renderer/ThemeMenu.tsx, packages/ui/src/session/list/index.ts, apps/desktop/src/renderer/ticket-chat.tsx, packages/ui/src/session/PanePicker.tsx, packages/ui/src/session/pane-picker.ts, packages/ui/src/kit/session-opening.*, packages/ui/src/models/model-label.ts, apps/desktop/src/renderer/refresh-check.ts, apps/desktop/src/renderer/useHostConnection.ts, packages/ui/src/session/model/session-groups.ts, packages/ui/src/workitem/work-items-view.css, packages/ui/src/memory/memory-view.css, packages/ui/src/workitem/dashboard/dashboard.css, packages/ui/src/workflow/page/workflow-view.css
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { presetAgents } from './agents-fixture.ts';
import { button as finger, expectFinger, missed } from './finger-target.ts';
import { plainSession } from './new-session.ts';
import { signIn } from './page-fixture.ts';
import { settingsPage } from './settings-nav.ts';
import { chooseTheme } from './theme-mist-fixture.ts';
import { expectBrandMark } from './brand-mark.ts';
import { fontSize, fontWeight, px, screens } from './screens.ts';
import { postedId, permissionView } from './permission-views.ts';
import { pane as runPane, toQueue } from './run-world.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const selected = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const composer = (page: Page) => selected(page).getByRole('textbox', { name: '消息', exact: true });
const topJobs = (page: Page) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '运行中的工作流', exact: true });
const jobsPanel = (page: Page) => page.getByRole('complementary', { name: '运行中的工作流', exact: true });
const tool = (page: Page, name: string) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name, exact: true });
const project = (page: Page, dir: string) => rail(page).getByTitle(dir, { exact: true });

async function split(page: Page) {
  await selected(page).locator('summary[aria-label="窗格布局"]').click();
  await selected(page).getByRole('button', { name: '上下分屏', exact: true }).click();
}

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
test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack' } })).ok()).toBe(true);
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
  await workNav.click();
  await expect(workNav).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('navigation', { name: '面包屑' })).toHaveCount(0);
  await expect(workPage.getByRole('heading', { level: 1, name: '工单', exact: true })).toBeAttached();
  await expect(workPage).toBeVisible();
  await expect(page.getByRole('region', { name: '会话分屏区域' })).toHaveCount(0);
  await expect(jobsPanel(page)).toBeHidden();
  const fullWidth = (await page.locator('.shell-main').boundingBox())!.width;
  expect((await workPage.boundingBox())!.width).toBeCloseTo(fullWidth, 0);

  await topJobs(page).click();
  await expect(topJobs(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(jobsPanel(page).getByRole('heading', { level: 2, name: /^运行中的工作流/ })).toBeVisible();
  await expect(workNav).toHaveAttribute('aria-current', 'page');
  await expect(workPage).toBeVisible();
  await topJobs(page).click();
  await expect(jobsPanel(page)).toBeHidden();
  expect((await workPage.boundingBox())!.width).toBeCloseTo(fullWidth, 0);

  await memoryNav.click();
  await expect(memoryNav).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('main', { name: '工作', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '记忆', exact: true })).toBeFocused();
  await workNav.click();
  await expect(memoryNav).not.toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('main', { name: '工作', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('navigation', { name: '工作分类' }).getByRole('button', { name: '工单', exact: true })).toBeFocused();
  await expect(workPage.getByRole('button', { name: '返回会话' })).toHaveCount(0);
  const claudeRow = rail(page).getByRole('button', { name: 'Claude 历史', exact: false });
  await claudeRow.click();
  await expect(claudeRow).toBeFocused();
  await expect(workPage).toHaveCount(0);
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-claude');
  await expect(composer(page)).toHaveValue('另一个窗格的草稿');
  await expect(page.locator('.conversation-pane[data-session="seed-pi"]').getByRole('textbox', { name: '消息', exact: true }))
    .toHaveValue('返回会话后的草稿');
});

test('五个页面内容一样宽: 1800px in a 2560 window, the full pane at 1440, the same edges on each', async ({ page }) => {
  await signIn(page);
  const pages = [['工单入口', '.work-content:not(.wf-content)'], ['记忆', '.memory-content'], ['大盘', '.board'], ['工作流', '.wf-content'], ['智能体', '.agents-content']];
  for (const width of [2560, 1440]) {
    await page.setViewportSize({ width, height: 980 });
    const pane = (await page.locator('.shell-main').boundingBox())!;
    const content = Math.min(1800, pane.width);
    const x = pane.x + (pane.width - content) / 2;
    for (const [name, selector] of pages) {
      await rail(page).getByRole('button', { name, exact: true }).click();
      await expect(page.locator(selector)).toBeVisible();
      const box = (await page.locator(selector).boundingBox())!;
      expect({ name, x: box.x, width: box.width }).toEqual({ name, x, width: content });
    }
  }
});

test('Shell toolbar opens and closes the terminal panel for the active workstation transport', async ({ page }) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  const term = rail(page).locator('.shell-rail-footer').getByRole('button', { name: '终端', exact: true });
  const shell = page.getByRole('complementary', { name: '终端', exact: true });
  await term.click();
  await expect(term).toHaveAttribute('aria-expanded', 'true');
  await expect(shell).toBeVisible();
  await expect(shell.getByRole('tab', { name: /^终端 1/ })).toHaveAttribute('title', / · 工作空间根目录 · 运行中$/);
  await shell.locator('summary[aria-label="新建终端的位置"]').click();
  await expect(shell.getByRole('menuitem', { name: '在会话目录新建终端', exact: true })).toHaveAttribute('title', '/fixture/work');
  await shell.getByRole('button', { name: '收起终端（进程继续运行）', exact: true }).click();
  await expect(term).toHaveAttribute('aria-expanded', 'false');
  await expect(shell).toBeHidden();
});

test('the host, pane, rail and terminal menus close on Esc (focus back on the button) and when the focus leaves', async ({ page }) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await rail(page).locator('.shell-rail-footer').getByRole('button', { name: '终端', exact: true }).click();
  const shell = page.getByRole('complementary', { name: '终端', exact: true });
  await expect(shell.getByRole('tab', { name: /^终端 1/ })).toBeVisible();
  await expect(shell.locator('.xterm-helper-textarea')).toBeFocused();
  const menus = {
    host: page.locator('details.shell-station-menu'),
    pane: selected(page).locator('details.pane-layout-menu'),
    rail: rail(page).locator('details.shell-group-menu').filter({ has: page.locator('summary[aria-label="work 工作空间菜单"]') }),
    terminal: shell.locator('details.workspace-shell-menu'),
  };
  for (const [name, menu] of Object.entries(menus)) {
    const summary = menu.locator('summary');
    const open = async () => {
      if (name === 'rail') await rail(page).locator('.shell-directory-head').filter({ has: page.locator('summary[aria-label="work 工作空间菜单"]') }).hover();
      await summary.click();
    };
    await open();
    await expect(menu, name).toHaveAttribute('open', '');
    await page.keyboard.press('Escape');
    await expect(menu, name).not.toHaveAttribute('open');
    await expect(summary, name).toBeFocused();
    await open();
    await expect(menu, name).toHaveAttribute('open', '');
    await selected(page).locator('.session-thread').click({ position: { x: 40, y: 40 } });
    await expect(menu, name).not.toHaveAttribute('open');
  }
});

test('the sidebar\'s top block ends where the session tab bar ends, at the default and a larger interface font', async ({ page }, testInfo) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  const bottom = async (selector: string) => { const box = (await page.locator(selector).first().boundingBox())!; return box.y + box.height; };
  for (const step of ['default', 'larger'] as const) {
    if (step === 'larger') {
      await page.evaluate(() => {
        const root = document.documentElement;
        root.style.setProperty('--pf-ui-scale', String(Number(getComputedStyle(root).getPropertyValue('--pf-ui-scale') || 1) + 1 / 12));
      });
    }
    const brand = await bottom('.shell-brand');
    const tabs = await bottom('.conversation-pane[data-selected="true"] .pane-tabbar');
    expect(Math.abs(brand - tabs), step).toBeLessThanOrEqual(1);
    await page.screenshot({ path: testInfo.outputPath(`rail-top-${step}.png`), clip: { x: 0, y: 0, width: 760, height: 160 } });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await expect(rail(page)).toBeVisible();
  expect(Math.abs(await bottom('.shell-brand') - await bottom('.conversation-pane[data-selected="true"] .pane-tabbar'))).toBeLessThanOrEqual(1);
  await page.screenshot({ path: testInfo.outputPath('rail-top-390.png'), clip: { x: 0, y: 0, width: 390, height: 160 } });
});

test('sidebar plus and 普通会话 open a tab in the selected pane, once on a double click, and preserve navigation ownership', async ({ page }) => {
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
  const generalAdd = rail(page).getByRole('button', { name: '新建对话', exact: true });
  const projectRows = rail(page).locator('.shell-directory').filter({
    has: page.getByRole('button', { name: '在 work 新建会话', exact: true }),
  });
  const generalRows = rail(page).locator('.shell-general-rows');

  await expect(projectAdd).toBeEnabled();
  await projectAdd.click();
  await page.getByRole('menuitem', { name: /^普通会话/ }).evaluate(button => {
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
  await expect(projectRows.getByRole('button', { name: 'Pi 历史 Pi', exact: true })).toBeVisible();
  await expect(projectRows.getByRole('button', { name: '新会话 Pi', exact: true })).toHaveCount(0);
  await expect(page.locator('.conversation-pane').first()).toHaveAttribute('data-session', 'seed-pi');

  await plainSession(generalAdd);
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-2');
  await expect(composer(page)).toBeFocused();
  await expect(dialog).toHaveCount(0);
  await expect(generalRows).toHaveText('暂无对话');
  await expect(selected(page).getByRole('tab', { name: '新会话', exact: true }).first()).toBeVisible();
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
  expect(await savedState(page)).not.toHaveProperty('generalSessions');
  await expect.poll(async () => JSON.stringify((await savedState(page)).paneLayout)).toContain('"active":"fixture-2"');
  await page.reload();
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
  await expect.poll(async () => JSON.stringify((await savedState(page)).paneLayout)).toContain('"active":"seed-claude"');
  expect(await browserStorage(page)).toEqual({ local: [], session: [] });

  await page.route(/\/api\/sessions$/, async route => {
    const response = await route.fetch();
    const body = await response.json() as { sessions: { id: string }[] };
    await route.fulfill({ response, json: { ...body, sessions: body.sessions.filter(row => row.id !== 'seed-claude') } });
  });
  await page.reload();
  const panes = page.locator('.conversation-pane');
  await expect(panes).toHaveCount(2);
  await expect(panes.first()).toHaveAttribute('data-session', 'seed-pi');
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-unknown');
  await expect(selected(page).getByRole('tab')).toHaveText(['未知会话']);
});

test('an empty page keeps the tabs another page saved, and closing the last tab is still saved', async ({ page, request }) => {
  const stateRead = page.waitForResponse(read => read.request().method() === 'GET' && new URL(read.url()).pathname === '/api/client-state');
  await signIn(page);
  const read = await stateRead;
  expect(read.ok()).toBe(true);
  expect((await read.json() as { state: object }).state).not.toHaveProperty('paneLayout');
  const layouts: unknown[] = [];
  page.on('request', sent => {
    if (sent.method() !== 'PATCH' || new URL(sent.url()).pathname !== '/api/client-state') return;
    const patch = sent.postDataJSON() as Record<string, unknown>;
    if ('paneLayout' in patch) layouts.push(patch.paneLayout);
  });
  const savedTabs = async () => JSON.stringify((await savedState(page)).paneLayout);

  const other = await page.context().newPage();
  await signIn(other);
  await rail(other).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await expect.poll(savedTabs).toContain('"tabs":["seed-pi"]');

  expect((await request.post('/__fixture/row', { data: { id: 'seed-pi', name: '改过名的会话' } })).ok()).toBe(true);
  await expect(rail(page).getByRole('button', { name: '改过名的会话', exact: false })).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(1_000);
  expect(layouts).toEqual([]);
  expect(await savedTabs()).toContain('"tabs":["seed-pi"]');

  await page.reload();
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-pi');
  await selected(page).getByRole('button', { name: '关闭 改过名的会话', exact: true }).click();
  await expect.poll(savedTabs).toContain('"tabs":[]');
});

test('a reload with an unsent draft asks first: staying keeps the draft, an emptied box reloads unasked', async ({ page }) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  // Typed by hand: the browser asks only on a page the user acted on.
  await composer(page).click();
  await page.keyboard.type('没发出的一句');
  const asked: string[] = [];
  page.on('dialog', dialog => { asked.push(dialog.type()); void dialog.dismiss(); });
  await page.reload({ timeout: 3000 }).catch(() => undefined);
  expect(asked).toEqual(['beforeunload']);
  await expect(composer(page)).toHaveValue('没发出的一句');

  await composer(page).click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Delete');
  await expect(composer(page)).toHaveValue('');
  await page.reload();
  await expect(composer(page)).toBeVisible();
  expect(asked).toHaveLength(1);
});

test.describe(`on a ${screens[0].name}`, () => {
  const [screen] = screens;
  test.use({ deviceScaleFactor: screen.deviceScaleFactor });
  test('general preferences persist and reach the conversation, the panes and the navigation', async ({ page }) => {
    await signIn(page);
    await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
    const root = page.locator('html');
    const fontSize = () => root.evaluate(node => node.style.getPropertyValue('--pf-chat-font-size'));
    const send = page.locator('.conversation-pane[data-session="seed-pi"]').getByRole('button', { name: '发送', exact: true });
    const splits = page.getByRole('region', { name: '会话分屏区域' });
    const overflows = () => splits.evaluate(node => node.scrollWidth > node.clientWidth + 1);
    const row = rail(page).getByRole('button', { name: 'Pi 历史', exact: false });
    await selected(page).locator('summary[aria-label="窗格布局"]').click();
    await selected(page).getByRole('button', { name: '左右分屏', exact: true }).click();
    await expect.poll(overflows).toBe(true);
    await expect(root).toHaveAttribute('data-chat-width', 'tiled');
    expect(await fontSize()).toBe('14px');
    await expect(send).toHaveAttribute('aria-keyshortcuts', 'Enter');
    expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(28);

    await rail(page).getByRole('button', { name: '设置', exact: true }).click();
    const settings = page.getByRole('dialog', { name: '设置', exact: true });
    await settings.getByRole('slider', { name: '对话字号' }).fill('18');
    await settings.getByRole('group', { name: /^会话宽度/ }).getByRole('radio', { name: '窄', exact: true }).check();
    await settings.getByRole('textbox', { name: '窗格最小宽度' }).fill('1980');
    await settings.getByRole('textbox', { name: '窗格最小宽度' }).press('Enter');
    await settings.getByRole('switch', { name: '紧凑列表' }).check();
    await settings.getByRole('button', { name: '使用偏好', exact: true }).click();
    await settings.getByRole('group', { name: '发送', exact: true }).getByRole('radio', { name: 'Ctrl / ⌘ + Enter', exact: true }).check();
    await expect(settings.getByRole('switch', { name: '接收权限与工单问题提醒' })).toHaveCount(0);
    await expect(settings.getByRole('navigation', { name: '设置分类' }).getByRole('group')).toHaveCount(5);
    await settings.getByRole('button', { name: '关闭设置', exact: true }).click();

    const expectApplied = async () => {
      await expect(root).toHaveAttribute('data-chat-width', 'narrow');
      expect(await fontSize()).toBe('18px');
      await expect(send).toHaveAttribute('aria-keyshortcuts', 'Control+Enter Meta+Enter');
      await expect.poll(overflows).toBe(true);
      expect(await page.locator('.conversation-pane').evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().width))))
        .toEqual([1980, 1980]);
      await expect(page.locator('.app-shell')).toHaveAttribute('data-compact', 'true');
      const height = (await row.boundingBox())!.height;
      expect(height).toBeGreaterThanOrEqual(36);
      expect(height).toBeLessThanOrEqual(38 * screen.scale);
    };
    await expectApplied();
    await expect.poll(() => savedState(page)).toMatchObject({
      chatFontSize: '18', chatContentWidth: 'narrow', chatSendKey: 'modifier', paneMinWidth: '1980', compact: true,
    });
    await page.reload();
    await expectApplied();
  });
});

test('the chat font size slider steps by keyboard, sizes the conversation as it moves, persists, and resets to 14', async ({ page }) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  const body = selected(page).locator('.session-message[data-role="assistant"] .session-message-body').first();
  const bodySize = () => body.evaluate(element => getComputedStyle(element).fontSize);
  await expect.poll(bodySize).toBe('14px');

  const openSettings = () => rail(page).getByRole('button', { name: '设置', exact: true }).click();
  await openSettings();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  const slider = settings.getByRole('slider', { name: '对话字号' });
  const shown = slider.locator('xpath=following-sibling::output[1]');
  const reset = settings.getByRole('button', { name: '重置对话字号', exact: true });
  await expect(slider).toHaveValue('14');
  await expect(slider).toHaveAttribute('min', '12');
  await expect(slider).toHaveAttribute('max', '24');
  await expect(slider).toHaveAttribute('step', '1');
  await expect(slider).toHaveAttribute('aria-valuetext', '14 px');
  await expect(shown).toHaveText('14 px');
  await expect(reset).toBeDisabled();

  await slider.focus();
  await page.keyboard.press('Home');
  await expect(slider).toHaveValue('12');
  await expect(shown).toHaveText('12 px');
  await expect(slider).toHaveAttribute('aria-valuetext', '12 px');
  await expect.poll(bodySize).toBe('12px');
  const mark = slider.locator('xpath=..').locator('.pf-inline-status');
  await expect(mark).toHaveCount(0);
  const at12 = (await slider.boundingBox())!.x;
  await page.keyboard.press('End');
  await expect(shown).toHaveText('24 px');
  await expect.poll(bodySize).toBe('24px');
  await expect(mark).toHaveCount(0);
  expect((await slider.boundingBox())!.x).toBe(at12);
  await page.keyboard.press('ArrowLeft');
  await expect(slider).toHaveValue('23');
  await expect(shown).toHaveText('23 px');
  for (let step = 0; step < 7; step += 1) await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowRight');
  await expect(slider).toHaveValue('17');
  await expect.poll(bodySize).toBe('17px');
  await expect(reset).toBeEnabled();
  await expect.poll(async () => (await savedState(page)).chatFontSize).toBe('17');

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('style', /--pf-chat-font-size: 17px/);
  await expect.poll(bodySize).toBe('17px');
  await expect(slider).toHaveValue('17');
  await expect(shown).toHaveText('17 px');
  await reset.click();
  await expect(slider).toHaveValue('14');
  await expect(shown).toHaveText('14 px');
  await expect(reset).toBeDisabled();
  await expect.poll(bodySize).toBe('14px');
  await expect.poll(async () => (await savedState(page)).chatFontSize).toBe('14');

  const width = settings.getByRole('textbox', { name: '窗格最小宽度' });
  await expect(width).toHaveValue('640');
  for (const value of ['590', '1990', '645']) {
    await width.fill(value);
    await width.press('Enter');
    await expect(settings.getByRole('alert')).toHaveText('请填写 600–1980 的整十数。');
  }
  await width.fill('600');
  await width.press('Enter');
  await expect.poll(async () => (await savedState(page)).paneMinWidth).toBe('600');
});

test('the UI font size scales the interface text but not the conversation, and each kind of screen keeps its own', async ({ page, browser, baseURL }) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  const type = (locator: Locator) => locator.evaluate(element => `${getComputedStyle(element).fontSize} ${getComputedStyle(element).fontWeight}`);
  const title = (at: Page) => rail(at).locator('.shell-session-title').first();
  const meta = rail(page).locator('.shell-session-meta').first();
  const body = (at: Page) => at.locator('.conversation-pane .session-message[data-role="assistant"] .session-message-body').first();
  await expect.poll(() => type(title(page))).toBe('13px 400');
  await expect.poll(() => type(meta)).toBe('11.9167px 400');
  await expect.poll(() => type(body(page))).toBe('14px 400');

  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  const slider = settings.getByRole('slider', { name: '界面字号' });
  const reset = settings.getByRole('button', { name: '重置界面字号', exact: true });
  await expect(slider).toHaveValue('13');
  await expect(slider).toHaveAttribute('min', '11');
  await expect(slider).toHaveAttribute('max', '18');
  await expect(slider).toHaveAttribute('step', '1');
  await expect(reset).toBeDisabled();
  await slider.focus();
  for (let step = 0; step < 2; step += 1) await page.keyboard.press('ArrowRight');
  await expect(slider).toHaveValue('15');
  await expect.poll(() => type(title(page))).toBe('15px 400');
  await expect.poll(() => type(meta)).toBe('13.75px 400');
  await expect.poll(() => type(body(page))).toBe('14px 400');
  await expect.poll(() => savedState(page)).toMatchObject({ uiFontSizeStandard: '15' });
  expect((await savedState(page)).uiFontSizeHighDpi).toBeUndefined();

  // Chromium's emulated device scale alone does not re-evaluate media queries: nudge the height and back.
  const cdp = await page.context().newCDPSession(page);
  const screen = async (deviceScaleFactor: number) => {
    for (const height of [979, 980]) await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height, deviceScaleFactor, mobile: false });
  };
  await screen(2);
  await expect(slider).toHaveValue('12');
  await expect.poll(() => type(title(page))).toBe('12px 500');
  await expect.poll(() => type(meta)).toBe('11px 400');
  await slider.press('Home');
  await expect(slider).toHaveValue('11');
  await expect.poll(() => type(title(page))).toBe('11px 500');
  await expect.poll(() => savedState(page)).toMatchObject({ uiFontSizeStandard: '15', uiFontSizeHighDpi: '11' });
  await screen(1);
  await expect(slider).toHaveValue('15');
  await expect.poll(() => type(title(page))).toBe('15px 400');

  for (const [deviceScaleFactor, expected] of [[2, '11px 500'], [1, '15px 400']] as const) {
    const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 980 }, deviceScaleFactor });
    try {
      const next = await context.newPage();
      await signIn(next, { ready: false });
      await expect.poll(() => type(title(next))).toBe(expected);
      await expect.poll(() => type(body(next))).toBe('14px 400');
    } finally {
      await context.close();
    }
  }

  await reset.click();
  await expect(slider).toHaveValue('13');
  await expect(reset).toBeDisabled();
  await expect.poll(() => type(title(page))).toBe('13px 400');
  await expect.poll(() => savedState(page)).toMatchObject({ uiFontSizeStandard: '13', uiFontSizeHighDpi: '11' });
});

test('a fresh browser profile gets the preferences, panels and panes back from the workstation after signing in', async ({ page, browser, baseURL }) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await split(page);
  await rail(page).getByRole('button', { name: 'Claude 历史', exact: false }).click();
  await chooseTheme(page, '深色');
  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await settings.getByRole('slider', { name: '对话字号' }).fill('18');
  await settings.getByRole('switch', { name: '紧凑列表' }).check();
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
  await page.getByRole('separator', { name: '调整会话导航宽度', exact: true }).press('End');
  await tool(page, '团队消息').click();
  await expect.poll(() => savedState(page)).toMatchObject({
    theme: 'dark', chatFontSize: '18', compact: true, leftSidebarWidth: 340, conversationPanel: 'messages',
  });
  await expect.poll(async () => JSON.stringify((await savedState(page)).paneLayout)).toContain('"active":"seed-claude"');
  expect(await browserStorage(page)).toEqual({ local: [], session: [] });

  const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 980 } });
  try {
    const next = await context.newPage();
    await next.goto('/');
    const shell = next.locator('.app-shell');
    const root = next.locator('html');
    await expect(root).toHaveAttribute('data-theme', 'light');
    await signIn(next, { ready: false });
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

test('the jobs tool counts running work items; the top bar has no breadcrumb', async ({ page, request }) => {
  await signIn(page);
  await expect(page.getByRole('navigation', { name: '面包屑' })).toHaveCount(0);
  await expect(tool(page, '运行中的工作流').locator('.shell-tool-count')).toHaveText('1');
  await expect(tool(page, '运行中的工作流')).toHaveAccessibleDescription('1 个运行中');
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await expect(page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: /刷新会话|主机设置/ })).toHaveCount(0);
  const stationMenu = page.locator('.shell-station-menu summary');
  await stationMenu.click();
  await expect(page.locator('.shell-station-popover').getByRole('button')).toHaveText([/^127\.0\.0\.1:\d+/]);
  await page.locator('.shell-station-popover').getByRole('button', { name: /^127\.0\.0\.1:\d+/ }).click();
  await expect(page.locator('.shell-station-popover')).toBeHidden();
  await expect(stationMenu).toBeFocused();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const list = rail(page).getByLabel('会话列表', { exact: true });
  await list.hover();
  await page.mouse.wheel(0, 30);
  await page.waitForTimeout(500);
  await expect(tool(page, '运行中的工作流').locator('.shell-tool-count')).toHaveText('1');
  await page.mouse.wheel(0, -120);
  await expect(tool(page, '运行中的工作流').locator('.shell-tool-count')).toHaveCount(0);
  await rail(page).getByRole('button', { name: '工单入口', exact: true }).click();
  await expect(page.getByRole('main', { name: '工作', exact: true })).toBeVisible();
});

test('without a workspace the sidebar says so in one line under 智能体, which stays folded while it is empty and opened says how to begin', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { workspaces: { list: [] } } })).ok()).toBe(true);
  await signIn(page);
  await expect(rail(page).getByRole('region', { name: '工作空间', exact: true })).toHaveText('智能体智能体的会话都在这里0暂无工作空间');
  await agentsToggle(page).click();
  await expect(agentsGroup(page)).toHaveText('智能体智能体的会话都在这里0还没有智能体的会话。点工作空间的加号就能开一个。');
  await expect(rail(page).getByText('暂无会话')).toHaveCount(0);
});

test('side panels take focus, close with Esc, keep a choice per page, and make covered panes inert', async ({ page }) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  const queue = page.getByRole('complementary', { name: '工单队列', exact: true });
  const team = page.getByRole('complementary', { name: '团队消息', exact: true });
  await expect(jobsPanel(page)).toBeVisible();
  await tool(page, '工单队列').click();
  await expect(queue.getByRole('button', { name: '关闭工单队列', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(queue).toBeHidden();
  await expect(tool(page, '工单队列')).toBeFocused();
  await tool(page, '工单队列').click();
  await composer(page).click();
  await page.keyboard.press('Escape');
  await expect(queue).toBeVisible();

  const workNav = rail(page).getByRole('button', { name: '工单入口', exact: true });
  await workNav.click();
  await expect(queue).toBeHidden();
  await tool(page, '团队消息').click();
  await expect(team).toBeVisible();
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await expect(queue).toBeVisible();
  await expect(team).toBeHidden();
  await workNav.click();
  await expect(team).toBeVisible();
  await rail(page).getByRole('button', { name: '记忆', exact: true }).click();
  await expect(queue).toBeVisible();

  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await page.setViewportSize({ width: 900, height: 900 });
  const center = page.locator('.shell-center');
  await expect(queue).toBeVisible();
  await expect(center).not.toHaveAttribute('inert');
  await composer(page).focus();
  await page.keyboard.press('Escape');
  await expect(queue).toBeVisible();

  await page.getByRole('separator', { name: '调整会话导航宽度', exact: true }).press('End');
  await page.setViewportSize({ width: 780, height: 900 });
  await expect(center).toHaveAttribute('inert', '');
  await page.keyboard.press('Escape');
  await expect(queue).toBeHidden();
  await expect(center).not.toHaveAttribute('inert', '');
});

test('Esc that ends an input method composition in a panel text box keeps the panel open', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack', butler: true } })).ok()).toBe(true);
  await signIn(page);
  await jobsPanel(page).getByRole('button', { name: /polyforge#473/ }).click();
  const reply = jobsPanel(page).getByRole('region', { name: '启动智能体对话' }).getByRole('textbox', { name: '消息' });
  await reply.fill('选第二个方案');
  // Chromium reports isComposing; some input methods only send keyCode 229.
  for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
    await reply.dispatchEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init });
    await page.evaluate(() => new Promise(requestAnimationFrame));
    await expect(jobsPanel(page)).toBeVisible();
    await expect(topJobs(page)).toHaveAttribute('aria-expanded', 'true');
  }
  await expect(reply).toHaveValue('选第二个方案');
  await jobsPanel(page).getByRole('button', { name: /^审查，/ }).click();
  const step = page.locator('dialog.step-flyout');
  await expect(step).toBeVisible();
  await reply.press('Escape');
  await expect(step).toHaveCount(0);
  await expect(jobsPanel(page)).toBeVisible();
  await jobsPanel(page).getByRole('button', { name: /polyforge#473/ }).press('Escape');
  await expect(jobsPanel(page)).toBeHidden();
});

test('workspace groups expand one at a time, follow the opened session, and the single pane adds a new session', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { workspaces: { list: [
    { path: '/fixture/work', name: 'work', bindings: [] }, { path: '/fixture/alpha', name: 'alpha', bindings: [] },
  ] } } })).ok()).toBe(true);
  await signIn(page);
  await expect(project(page, '/fixture/work')).toHaveAttribute('aria-expanded', 'true');
  await expect(project(page, '/fixture/alpha')).toHaveAttribute('aria-expanded', 'false');
  await expect(rail(page).locator('.shell-general-group').getByText('暂无对话', { exact: true })).toBeVisible();
  await plainSession(rail(page).getByRole('button', { name: '在 alpha 新建会话', exact: true }));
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
  await expect(rail(page).locator('.shell-directory-toggle[aria-expanded="true"]')).toHaveText(['对话']);
});

test('工作空间 folds every workspace group at once, as 对话 folds its rows; a search or a workspace session unfolds it', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: {
    sessions: [{ id: 'general-1', name: '根目录闲聊', cwd: '/fixture' }],
  } })).ok()).toBe(true);
  await signIn(page);
  const spaces = rail(page).getByRole('button', { name: '工作空间', exact: true });
  const general = rail(page).getByRole('button', { name: '对话', exact: true });
  const groups = rail(page).getByRole('region', { name: '工作空间', exact: true });
  const generalRow = rail(page).locator('.shell-general-rows').getByRole('button', { name: '根目录闲聊 Pi', exact: true });
  await expect(spaces).toHaveAttribute('aria-expanded', 'true');
  await expect(project(page, '/fixture/work')).toBeVisible();

  await spaces.click();
  await expect(spaces).toHaveAttribute('aria-expanded', 'false');
  await expect(groups).toHaveCount(0);
  await expect(project(page, '/fixture/work')).toHaveCount(0);
  await expect(rail(page).getByRole('button', { name: '添加工作空间', exact: true })).toBeVisible();
  await expect(generalRow).toBeVisible();
  await general.click();
  await expect(general).toHaveAttribute('aria-expanded', 'false');
  await expect(generalRow).toHaveCount(0);
  await expect(spaces).toHaveAttribute('aria-expanded', 'false');
  await spaces.click();
  await expect(spaces).toHaveAttribute('aria-expanded', 'true');
  await expect(project(page, '/fixture/work')).toBeVisible();
  await expect(general).toHaveAttribute('aria-expanded', 'false');

  await spaces.click();
  await expect(groups).toHaveCount(0);
  const filterToggle = rail(page).getByRole('button', { name: '筛选会话', exact: true });
  await filterToggle.click();
  await rail(page).getByRole('textbox', { name: '筛选会话', exact: true }).fill('Pi 历史');
  await expect(spaces).toHaveAttribute('aria-expanded', 'true');
  await rail(page).getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  await filterToggle.click();
  await expect(rail(page).getByRole('textbox', { name: '筛选会话', exact: true })).toHaveCount(0);
  await expect(spaces).toHaveAttribute('aria-expanded', 'true');
  await expect(project(page, '/fixture/work')).toBeVisible();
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
  await expect(spaces.locator('.shell-directory-toggle')).toHaveText(['智能体智能体的会话都在这里0', /^work.*default·polyforge default·sandbox.*3$/, /^alpha.*未配置项目.*0$/]);
  await expect(project(page, '/fixture/work')).toHaveAttribute('aria-expanded', 'true');
  await expect(spaces.getByRole('button', { name: 'Pi 历史', exact: false })).toBeVisible();
  await expect(rail(page).locator('.shell-general-rows').getByRole('button', { name: '根目录闲聊 Pi', exact: true })).toBeVisible();
  const loose = rail(page).getByRole('region', { name: '未初始化目录', exact: true });
  await expect(loose.locator('.shell-directory-toggle')).toHaveText(['tmp1']);
  await expect(loose.getByRole('button', { name: /在 .* 新建会话/ })).toHaveCount(0);
  await project(page, '/fixture/scratch/tmp').click();
  await expect(loose.getByRole('button', { name: '临时目录会话 Pi', exact: true })).toBeVisible();

  await expect(loose.getByRole('button', { name: '将 /fixture/scratch/tmp 添加为工作空间', exact: true })).toBeVisible();
});

test('a workspace header shows its folder, its name over its projects, and its count and 「+」 on the right; its rows and 对话 rows hang one indent off their header\'s first icon', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: {
    sessions: [{ id: 'general-1', name: '根目录闲聊', cwd: '/fixture' }],
  } })).ok()).toBe(true);
  await signIn(page);
  const box = async (locator: Locator) => (await locator.boundingBox())!;
  const workHead = project(page, '/fixture/work');
  const generalHead = rail(page).getByRole('button', { name: '对话', exact: true });
  const workRow = rail(page).getByRole('button', { name: 'Pi 历史 Pi', exact: true });
  const generalRow = rail(page).locator('.shell-general-rows').getByRole('button', { name: '根目录闲聊 Pi', exact: true });

  const indent = async (head: Locator, row: Locator) => {
    const left = (await box(head.locator('svg').first())).x;
    const guide = await row.evaluate(node => {
      const rows = node.closest('.shell-directory-rows')!;
      const style = getComputedStyle(rows);
      return { x: rows.getBoundingClientRect().left, width: style.borderInlineStartWidth,
        style: style.borderInlineStartStyle, color: style.borderInlineStartColor };
    });
    const icon = (await box(row.locator('.shell-session-mark svg'))).x;
    expect(guide).toMatchObject({ width: '1px', style: 'solid' });
    expect(guide.color).not.toBe('rgba(0, 0, 0, 0)');
    expect(guide.x).toBeGreaterThan(left);
    expect(guide.x).toBeLessThan(icon);
    return { guide: guide.x - left, color: guide.color, icon: icon - left, title: (await box(row.locator('.shell-session-title'))).x - left };
  };
  const work = await indent(workHead, workRow);
  const general = await indent(generalHead, generalRow);
  expect(work.icon).toBeGreaterThan(0);
  expect(general.color).toBe(work.color);
  for (const edge of ['guide', 'icon', 'title'] as const) expect(Math.abs(general[edge] - work[edge])).toBeLessThanOrEqual(1);

  const icons = workHead.locator('svg');
  await expect(icons).toHaveCount(1);
  const name = workHead.locator('.shell-workspace-name');
  const tags = workHead.locator('.shell-workspace-tags');
  await expect(name).toHaveText('work');
  await expect(tags).toHaveText('未配置项目');
  const [folder, nameBox, tagsBox] = await Promise.all([box(icons.nth(0)), box(name), box(tags)]);
  expect(nameBox.x).toBeGreaterThanOrEqual(folder.x + folder.width);
  expect(Math.abs(tagsBox.x - nameBox.x)).toBeLessThanOrEqual(1);
  expect(tagsBox.y).toBeGreaterThanOrEqual(nameBox.y + nameBox.height - 1);
  const style = (locator: Locator) => locator.evaluate(node => ({ weight: Number(getComputedStyle(node).fontWeight),
    size: parseFloat(getComputedStyle(node).fontSize), color: getComputedStyle(node).color }));
  const [header, title] = await Promise.all([style(name), style(workRow.locator('.shell-session-title'))]);
  expect(header.weight).toBeGreaterThan(title.weight);
  expect(header.size).toBeGreaterThan(title.size);
  expect(header.color).toBe(title.color);

  const count = workHead.locator('.shell-group-count');
  await expect(count).toHaveText('3');
  const countBox = await box(count);
  const workPlus = await box(rail(page).getByRole('button', { name: '在 work 新建会话', exact: true }));
  const generalPlus = await box(rail(page).getByRole('button', { name: '新建对话', exact: true }));
  expect(countBox.x).toBeGreaterThanOrEqual(nameBox.x + nameBox.width);
  expect(countBox.x + countBox.width).toBeLessThanOrEqual(workPlus.x);
  expect(Math.abs(workPlus.x + workPlus.width - (generalPlus.x + generalPlus.width))).toBeLessThanOrEqual(1);
  await workHead.hover();
  await expect(count).toBeHidden();
  const summary = rail(page).locator('summary[aria-label="work 工作空间菜单"]');
  const menu = await box(summary);
  expect(menu.x).toBeLessThanOrEqual(countBox.x);
  expect(menu.x + menu.width).toBeGreaterThanOrEqual(countBox.x + countBox.width);
  expect(menu.x + menu.width).toBeLessThanOrEqual(workPlus.x);
  const toggle = await box(workHead);
  expect(menu.x).toBeGreaterThanOrEqual(toggle.x + toggle.width);
  await page.mouse.move(1000, 700);
  await expect(count).toBeVisible();
  await workHead.focus();
  await page.keyboard.press('Tab');
  await expect(summary).toBeFocused();
  await expect(count).toBeHidden();
  expect(Math.abs((await box(summary)).x - menu.x)).toBeLessThan(1);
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

  await expect(rail(page).getByRole('button', { name: '在 alpha 新建会话', exact: true })).toBeVisible();
  await rail(page).getByRole('button', { name: '未知会话', exact: false }).click();
  await plus().click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-1');
  await expect(project(page, '/fixture/work')).toHaveAttribute('aria-expanded', 'true');
  await project(page, '/fixture/scratch/tmp').click();
  await rail(page).getByRole('button', { name: '临时目录会话 Pi', exact: true }).click();
  await plus().click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-2');
  await expect(rail(page).locator('.shell-general-rows')).toHaveText('暂无对话');
  await plus().click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-3');
  await plainSession(rail(page).getByRole('button', { name: '在 alpha 新建会话', exact: true }));
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-4');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(requests).toEqual([
    { type: 'ensure_session', cwd: '/fixture/work', harness: 'pi' },
    { type: 'ensure_session', cwd: '/fixture', harness: 'pi' },
    { type: 'ensure_session', cwd: '/fixture', harness: 'pi' },
    { type: 'ensure_session', cwd: '/fixture/alpha', harness: 'pi' },
  ]);
});

test('a session made before the workspaces are read keeps its group open once they are', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { workspaces: { list: [{ path: '/fixture/alpha', name: 'alpha', bindings: [] },
    { path: '/fixture/work', name: 'work', bindings: [] }] } } })).ok()).toBe(true);
  const read = Promise.withResolvers<void>();
  await page.route('**/api/workspaces', async route => { await read.promise; await route.fallback(); });
  await signIn(page);
  await rail(page).getByRole('button', { name: '未知会话', exact: false }).click();
  await selected(page).getByRole('button', { name: '新建标签', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-1');
  read.resolve();
  await expect(rail(page).getByRole('button', { name: '在 alpha 新建会话', exact: true })).toBeVisible();
  await expect(project(page, '/fixture/work')).toHaveAttribute('aria-expanded', 'true');
  await composer(page).fill('第一句话');
  await selected(page).getByRole('button', { name: '发送', exact: true }).click();
  await expect(rail(page).getByRole('button', { name: '第一句话 Pi', exact: true })).toHaveAttribute('aria-current', 'true');
});

test('before its first message a new tab switches Harness in the composer, deletes the left session, and the first message uses it', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [] }] },
    harnesses: { pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' },
      antigravity: { state: 'ready', version: '1.6.1' } } } })).ok()).toBe(true);
  await signIn(page);
  const requests: unknown[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/agent/new') requests.push(request.postDataJSON()); });
  const chip = selected(page).getByRole('button', { name: '选择 Harness', exact: true });
  const tabs = selected(page).getByRole('tab');
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await expect(selected(page).getByRole('button', { name: '选择模型', exact: true })).toBeVisible();
  await expect(chip).toHaveText('pi');

  await plainSession(rail(page).getByRole('button', { name: '在 work 新建会话', exact: true }));
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-1');
  await expect(tabs).toHaveText(['Pi 历史', '新会话']);
  await expect(chip).toHaveText('pi');
  await expect(chip).toHaveAttribute('title', '选择 Harness，当前为 pi');
  await composer(page).fill('先写好的草稿');
  await chip.click();
  const menu = page.getByRole('listbox', { name: '选择 Harness', exact: true });
  await expect(menu.getByRole('option')).toHaveCount(4);
  await expect(menu.getByRole('option', { name: 'antigravity', exact: true })).toBeVisible();
  await expect(menu.getByRole('option', { name: 'pi', exact: true })).toHaveAttribute('aria-selected', 'true');
  await menu.getByRole('option', { name: 'Claude Code', exact: true }).click();

  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-2');
  await expect(tabs).toHaveCount(2);
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(chip).toHaveText('Claude Code');
  await expect(composer(page)).toHaveValue('先写好的草稿');
  await expect(composer(page)).toHaveAttribute('placeholder', '/ 命令，@ 会话、智能体或文件');
  await expect(rail(page).getByRole('button', { name: /^新会话 / })).toHaveCount(0);
  const deletes = async () => (await trace(page)).filter(row => row.method === 'DELETE').map(row => row.pathname);
  await expect.poll(deletes).toEqual(['/api/sessions/fixture-1']);

  await chip.click();
  await page.getByRole('option', { name: 'pi', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-3');
  await expect(chip).toHaveText('pi');
  await chip.click();
  await page.getByRole('option', { name: 'Claude Code', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-4');
  await expect(composer(page)).toHaveValue('先写好的草稿');
  await chip.click();
  await page.getByRole('option', { name: 'antigravity', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-5');
  await expect(chip).toHaveText('antigravity');
  await expect(composer(page)).toHaveValue('先写好的草稿');
  await chip.click();
  await page.getByRole('option', { name: 'Claude Code', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-6');
  await expect(composer(page)).toHaveValue('先写好的草稿');
  await expect.poll(deletes).toEqual(['/api/sessions/fixture-1', '/api/sessions/fixture-2', '/api/sessions/fixture-3',
    '/api/sessions/fixture-4', '/api/sessions/fixture-5']);
  await expect(rail(page).getByRole('button', { name: /^新会话 / })).toHaveCount(0);
  await expect(page.locator('.desktop-toast')).toHaveCount(0);
  expect(requests).toEqual([
    { type: 'ensure_session', cwd: '/fixture/work', harness: 'pi' },
    { type: 'ensure_session', cwd: '/fixture/work', harness: 'claude', replaces: 'fixture-1' },
    { type: 'ensure_session', cwd: '/fixture/work', harness: 'pi', replaces: 'fixture-2' },
    { type: 'ensure_session', cwd: '/fixture/work', harness: 'claude', replaces: 'fixture-3' },
    { type: 'ensure_session', cwd: '/fixture/work', harness: 'antigravity', replaces: 'fixture-4' },
    { type: 'ensure_session', cwd: '/fixture/work', harness: 'claude', replaces: 'fixture-5' },
  ]);

  await selected(page).getByRole('button', { name: '发送', exact: true }).click();
  await expect(selected(page).locator('[data-streaming]')).toBeVisible();
  await expect(chip).toHaveText('Claude Code');
  await expect(chip).toBeDisabled();
  expect((await trace(page)).filter(row => row.type === 'prompt').map(row => row.pathname)).toEqual(['/api/agent/fixture-6']);
  expect((await page.request.post('/__fixture/release', { data: { id: 'fixture-6' } })).ok()).toBe(true);
  await expect(rail(page).getByRole('button', { name: '先写好的草稿 Claude Code', exact: true })).toBeVisible();

  await split(page);
  await selected(page).getByRole('button', { name: '选择会话', exact: true }).click();
  await plainSession(page.getByRole('dialog', { name: '在当前窗格打开会话' }).getByRole('button', { name: '新建会话', exact: true }));
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-7');
  await expect(page.locator('.conversation-pane')).toHaveCount(2);
  expect(requests.at(-1)).toEqual({ type: 'ensure_session', cwd: '/fixture', harness: 'pi' });
});

test('a real Antigravity App session switches back, picks a strength model and permission, sends, reports usage, reconfigures when idle, and offers no fork/edit', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { harnesses: {
    pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' },
    antigravity: { state: 'ready', version: '1.6.1' } },
    workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [] }] } } })).ok()).toBe(true);
  let requested: Record<string, unknown> = {};
  let running = false;
  const changes: unknown[] = [];
  const prompts: unknown[] = [];
  await page.route('**/api/agent/fixture-4', route => {
    const body = route.request().postDataJSON() as Record<string, unknown> | null;
    if (body?.type === 'get_harness_options' || body?.type === 'set_harness_options') {
      if (body.type === 'set_harness_options') { changes.push(body.change); requested = { ...requested, ...(body.change as object) }; }
      const catalog = { models: [{ id: 'gemini-4-neon-low', name: 'Gemini 4 Neon Low' },
        { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon High' }] };
      return route.fulfill({ json: { requested, runtime: running ? requested : {}, locked: running,
        ...(body.catalog ? { catalog } : {}) } });
    }
    if (body?.type === 'prompt') {
      if (body.streamingBehavior) {
        return route.fulfill({ status: 409, json: { error: 'The session cannot accept a message during this turn.',
          accepted: false, reason: 'steer-unsupported' } });
      }
      prompts.push(body.message);
      running = true;
      return route.continue();
    }
    return route.continue();
  });
  let permissions = permissionView({ harness: 'antigravity', requested: 'ask', active: 'ask' });
  await page.route('**/api/sessions/fixture-4/permissions', route => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      const id = postedId(body);
      permissions = permissionView({ harness: 'antigravity', requested: id, active: id });
    }
    return route.fulfill({ json: permissions });
  });
  await signIn(page);
  const chip = selected(page).getByRole('button', { name: '选择 Harness', exact: true });
  await plainSession(rail(page).getByRole('button', { name: '在 work 新建会话', exact: true }));
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-1');
  await chip.click();
  await page.getByRole('option', { name: 'antigravity', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-2');
  await expect(chip).toHaveText('antigravity');
  await chip.click();
  await page.getByRole('option', { name: 'pi', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-3');
  await chip.click();
  await page.getByRole('option', { name: 'antigravity', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-4');
  await expect(composer(page)).toBeEnabled();
  const modelChip = selected(page).getByRole('button', { name: '选择模型', exact: true });
  await modelChip.click();
  await page.getByRole('option', { name: /Gemini 4 Neon Low/ }).click();
  await expect(modelChip).toHaveText('Gemini 4 Neon Low');
  await expect(selected(page).getByRole('button', { name: '选择 Effort', exact: true })).toHaveCount(0);
  const permissionChip = selected(page).getByRole('button', { name: /^会话权限，/ });
  await expect(permissionChip).toBeEnabled();
  await permissionChip.click();
  await page.getByRole('menuitemradio', { name: /^防误操作/ }).click();
  await expect(permissionChip).toHaveAccessibleName(/防误操作/);
  await composer(page).fill('AGY 首轮');
  await selected(page).getByRole('button', { name: '发送', exact: true }).click();
  await expect(selected(page).locator('[data-streaming]')).toContainText('流式');
  expect((await request.post('/__fixture/emit', { data: { id: 'fixture-4',
    event: { type: 'context_usage', usedTokens: 1200, contextWindow: 100000 } } })).ok()).toBe(true);
  await composer(page).fill('轮后发送');
  await selected(page).getByRole('button', { name: '引导', exact: true }).click();
  await expect(selected(page).getByRole('region', { name: '待发送', exact: true }).getByRole('listitem')
    .filter({ hasText: '轮后发送' })).toHaveAttribute('data-state', 'held');
  running = false;
  expect((await request.post('/__fixture/release', { data: { id: 'fixture-4' } })).ok()).toBe(true);
  await expect.poll(() => prompts).toEqual(['AGY 首轮', '轮后发送']);
  await expect(selected(page).locator('.session-context-meter')).toContainText('1,200 / 100,000');
  running = false;
  expect((await request.post('/__fixture/release', { data: { id: 'fixture-4' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await expect(modelChip).toBeEnabled();
  await modelChip.click();
  await page.getByRole('option', { name: /Gemini 4 Neon High/ }).click();
  await expect(modelChip).toHaveText('Gemini 4 Neon High');
  expect(changes).toEqual([{ model: { id: 'gemini-4-neon-low' } }, { model: { id: 'gemini-4-neon-high' } }]);
  await expect(selected(page).getByRole('button', { name: '从此处编辑', exact: true })).toHaveCount(0);
  await expect(selected(page).getByRole('button', { name: '新会话', exact: true })).toHaveCount(0);
});

test('a refused delete of the left session keeps the new one, keeps the old one out of the list and only says so in a toast', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { deleteRefusals: 2,
    workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [] }] } } })).ok()).toBe(true);
  await signIn(page);
  const chip = selected(page).getByRole('button', { name: '选择 Harness', exact: true });
  await plainSession(rail(page).getByRole('button', { name: '在 work 新建会话', exact: true }));
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-1');
  await composer(page).fill('草稿');
  await chip.click();
  await page.getByRole('option', { name: 'Claude Code', exact: true }).click();
  await expect(page.locator('.desktop-toast')).toHaveText('空会话删除失败：会话正在运行，不能删除。');
  await expect(page.locator('.desktop-toast')).toHaveAttribute('role', 'status');
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-2');
  await expect(selected(page).getByRole('tab')).toHaveCount(1);
  await expect(chip).toHaveText('Claude Code');
  await expect(composer(page)).toHaveValue('草稿');
  await chip.click();
  await page.getByRole('option', { name: 'pi', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-3');
  await expect(page.locator('.desktop-toast')).toHaveText('空会话删除失败：会话正在运行，不能删除。');
  await page.waitForResponse(response => new URL(response.url()).pathname === '/api/sessions');
  await expect(rail(page).getByRole('button', { name: /^新会话 / })).toHaveCount(0);
  await expect(composer(page)).toHaveValue('草稿');
  await selected(page).getByRole('button', { name: '发送', exact: true }).click();
  await expect(selected(page).locator('[data-streaming]')).toBeVisible();
  expect((await trace(page)).filter(row => row.type === 'prompt').map(row => row.pathname)).toEqual(['/api/agent/fixture-3']);
});

test('the workspace menu opens Settings at its rows (Q6): 重命名 at the name, 重新初始化 at 维护, 停用 at the 启用 switch; nothing is written', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { workspaces: { list: [
    { path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] },
    { path: '/fixture/alpha', name: 'alpha', bindings: [] },
  ] } } })).ok()).toBe(true);
  await signIn(page);
  const writes: string[] = [];
  page.on('request', item => { if (item.method() !== 'GET' && new URL(item.url()).pathname.startsWith('/api/workspaces')) writes.push(item.url()); });
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  const detail = settingsPage(page);
  const menu = async (name: string, item: string) => {
    const summary = rail(page).locator(`summary[aria-label="${name} 工作空间菜单"]`);
    await rail(page).locator('.shell-directory-head').filter({ has: page.locator(`summary[aria-label="${name} 工作空间菜单"]`) }).hover();
    await summary.click();
    await rail(page).getByRole('menu', { name: `${name} 工作空间菜单` }).getByRole('menuitem', { name: item, exact: true }).click();
  };
  for (const [item, target] of [['重命名', detail.getByRole('textbox', { name: '名称', exact: true })],
    ['停用', detail.getByRole('switch', { name: '启用' })]] as const) {
    await menu('alpha', item);
    await expect(detail.getByRole('heading', { name: 'alpha', exact: true })).toBeVisible();
    await expect(target).toBeFocused();
    await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
  }
  await menu('work', '重新初始化');
  await expect(detail.getByRole('heading', { name: 'work', exact: true })).toBeVisible();
  await expect(detail.getByRole('tab', { name: '维护', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(detail.getByRole('button', { name: '重建', exact: true })).toBeInViewport();
  await expect(page.getByRole('dialog', { name: /重命名工作空间|重新初始化工作空间|停用工作空间/ })).toHaveCount(0);
  expect(writes).toEqual([]);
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
  await expect(note).toHaveText('1 个会话早于 15 天未列出');

  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await settings.getByRole('button', { name: '使用偏好', exact: true }).click();
  const add = settings.getByRole('button', { name: '添加隐藏规则', exact: true });
  const word = settings.getByRole('textbox', { name: '关键词', exact: true });
  await add.click();
  await word.press('Enter');
  await expect(settings.getByRole('alert')).toHaveText('填关键词');
  await word.fill('EXECUTE');
  await settings.getByRole('button', { name: '添加', exact: true }).click();
  await expect(settings.getByText('隐藏含「EXECUTE」的会话', { exact: true })).toBeVisible();
  await expect(add).toBeFocused();
  await add.click();
  await word.fill('EXECUTE');
  await word.press('Enter');
  await expect(settings.getByRole('alert')).toHaveText('已有这条规则，或规则已满');
  await settings.getByRole('button', { name: '取消', exact: true }).click();
  await expect(word).toHaveCount(0);
  await expect(add).toBeFocused();
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
  await expect(rail(page).getByRole('button', { name: /Execute the pinned/ })).toHaveCount(0);
  await expect(note.getByRole('checkbox', { name: '显示已过滤的 1 个会话' })).not.toBeChecked();
  await note.getByRole('checkbox', { name: '显示已过滤的 1 个会话' }).check();
  await expect(rail(page).getByRole('button', { name: /Execute the pinned/ })).toBeVisible();
  await expect.poll(() => savedState(page)).toMatchObject({ sessionHideRules: ['EXECUTE'], showFilteredSessions: true });

  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  await settings.getByRole('button', { name: '使用偏好', exact: true }).click();
  await expect(settings.getByText('隐藏含「EXECUTE」的会话', { exact: true })).toBeVisible();
  await expect(settings.getByRole('switch', { name: '显示已隐藏的会话' })).toBeChecked();
  await settings.getByRole('switch', { name: '显示已隐藏的会话' }).uncheck();
  const days = settings.getByRole('textbox', { name: '只显示最近几天', exact: true });
  await expect(days).toHaveValue('15');
  await days.fill('400');
  await days.press('Enter');
  await expect(settings.getByRole('alert')).toHaveText('请填写 0–365 的整数天数。');
  await expect(days).toHaveAttribute('aria-invalid', 'true');
  await days.press('Escape');
  await expect(settings).toBeVisible();
  await expect(days).toHaveValue('15');
  await expect(settings.getByRole('alert')).toHaveCount(0);
  await days.fill('3');
  await settings.getByRole('switch', { name: '显示已隐藏的会话' }).focus();
  await expect(days).toHaveValue('15');
  await days.fill('0');
  await days.press('Enter');
  await expect(days).toHaveValue('');
  await expect(days).toHaveAttribute('placeholder', '不限');
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
  await expect(rail(page).getByRole('button', { name: '未知会话', exact: false })).toBeVisible();
  await expect(rail(page).getByRole('button', { name: /Execute the pinned/ })).toHaveCount(0);
  await expect(note).toHaveText('显示已过滤的 1 个会话');
  await expect.poll(() => savedState(page)).toMatchObject({ sessionHideRules: ['EXECUTE'], showFilteredSessions: false, sessionRecentDays: 0 });
  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  await settings.getByRole('button', { name: '使用偏好', exact: true }).click();
  await settings.getByRole('button', { name: '删除规则 EXECUTE', exact: true }).click();
  await expect.poll(() => savedState(page)).toMatchObject({ sessionHideRules: [] });
});

test('已注销的工作空间 sits at the foot of the session list and folds as 工作空间 does, the fold kept over a reload; the aged note is one short line', async ({ page, request }) => {
  const day = 24 * 60 * 60 * 1000;
  expect((await request.post('/__fixture/reset', { data: {
    sessions: [{ id: 'gone-1', name: '旧空间里的会话', cwd: '/fixture/gone', modified: Date.now() - day }],
    modified: { 'seed-unknown': Date.now() - 40 * day },
    workspaces: { deleted: [{ path: '/fixture/gone', name: 'gone' }] },
  } })).ok()).toBe(true);
  await signIn(page);
  const list = rail(page).locator('.shell-session-list');
  const gone = rail(page).getByRole('region', { name: '已移除的工作空间', exact: true });
  const fold = gone.getByRole('button', { name: '已移除的工作空间', exact: true });
  const group = gone.getByRole('button', { name: /^gone/ });
  const note = rail(page).locator('.shell-filter-note');
  await expect(note).toHaveText('1 个会话早于 15 天未列出');
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  await expect(group).toBeVisible();

  const bottomOf = async (locator: Locator) => { const value = (await locator.boundingBox())!; return value.y + value.height; };
  const atFoot = async () => {
    const listBox = (await list.boundingBox())!;
    const general = await bottomOf(rail(page).locator('.shell-general-group'));
    const section = (await gone.boundingBox())!;
    expect(section.y, 'a gap above the section').toBeGreaterThan(general + 40);
    expect(section.y + section.height).toBeLessThanOrEqual((await note.boundingBox())!.y + 1);
    expect(Math.abs(await bottomOf(note) - (listBox.y + listBox.height)), 'the note on the list\'s last line').toBeLessThanOrEqual(1);
  };
  await atFoot();

  const spaces = rail(page).getByRole('button', { name: '工作空间', exact: true });
  const look = (locator: Locator) => locator.evaluate(node => {
    const style = getComputedStyle(node);
    return { className: node.className, size: style.fontSize, weight: style.fontWeight, color: style.color,
      icon: node.querySelector('svg')?.innerHTML };
  });
  expect(await look(fold)).toEqual(await look(spaces));
  await fold.click();
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await expect(group).toHaveCount(0);
  await atFoot();
  await spaces.click();
  await expect(spaces).toHaveAttribute('aria-expanded', 'false');
  expect(await look(fold)).toEqual(await look(spaces));
  await spaces.click();

  await expect.poll(async () => (await savedState(page)).deletedWorkspacesFolded).toBe(true);
  await page.reload();
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await expect(group).toHaveCount(0);
  await rail(page).getByRole('button', { name: '筛选会话', exact: true }).click();
  await rail(page).getByRole('textbox', { name: '筛选会话', exact: true }).fill('旧空间');
  await expect(gone.getByRole('button', { name: /^旧空间里的会话/ })).toBeVisible();
  await rail(page).getByRole('button', { name: '筛选会话', exact: true }).click();
  await expect(group).toHaveCount(0);

  await fold.click();
  await expect(group).toBeVisible();
  await expect.poll(async () => (await savedState(page)).deletedWorkspacesFolded).toBe(false);
  await page.reload();
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  await expect(group).toBeVisible();
  await atFoot();
});

test('the brand names the connected host\'s version and opens its version popover under it (as Settings → 主机 does)', async ({ page }, info) => {
  await page.route('**/api/version', route => route.fulfill({ json: { version: '0.3.0-dev.18', minClient: '0.3.0-dev.1' } }));
  const brand = rail(page).locator('.shell-brand');
  await page.goto('/');
  await expect(brand).toHaveText('Polyforge');
  await expect(brand.locator('small, button, summary, a, [tabindex]')).toHaveCount(0);
  await brand.click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.pf-version')).toHaveCount(0);
  await signIn(page);
  await expect(brand.locator('small')).toHaveText('0.3.0-dev.18');
  await expect(brand).toHaveText('Polyforge0.3.0-dev.18');
  const trigger = brand.getByRole('button', { name: 'Bundle 版本 0.3.0-dev.18', exact: true });
  await expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
  await trigger.click();
  const panel = page.getByRole('dialog', { name: 'Polyforge', exact: true });
  const versionRow = (label: string) => panel.locator('.pf-version-row').filter({ hasText: label });
  await expect(versionRow('应用版本')).toHaveCount(0);
  await expect(versionRow('当前主机版本').locator('code')).toHaveText('0.3.0-dev.18');
  await expect(panel.getByRole('link', { name: '查看发布' })).toHaveCount(0);
  await expect(brand.locator('.shell-brand-news')).toHaveCount(0);
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  const button = (await trigger.boundingBox())!;
  const box = (await panel.boundingBox())!;
  expect(box.y - (button.y + button.height)).toBeGreaterThan(0);
  expect(box.y - (button.y + button.height)).toBeLessThan(10);
  expect(Math.abs(box.x - button.x)).toBeLessThan(1);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await page.screenshot({ path: info.outputPath('brand-version.png') });
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

test('the brand shows the app icon beside the name, centred on it, signed out and in, at 1280 and 1440', async ({ page }, info) => {
  await page.route('**/api/version', route => route.fulfill({ json: { version: '0.3.0-dev.18', minClient: '0.3.0-dev.1' } }));
  const brand = rail(page).locator('.shell-brand');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await expectBrandMark(brand);
  await signIn(page);
  await expect(brand.locator('small')).toHaveText('0.3.0-dev.18');
  for (const width of [1280, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    await expectBrandMark(brand);
    await page.screenshot({ path: info.outputPath(`brand-${width}.png`), clip: { x: 0, y: 0, width: 360, height: 140 } });
  }
});

for (const screen of screens) test.describe(`on a ${screen.name}`, () => {
  test.use({ deviceScaleFactor: screen.deviceScaleFactor });
  test('the sidebar takes the design\'s type: 550 links, regular session rows, 12px/700 section titles, a plain count and 11px time lines', async ({ page, request }) => {
    expect((await request.post('/__fixture/reset', { data: { sessions: [{ id: 'general-1', name: '根目录闲聊', cwd: '/fixture' }] } })).ok()).toBe(true);
    await signIn(page);
    const type = (locator: Locator) => locator.evaluate(node => {
      const style = getComputedStyle(node);
      return { size: style.fontSize, weight: style.fontWeight, background: style.backgroundColor };
    });
    const row = rail(page).getByRole('button', { name: 'Pi 历史 Pi', exact: true });
    for (const item of [rail(page).getByRole('button', { name: '工单入口' }), rail(page).getByRole('button', { name: '设置', exact: true })]) {
      expect(await type(item)).toMatchObject({ size: fontSize(screen, 12), weight: fontWeight(screen, 550, 12) });
    }
    expect(await type(row)).toMatchObject({ size: fontSize(screen, 12), weight: '400' });
    const spaces = rail(page).getByRole('button', { name: '工作空间', exact: true });
    const general = rail(page).getByRole('button', { name: '对话', exact: true });
    for (const item of [spaces, general]) expect(await type(item)).toMatchObject({ size: fontSize(screen, 12), weight: fontWeight(screen, 700, 12) });
    const color = (locator: Locator) => locator.evaluate(node => getComputedStyle(node).color);
    const workNav = rail(page).getByRole('button', { name: '工单入口' });
    await expect(workNav).not.toHaveAttribute('aria-current', 'page');
    expect(await color(spaces)).toBe(await color(workNav));
    expect(await color(general)).toBe(await color(spaces));
    const left = async (locator: Locator) => (await locator.boundingBox())!.x;
    for (const part of ['svg', 'span']) {
      expect(Math.abs(await left(spaces.locator(part)) - await left(general.locator(part)))).toBeLessThanOrEqual(1);
    }
    expect(await type(row.locator('small'))).toMatchObject({ size: fontSize(screen, 11), weight: '400' });
    const head = project(page, '/fixture/work');
    const count = head.locator('.shell-group-count');
    expect(await type(count)).toEqual({ size: fontSize(screen, 10), weight: (await type(head)).weight, background: 'rgba(0, 0, 0, 0)' });
    expect(await rail(page).evaluate(node => getComputedStyle(node).lineHeight)).toBe(px(screen, 21.7));
  });
});

test('a desktop window at a phone\'s width keeps the desktop: the tab bar, the theme menu and the workspace ⋯', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await expect(page.locator('.app-shell')).not.toHaveAttribute('data-phone');
  await expect(page.getByRole('button', { name: /^主题：/ })).toBeVisible();
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await expect(rail(page).locator('summary[aria-label="work 工作空间菜单"]')).toHaveCount(1);
  await rail(page).getByTitle('Pi 历史', { exact: true }).click();
  await expect(selected(page).getByRole('tablist', { name: '会话标签' })).toBeVisible();
  await expect(page.locator('.shell-station-dot')).toBeHidden();
});

const ticket = { wi: 'wi_636', slug: 'polyforge#636', profile: 'default', project: 'polyforge', workspace: '/fixture/site' };
const words = '用聊票技能和我聊 polyforge#636：先用三句话说清这张工单要做什么，再一起把没定的地方定下来。';
const chatDialog = (page: Page) => page.getByRole('dialog', { name: '选择会话开聊' });

async function shot(page: Page, name: string) {
  if (!process.env.TICKET_CHAT_SHOTS) return;
  if (page.viewportSize()!.width > 1000) await page.setViewportSize({ width: 1280, height: 800 });
  await page.screenshot({ path: `${process.env.TICKET_CHAT_SHOTS}/${name}-${page.viewportSize()!.width}.png` });
}

const draftOf = (over: Partial<typeof ticket> = {}) => ({ ...ticket, key: `wi:default:${over.wi ?? ticket.wi}`, goal: '队列页签', status: 'draft', group: 'queue', ...over });
const drafts = [draftOf(), ...['tools', 'fresh', 'gone'].map(project => draftOf({ wi: `wi_${project}`, slug: `${project}#1`, project }))];
async function startChat(page: Page, slug = ticket.slug) {
  await toQueue(page);
  await runPane(page).getByRole('button', { name: `开聊 ${slug}`, exact: true }).click();
  await expect(chatDialog(page)).toBeVisible();
}

const bind = (path: string, projects: string[], more = {}) =>
  ({ path, name: path.split('/').at(-1), bindings: projects.length ? [{ profile: 'default', projects }] : [], ...more });
const chatHost = (more = {}) => ({
  workspaces: { list: [bind('/fixture/work', ['polyforge', 'tools']), bind('/fixture/site', ['polyforge']), bind('/fixture/other', ['notes']),
    bind('/fixture/empty', ['fresh']), bind('/fixture/old', ['polyforge'], { disabled: true })] },
  sessions: [{ id: 'site', name: '站点会话', cwd: '/fixture/site' }, { id: 'other', name: '别的项目', cwd: '/fixture/other' },
    { id: 'archived', name: '归档的会话', cwd: '/fixture/work' }, { id: 'old', name: '停用的会话', cwd: '/fixture/old' },
    { id: 'outside', name: '目录外的会话', cwd: '/somewhere' }],
  archived: ['archived'], butler: { cards: drafts, analyses: [], rows: [] }, ...more,
});

async function recordCommands(page: Page, refuse?: string) {
  const sent: { id: string; type: string; change?: { model?: object; effort?: string } }[] = [];
  const requested = new Map<string, object>();
  await page.route(/\/api\/agent\/(?!new$)[^/]+$/, route => {
    const body = route.request().postDataJSON() as { type: string; change?: object } | null;
    if (!body) return route.continue();
    const id = new URL(route.request().url()).pathname.split('/').at(-1)!;
    sent.push({ id, type: body.type, ...(body.change && { change: body.change }) });
    if (body.type === 'set_harness_options') {
      if (refuse) return route.fulfill({ status: 409, json: { error: refuse, accepted: false } });
      requested.set(id, { ...requested.get(id), ...body.change });
    }
    if (!/_harness_options$/.test(body.type)) return route.continue();
    return route.fulfill({ json: { requested: requested.get(id) ?? {}, runtime: {}, locked: false,
      catalog: { models: [{ id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: ['low', 'high'] }] } } });
  });
  return sent;
}

const picks = (sent: { type: string; change?: object }[]) => sent.filter(item => item.type === 'set_harness_options').map(item => item.change);
const cursor = (page: Page) => composer(page).evaluate((box: HTMLTextAreaElement) => [box.selectionStart, box.selectionEnd]);
const chain = { harnesses: { pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' }, antigravity: { state: 'missing' } },
  settings: { cells: [], tiers: [{ id: 'default', candidates: ['antigravity:gemini', 'pi:gw/gone', 'claude:claude-opus-5-5:high', 'pi:gw/sol'] }],
    harnessCatalogs: { pi: [{ id: 'sol', name: 'Sol', provider: 'gw' }], claude: [{ id: 'claude-opus-5-5', name: 'Opus 5.5' }] } } };

test('a ticket\'s talk offers only its project\'s main sessions, and says why there is none', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: chatHost() })).ok()).toBe(true);
  await signIn(page);
  await startChat(page);
  const titles = chatDialog(page).locator('.pane-session-rows .shell-button strong');
  await expect(titles).toHaveCount(4);
  expect((await titles.allTextContents()).sort()).toEqual(['Claude 历史', 'Pi 历史', '未知会话', '站点会话']);
  expect((await chatDialog(page).boundingBox())!.width).toBeCloseTo(640, 0);
  await shot(page, 'choice');
  await page.keyboard.press('Escape');
  await expect(chatDialog(page)).toHaveCount(0);
  await startChat(page, 'tools#1');
  expect((await titles.allTextContents()).sort()).toEqual(['Claude 历史', 'Pi 历史', '未知会话']);
  await page.keyboard.press('Escape');
  await startChat(page, 'fresh#1');
  await expect(chatDialog(page).getByText('项目 fresh 的工作空间里还没有会话，可以新建一个。')).toBeVisible();
  await page.keyboard.press('Escape');
  await startChat(page, 'gone#1');
  await expect(chatDialog(page).getByText('项目 gone 尚未绑定到此主机在用的工作空间，暂无会话。')).toBeVisible();
});

test('a talk in an existing session goes after its draft, once, the cursor at its end, and nothing is sent', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: chatHost() })).ok()).toBe(true);
  const sent = await recordCommands(page);
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await composer(page).fill('还没发的话');
  await rail(page).getByRole('button', { name: '记忆', exact: true }).click();
  for (const _ of [1, 2]) {
    await startChat(page);
    await chatDialog(page).getByRole('button', { name: /Pi 历史/ }).click();
    await expect(chatDialog(page)).toHaveCount(0);
    await expect(selected(page)).toHaveAttribute('data-session', 'seed-pi');
    await expect(composer(page)).toHaveValue(`还没发的话\n\n${words}`);
    await expect(composer(page)).toBeFocused();
    expect(await cursor(page)).toEqual([words.length + 7, words.length + 7]);
  }
  await startChat(page);
  await chatDialog(page).getByRole('button', { name: /站点会话/ }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'site');
  await expect(composer(page)).toHaveValue(words);
  await expect(composer(page)).toBeFocused();
  await shot(page, 'filled');
  expect(sent.filter(item => item.type === 'prompt' || item.type === 'set_harness_options')).toEqual([]);
  expect((await trace(page)).filter(item => item.pathname === '/api/agent/new')).toEqual([]);
});

test('a new talk starts in the card\'s workspace on the first usable candidate of the host\'s default chain', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: chatHost(chain) })).ok()).toBe(true);
  const sent = await recordCommands(page);
  await signIn(page);
  const created: { cwd: string; harness: string }[] = [];
  page.on('request', item => { if (new URL(item.url()).pathname === '/api/agent/new') created.push(item.postDataJSON()); });
  await startChat(page);
  await chatDialog(page).getByRole('button', { name: '新建会话', exact: true }).click();
  await expect(composer(page)).toHaveValue(words);
  await expect(composer(page)).toBeFocused();
  expect(await cursor(page)).toEqual([words.length, words.length]);
  expect(created).toEqual([expect.objectContaining({ cwd: '/fixture/site', harness: 'claude' })]);
  await expect.poll(() => picks(sent)).toEqual([{ model: { id: 'claude-opus-5-5' } }, { effort: 'high' }]);
  await expect(selected(page).getByRole('button', { name: '选择模型', exact: true })).toHaveText(/^(?:Opus 5\.5|claude-opus-5-5)$/);
  expect(sent.filter(item => item.type === 'prompt')).toEqual([]);
});

test('a refused model keeps a new talk\'s session and its words; a ticket of an unbound workspace offers the project\'s own', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: chatHost({ ...chain,
    butler: { cards: [draftOf({ workspace: '/fixture/gone' })], analyses: [], rows: [] } }) })).ok()).toBe(true);
  const sent = await recordCommands(page, '主机的模型目录未报告此模型。');
  await signIn(page);
  await startChat(page);
  await chatDialog(page).getByRole('button', { name: '新建会话', exact: true }).click();
  const choices = chatDialog(page).getByRole('group', { name: '选择在哪个工作空间开会话' });
  await expect(choices.getByRole('button')).toHaveText(['work', 'site']);
  const created = page.waitForRequest(item => new URL(item.url()).pathname === '/api/agent/new');
  await choices.getByRole('button', { name: 'work', exact: true }).click();
  expect((await created).postDataJSON()).toMatchObject({ cwd: '/fixture/work', harness: 'claude' });
  await expect(page.getByText(/没能设置新会话的模型.*主机的模型目录未报告此模型。/)).toBeVisible();
  await expect(composer(page)).toHaveValue(words);
  expect(picks(sent)).toHaveLength(1);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  test('a ticket\'s talk closes the panel, then shows the session; every button is a finger\'s target', async ({ page, request }) => {
    expect((await request.post('/__fixture/reset', { data: chatHost(chain) })).ok()).toBe(true);
    await recordCommands(page);
    await signIn(page);
    for (const button of [/站点会话/, '新建会话'] as const) {
      await topJobs(page).click();
      await expect(jobsPanel(page)).toBeVisible();
      await startChat(page);
      expect(await missed(chatDialog(page))).toEqual([]);
      await expectFinger(chatDialog(page).getByRole('button', { name: '新建会话', exact: true }), finger);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
      await shot(page, 'choice');
      await chatDialog(page).getByRole('button', { name: button }).click();
      await expect(jobsPanel(page)).toBeHidden();
      await expect(composer(page)).toHaveValue(words);
      await expect(composer(page)).toBeFocused();
      await shot(page, 'filled');
    }
  });
});

const startMenu = (page: Page) => page.getByRole('menu', { name: '新建会话', exact: true });
const pick = (page: Page, name: string) => startMenu(page).getByRole('menuitem', { name: new RegExp(`^${name}`) }).click();
const agentsGroup = (page: Page) => rail(page).locator('.shell-workspace').filter({ hasText: '智能体的会话都在这里' });
const agentsToggle = (page: Page) => agentsGroup(page).locator('.shell-directory-toggle');
const agentRow = (page: Page, title: string) => agentsGroup(page).locator('.shell-session-item').filter({ hasText: title });

function newSessions(page: Page) {
  const requests: unknown[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/agent/new') requests.push(request.postDataJSON()); });
  return requests;
}

async function say(page: Page, id: string, text: string) {
  await expect(selected(page)).toHaveAttribute('data-session', id);
  await composer(page).fill(text);
  await selected(page).getByRole('button', { name: '发送', exact: true }).click();
  await expect(selected(page).locator('[data-streaming]')).toBeVisible();
  expect((await page.request.post('/__fixture/release', { data: { id } })).ok()).toBe(true);
}

test('the four ways to a new session open one menu; a session of an agent goes to 智能体 only, with its agent and workspace under its name', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { agents: [...presetAgents, { id: 'notes', name: '整理发布说明', note: '把这一版的改动写成大白话' }],
    workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [] }] } } })).ok()).toBe(true);
  const requests = newSessions(page);
  await signIn(page);
  await expect(agentsToggle(page)).toHaveText('智能体智能体的会话都在这里0');
  await expect(agentsGroup(page).getByRole('button')).toHaveCount(1);
  await expect(rail(page).locator('.shell-workspace').first()).toContainText('智能体的会话都在这里');
  await expect(project(page, '/fixture/work')).toHaveAttribute('aria-expanded', 'true');
  await expect(agentsToggle(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(project(page, '/fixture/work')).toContainText('3');

  await page.getByRole('main').getByRole('button', { name: '新建会话', exact: true }).click();
  await expect(startMenu(page).getByRole('menuitem').locator('strong')).toHaveText(['普通会话', '代码审查', '排查问题', '审方案', '写代码', '写文档', '整理发布说明', '管理智能体…']);
  await pick(page, '普通会话');
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-1');
  await expect(composer(page)).toBeFocused();

  const plus = rail(page).getByRole('button', { name: '在 work 新建会话', exact: true });
  await plus.click();
  await expect(startMenu(page)).toBeVisible();
  await plus.click();
  await expect(startMenu(page)).toHaveCount(0);
  await plus.click();
  await pick(page, '代码审查');
  await expect(startMenu(page)).toHaveCount(0);
  await say(page, 'fixture-2', '审查设置页');
  await expect(agentsToggle(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(agentsToggle(page)).toHaveAttribute('data-current', 'true');
  await expect(project(page, '/fixture/work')).toHaveAttribute('data-current', 'false');
  const reviewAgent = agentsGroup(page).locator('[data-rail-agent="review"]');
  await expect(reviewAgent).toBeVisible();
  await reviewAgent.click();
  const reviewPop = page.getByRole('dialog', { name: '代码审查的会话' });
  const review = reviewPop.locator('.shell-session-item').filter({ hasText: '审查设置页' });
  await expect(review.locator('.shell-session-meta')).toHaveText('work · 刚刚');
  await expect(review.locator('.shell-session-meta')).toHaveAttribute('title', '刚刚 · 2 条消息 · pi');
  await expect(review.locator('.shell-session-row')).toHaveAccessibleDescription('work · 刚刚 · 2 条消息 · pi');
  await page.keyboard.press('Escape');
  await expect(project(page, '/fixture/work')).toContainText('3');

  await rail(page).getByRole('button', { name: '工作空间', exact: true }).click();
  await expect(agentsGroup(page)).toHaveCount(0);
  await rail(page).getByRole('button', { name: '新建对话', exact: true }).click();
  await pick(page, '写文档');
  await say(page, 'fixture-3', '写上手说明');
  await agentsGroup(page).locator('[data-rail-agent="docs"]').click();
  const docsPop = page.getByRole('dialog', { name: '写文档的会话' });
  await expect(docsPop.locator('.shell-session-item').filter({ hasText: '写上手说明' }).locator('.shell-session-meta')).toHaveText('对话 · 刚刚');
  await page.keyboard.press('Escape');
  await expect(rail(page).locator('.shell-general-rows')).toHaveText('暂无对话');
  await expect(agentsToggle(page)).toContainText('2');

  await selected(page).getByRole('button', { name: '新建标签', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-4');
  await expect(startMenu(page)).toHaveCount(0);

  await split(page);
  await selected(page).getByRole('button', { name: '选择会话', exact: true }).click();
  const chooser = page.getByRole('dialog', { name: '在当前窗格打开会话' });
  await expect(chooser.getByRole('button', { name: /审查设置页/ }).locator('small')).toHaveText('代码审查 · work · Pi · 已在窗格 1 打开');
  await chooser.getByRole('button', { name: '新建会话', exact: true }).click();
  await expect(startMenu(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(startMenu(page)).toHaveCount(0);
  await expect(chooser).toBeVisible();
  await chooser.getByRole('button', { name: '新建会话', exact: true }).click();
  await pick(page, '整理发布说明');
  await pick(page, '不用工作空间');
  await expect(chooser).toHaveCount(0);
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-5');
  expect(requests).toEqual([
    { type: 'ensure_session', harness: 'pi', cwd: '/fixture' },
    { type: 'ensure_session', agent: 'review', cwd: '/fixture/work' },
    { type: 'ensure_session', agent: 'docs', cwd: '/fixture' },
    { type: 'ensure_session', harness: 'pi', cwd: '/fixture' },
    { type: 'ensure_session', agent: 'notes', cwd: '/fixture' },
  ]);

  await rail(page).getByRole('button', { name: '在 work 新建会话', exact: true }).click();
  await pick(page, '管理智能体');
  await expect(page.getByRole('main', { name: '智能体', exact: true })).toBeVisible();
  await expect(rail(page).getByRole('button', { name: '智能体', exact: true })).toHaveAttribute('aria-current', 'page');
});

test('the sessions on duty come first under 智能体, and fold away with the others', async ({ page, request }) => {
  const day = 86_400_000, now = Date.now(), watch = { agent: { id: 'watch', name: '代审' } };
  expect((await request.post('/__fixture/reset', { data: { empty: true, agents: [{ id: 'watch', name: '代审', onDuty: true }],
    clientState: { sessionHideRules: ['EXECUTE'] },
    workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [] }, { path: '/fixture/site', name: 'site', bindings: [] }] },
    sessions: [{ id: 'duty-work', name: '审登录页', cwd: '/fixture/work', ...watch }, { id: 'duty-site', name: 'EXECUTE 审首页', cwd: '/fixture/site', ...watch },
      { id: 'review', name: '审一次', cwd: '/fixture/work', agent: { id: 'review', name: '代码审查' } }, { id: 'plain', name: '普通闲聊', cwd: '/fixture/work' }],
    lastMessageAt: { 'duty-work': now - 40 * day, 'duty-site': now - 30 * day }, modified: { 'duty-work': now - 40 * day, 'duty-site': now - 30 * day } } })).ok()).toBe(true);
  await signIn(page);
  const agentNames = agentsGroup(page).locator('.rail-agent-name');
  const work = project(page, '/fixture/work'), plain = rail(page).getByRole('button', { name: /^普通闲聊/ });
  const watchBtn = agentsGroup(page).locator('[data-rail-agent="watch"]');
  const watchPop = page.getByRole('dialog', { name: '代审的会话' });
  const listed = ['EXECUTE 审首页', '审登录页'];
  await expect(agentNames).toHaveText(['代审', '代码审查']);
  await expect(agentsGroup(page).getByRole('separator')).toHaveCount(1);
  await expect(agentsToggle(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(agentsToggle(page)).toContainText('2');
  await expect(work).toHaveAttribute('aria-expanded', 'true');
  await expect(watchBtn.locator('.pf-tag')).toHaveText('值守');

  await watchBtn.click();
  await expect(watchPop.locator('.shell-session-title')).toHaveText(listed);
  const dutyItem = watchPop.locator('.shell-session-item').filter({ hasText: '审登录页' });
  await expect(dutyItem.locator('.pf-tag')).toHaveCount(0);
  await expect(dutyItem.locator('.shell-session-meta')).toContainText('work');
  await dutyItem.locator('.shell-session-row').click();
  await say(page, 'duty-work', '再看一遍');
  await watchBtn.click();
  await expect(dutyItem.locator('.shell-session-meta')).toHaveAttribute('title', /^刚刚 · 3 条消息/, { timeout: 15_000 });
  await expect(watchPop.locator('.shell-session-title')).toHaveText(listed);
  await page.keyboard.press('Escape');
  await expect(work).toHaveAttribute('aria-expanded', 'true');
  await expect(plain).toBeVisible();
  await page.reload();
  await expect(selected(page)).toHaveAttribute('data-session', 'duty-work');
  await expect(agentNames).toHaveText(['代审', '代码审查']);
  await expect(work).toHaveAttribute('aria-expanded', 'true');

  await watchBtn.click();
  await dutyItem.hover();
  await watchPop.locator('summary[aria-label="审登录页 会话菜单"]').click();
  await expect(watchPop.getByRole('menuitem')).toHaveText(['重命名', '重新加载插件和 MCP', '归档', '删除']);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await agentsToggle(page).click();
  await expect(agentsGroup(page)).toHaveText('智能体智能体的会话都在这里2');
  await expect(agentsToggle(page)).toHaveAttribute('data-current', 'true');
  await expect(plain).toBeVisible();
  await expect.poll(async () => (await savedState(page)).agentsFolded).toBe(true);
  await page.reload();
  await expect(agentsToggle(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(agentNames).toHaveCount(0);
  await agentsToggle(page).click();
  await expect(agentNames).toHaveText(['代审', '代码审查']);
  await expect.poll(async () => (await savedState(page)).agentsFolded).toBe(false);

  const outer = rail(page).getByRole('button', { name: '工作空间', exact: true });
  await outer.click();
  await expect(agentNames).toHaveCount(0);
  await outer.click();
  await expect(agentNames).toHaveText(['代审', '代码审查']);

  for (const [disabled, left] of [[true, listed.slice(1)], [false, listed]] as const) {
    expect((await page.request.patch('/api/workspaces', { headers: { origin: new URL(page.url()).origin }, data: { path: '/fixture/site', disabled } })).ok()).toBe(true);
    await page.reload();
    await watchBtn.click();
    await expect(watchPop.locator('.shell-session-title')).toHaveText([...left]);
    await page.keyboard.press('Escape');
  }
});

test('智能体 and the workspaces fold on their own, also around a search', async ({ page, request }) => {
  const agent = { id: 'watch', name: '代审' };
  expect((await request.post('/__fixture/reset', { data: { empty: true, agents: [{ ...agent, onDuty: true }],
    workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [] }, { path: '/fixture/site', name: 'site', bindings: [] }] },
    sessions: [{ id: 'duty', name: '审登录页', cwd: '/fixture/work', agent }, { id: 'one', name: '普通闲聊', cwd: '/fixture/work' },
      { id: 'two', name: '看首页', cwd: '/fixture/site' }] } })).ok()).toBe(true);
  await signIn(page);
  const work = project(page, '/fixture/work'), site = project(page, '/fixture/site');
  const open = async (agents: boolean, first: boolean, second: boolean) => {
    for (const [toggle, on] of [[agentsToggle(page), agents], [work, first], [site, second]] as const) await expect(toggle).toHaveAttribute('aria-expanded', String(on));
  };
  await open(true, true, false);
  await site.click();
  await open(true, false, true);
  await site.click();
  await open(true, false, false);
  await site.click();
  await agentsToggle(page).click();
  await open(false, false, true);
  await work.click();
  await open(false, true, false);
  await agentsToggle(page).click();
  await open(true, true, false);

  await site.click();
  await rail(page).getByRole('button', { name: /^看首页/ }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'two');
  await page.reload();
  await open(true, false, true);
  await agentsGroup(page).locator('[data-rail-agent="watch"]').click();
  await page.getByRole('dialog', { name: '代审的会话' }).getByRole('button', { name: /^审登录页/ }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'duty');
  await open(true, false, true);
  await expect(rail(page).getByRole('button', { name: /^看首页/ })).toBeVisible();
  const goThere = async (kept: string, from?: string) => {
    if (from) {
      await rail(page).getByRole('button', { name: new RegExp(`^${from}`) }).click();
      await expect(selected(page)).not.toHaveAttribute('data-session', 'duty');
    }
    await rail(page).getByRole('button', { name: '筛选会话', exact: true }).click();
    const filter = rail(page).getByRole('textbox', { name: '筛选会话' });
    await filter.fill(kept === '/fixture/site' ? '看首页' : '普通闲聊');
    await project(page, kept).click();
    await filter.fill('审登录页');
    await expect(project(page, kept)).toHaveCount(0);
    await agentsToggle(page).click();
    await agentRow(page, '审登录页').locator('.shell-session-row').click();
    await expect(selected(page)).toHaveAttribute('data-session', 'duty');
    await filter.fill('');
    await rail(page).getByRole('button', { name: '筛选会话', exact: true }).click();
    await expect(project(page, kept)).toHaveAttribute('aria-expanded', 'true');
  };
  await goThere('/fixture/site', '看首页');
  await open(true, false, true);
  await agentsToggle(page).click();
  await goThere('/fixture/site', '看首页');
  await open(false, false, true);
  await page.reload();
  for (const name of ['看首页', '审登录页']) {
    await selected(page).getByRole('tab', { name: new RegExp(`^${name}`) }).click();
    await open(false, false, true);
  }
  await site.hover();
  await rail(page).locator('summary[aria-label="site 工作空间菜单"]').click();
  await rail(page).getByRole('menu', { name: 'site 工作空间菜单' }).getByRole('menuitem', { name: '停用', exact: true }).click();
  await settingsPage(page).getByRole('switch', { name: '启用' }).uncheck();
  await page.getByRole('dialog', { name: '设置', exact: true }).getByRole('button', { name: '关闭设置', exact: true }).click();
  await expect(site).toHaveCount(0);
  await expect(work).toHaveAttribute('aria-expanded', 'true');
  expect((await page.request.patch('/api/workspaces', { headers: { origin: new URL(page.url()).origin }, data: { path: '/fixture/site', disabled: false } })).ok()).toBe(true);
  await page.reload();
  await open(false, true, false);
  await goThere('/fixture/work');
  await open(false, true, false);
});

test('智能体 lists pinned sessions first inside its popover, is searched by the agent, and stands apart in 已归档', async ({ page, request }) => {
  const review = { agent: { id: 'review', name: '代码审查' } }, docs = { agent: { id: 'docs', name: '写文档' } };
  const now = Date.now();
  expect((await request.post('/__fixture/reset', { data: { workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [] }] }, sessions: [
    { id: 'ag-1', name: '审查登录页', cwd: '/fixture/work', ...review }, { id: 'ag-1b', name: '审查首页', cwd: '/fixture/work', ...review },
    { id: 'ag-2', name: '写新人说明', cwd: '/fixture', ...docs }, { id: 'plain-1', name: '普通闲聊', cwd: '/fixture' },
  ], lastMessageAt: { 'ag-1': now - 60_000, 'ag-1b': now - 120_000, 'ag-2': now - 180_000 } } })).ok()).toBe(true);
  await signIn(page);
  await expect(agentsGroup(page).locator('.rail-agent-name')).toHaveText(['代码审查', '写文档']);
  await agentsGroup(page).locator('[data-rail-agent="review"]').click();
  const pop = page.getByRole('dialog', { name: '代码审查的会话' });
  const titles = pop.locator('.shell-session-title');
  await expect(titles).toHaveText(['审查登录页', '审查首页']);
  await pop.locator('.shell-session-item').filter({ hasText: '审查首页' }).hover();
  await pop.locator('summary[aria-label="审查首页 会话菜单"]').click();
  await expect(pop.getByRole('menuitem')).toHaveText(['重命名', '固定', '重新加载插件和 MCP', '归档', '删除']);
  await pop.getByRole('menuitem', { name: '固定', exact: true }).click();
  await expect(titles).toHaveText(['审查首页', '审查登录页']);
  await page.keyboard.press('Escape');

  await rail(page).getByRole('button', { name: '筛选会话', exact: true }).click();
  const filter = rail(page).getByRole('textbox', { name: '筛选会话' });
  await filter.fill('代码审查');
  await expect(rail(page).locator('.shell-session-title')).toHaveText(['审查首页', '审查登录页']);
  await filter.fill('普通闲聊');
  await expect(agentsGroup(page)).toHaveCount(0);
  await expect(rail(page).locator('.shell-session-title')).toHaveText(['普通闲聊']);
  await filter.fill('');

  expect((await page.request.patch('/api/sessions/ag-1', { data: { archived: true } })).ok()).toBe(true);
  await page.reload();
  await rail(page).getByRole('button', { name: '已归档 1', exact: true }).click();
  await expect(rail(page).getByRole('region', { name: '智能体', exact: true }).locator('.shell-session-meta')).toHaveText('代码审查 · work');
});

test('an unused session of an agent changes its Harness within its agent', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { agents: presetAgents, harnesses: { pi: 'ready', claude: 'ready', antigravity: 'ready', codex: 'ready' },
    workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [] }] } } })).ok()).toBe(true);
  const requests = newSessions(page);
  await signIn(page);
  await rail(page).getByRole('button', { name: '在 work 新建会话', exact: true }).click();
  await pick(page, '代码审查');
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-1');
  await selected(page).getByRole('button', { name: '选择 Harness', exact: true }).click();
  await expect(page.getByRole('listbox', { name: '选择 Harness', exact: true }).getByRole('option')).toHaveText([/^pi/, /^Claude Code/, /^antigravity/, /^Codex/]);
  await page.getByRole('option', { name: 'Claude Code', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-2');
  await selected(page).getByRole('button', { name: '选择 Harness', exact: true }).click();
  await page.getByRole('option', { name: 'antigravity', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-3');
  await selected(page).getByRole('button', { name: '选择 Harness', exact: true }).click();
  await page.getByRole('option', { name: 'Codex', exact: true }).click();
  await say(page, 'fixture-4', '审查设置页');
  await agentsGroup(page).locator('[data-rail-agent="review"]').click();
  await expect(page.getByRole('dialog', { name: '代码审查的会话' }).locator('.shell-session-item').filter({ hasText: '审查设置页' }).locator('.shell-session-meta')).toHaveText('work · 刚刚');
  await page.keyboard.press('Escape');
  expect(requests.slice(-3)).toEqual([{ type: 'ensure_session', harness: 'claude', cwd: '/fixture/work', replaces: 'fixture-1' },
    { type: 'ensure_session', harness: 'antigravity', cwd: '/fixture/work', replaces: 'fixture-2' },
    { type: 'ensure_session', harness: 'codex', cwd: '/fixture/work', replaces: 'fixture-3' }]);
});

test('with only Antigravity installed a session of an agent opens on it', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { agents: presetAgents, harnesses: { antigravity: 'ready' },
    workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [] }] } } })).ok()).toBe(true);
  await signIn(page);
  await rail(page).getByRole('button', { name: '在 work 新建会话', exact: true }).click();
  await pick(page, '代码审查');
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-1');
  await expect(selected(page).getByRole('button', { name: '选择 Harness', exact: true })).toHaveText('antigravity');
});

test('in the folded rail the menu opens from the flyout, keeps it open, and closes it with a choice', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { agents: presetAgents } })).ok()).toBe(true);
  await signIn(page);
  await rail(page).getByRole('button', { name: '收起侧栏', exact: true }).click();
  await rail(page).locator('.shell-fold-strip').getByRole('button', { name: '工作空间', exact: true }).hover();
  const flyout = rail(page).locator('.shell-flyout');
  await expect(flyout.locator('.shell-workspace').first()).toContainText('智能体的会话都在这里');
  await flyout.getByRole('button', { name: '在 work 新建会话', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(startMenu(page)).toHaveCount(0);
  await expect(flyout).toBeVisible();
  await flyout.getByRole('button', { name: '在 work 新建会话', exact: true }).click();
  await startMenu(page).getByRole('menuitem', { name: /^代码审查/ }).hover();
  await page.waitForTimeout(500);
  await expect(flyout).toBeVisible();
  await pick(page, '代码审查');
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-1');
  await page.mouse.move(900, 500);
  await expect(flyout).toHaveCount(0);
  for (const [card, plus] of [['工作空间', '在 work 新建会话'], ['对话', '新建对话']] as const) {
    await rail(page).locator('.shell-fold-strip').getByRole('button', { name: card, exact: true }).hover();
    await flyout.getByRole('button', { name: plus, exact: true }).click();
    await pick(page, '管理智能体');
    await page.mouse.move(900, 500);
    await expect(flyout, card).toHaveCount(0);
  }
});

test('the built-in AIHub goes by one name in the sidebar and where a new session starts', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { workspaces: { list: [
    { path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }, { profile: 'lab', projects: ['web'] }] }, { path: '/fixture/alpha', name: 'alpha', bindings: [] }],
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1', builtin: 'unknown' }, { profile: 'lab', state: 'serving', configHash: 'sha-1' }] } } })).ok()).toBe(true);
  await signIn(page);
  await expect(rail(page).getByText('内置·polyforge lab·web', { exact: true })).toBeVisible();
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await split(page);
  await page.locator('.conversation-pane').nth(1).getByRole('button', { name: '新建会话', exact: true }).hover();
  await expect(page.getByRole('menu', { name: '选择工作空间新建会话' }).getByRole('menuitem')).toHaveText(['work内置·polyforge lab·web', 'alpha未配置项目']);
});

test('opening the page reads /api/settings once', async ({ page }) => {
  const reads: string[] = [];
  page.on('request', item => {
    if (new URL(item.url()).pathname === '/api/settings') reads.push(item.method());
  });
  await signIn(page);
  await expect.poll(() => reads.length).toBeGreaterThan(0);
  await rail(page).getByRole('button', { name: '工单入口', exact: true }).click();
  await expect(page.locator('.shell-center-page').getByRole('heading', { level: 1, name: '工单', exact: true })).toBeVisible();
  expect(reads).toEqual(['GET']);
});
