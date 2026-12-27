// carries: apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/app-shell.css, packages/ui/src/workspace/WorkspaceAdd.tsx, packages/ui/src/workspace/workspace-add.css, packages/ui/src/kit/session-filter.ts, packages/contract/src/wire/client/workspace-wire.ts, packages/ui/src/session/pane-layout.ts, packages/ui/src/kit/shell-preferences.ts, packages/ui/src/kit/client-state.ts, packages/ui/src/kit/pull-refresh.ts, apps/brand/icon-small.svg, packages/ui/src/kit/ThemeMenu.tsx, packages/ui/src/session/list/index.ts, apps/desktop/src/renderer/ticket-chat.tsx, packages/ui/src/session/PanePicker.tsx, packages/ui/src/session/pane-picker.ts, packages/ui/src/kit/session-opening.*, packages/ui/src/kit/model-label.ts, apps/desktop/src/renderer/refresh-check.ts
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { button as finger, expectFinger, missed } from './finger-target.ts';
import { settingsPage } from './settings-nav.ts';
import { chooseTheme } from './theme-mist-fixture.ts';
import { expectBrandMark } from './brand-mark.ts';
import { fontSize, fontWeight, px, screens } from './screens.ts';
import { postedId, permissionView } from './permission-views.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const selected = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const composer = (page: Page) => selected(page).getByRole('textbox', { name: '消息', exact: true });
const topJobs = (page: Page) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '运行态', exact: true });
const jobsPanel = (page: Page) => page.getByRole('complementary', { name: '运行态', exact: true });
const tool = (page: Page, name: string) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name, exact: true });
const project = (page: Page, dir: string) => rail(page).getByTitle(dir, { exact: true });

/**
 * Signs in the way a host's page does: only the host password. `restored` expects the panes saved by an earlier visit
 * instead of the empty first pane. A reload needs no sign-in: the browser login resumes.
 */
async function signIn(page: Page, restored = false) {
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  if (restored) await expect(page.getByRole('heading', { name: '连接主机' })).toHaveCount(0);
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
  await workNav.click();
  await expect(workNav).toHaveAttribute('aria-current', 'page');
  // No breadcrumb (UI-COPY R4): the page's own title names it.
  await expect(page.getByRole('navigation', { name: '面包屑' })).toHaveCount(0);
  await expect(workPage.getByRole('heading', { level: 1, name: '工单', exact: true })).toBeAttached();
  await expect(workPage).toBeVisible();
  await expect(page.getByRole('region', { name: '会话分屏区域' })).toHaveCount(0);
  await expect(jobsPanel(page)).toBeHidden();
  const fullWidth = (await page.locator('.shell-main').boundingBox())!.width;
  expect((await workPage.boundingBox())!.width).toBeCloseTo(fullWidth, 0);

  await topJobs(page).click();
  await expect(topJobs(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(jobsPanel(page).getByRole('tab', { name: /^运行态/ })).toHaveAttribute('aria-selected', 'true');
  await expect(workNav).toHaveAttribute('aria-current', 'page');
  await expect(workPage).toBeVisible();
  await topJobs(page).click();
  await expect(jobsPanel(page)).toBeHidden();
  expect((await workPage.boundingBox())!.width).toBeCloseTo(fullWidth, 0);

  await memoryNav.click();
  await expect(memoryNav).toHaveAttribute('aria-current', 'page');
  await expect(workPage).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '记忆', exact: true })).toBeFocused();
  await workNav.click();
  await expect(memoryNav).not.toHaveAttribute('aria-current', 'page');
  // Entering the page focuses the page itself, so the next Tab reaches its section tabs.
  await expect(page.getByRole('main', { name: '工作', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('navigation', { name: '工作分类' }).getByRole('button', { name: '工单', exact: true })).toBeFocused();
  await expect(workPage.getByRole('button', { name: '返回会话' })).toHaveCount(0);
  // No 「返回会话」 (owner 2026-12-02): the sidebar's session row leaves the page; focus stays on that row, and the
  // selected session and both drafts are kept.
  const claudeRow = rail(page).getByRole('button', { name: 'Claude 历史', exact: false });
  await claudeRow.click();
  await expect(claudeRow).toBeFocused();
  await expect(workPage).toHaveCount(0);
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-claude');
  await expect(composer(page)).toHaveValue('另一个窗格的草稿');
  await expect(page.locator('.conversation-pane[data-session="seed-pi"]').getByRole('textbox', { name: '消息', exact: true }))
    .toHaveValue('返回会话后的草稿');
});

test('Shell toolbar opens and closes the terminal panel for the active workstation transport', async ({ page }) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  const tool = page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '终端', exact: true });
  const shell = page.getByRole('complementary', { name: '终端', exact: true });
  await tool.click();
  await expect(tool).toHaveAttribute('aria-expanded', 'true');
  await expect(shell).toBeVisible();
  // On the host's own page opening Shell starts a terminal in the workspace root; its 「+」 menu offers the open
  // session's directory.
  await expect(shell.getByRole('tab', { name: /^终端 1/ })).toHaveAttribute('title', / · 工作空间根目录 · 运行中$/);
  await shell.locator('summary[aria-label="新建终端的位置"]').click();
  await expect(shell.getByRole('menuitem', { name: '在会话目录新建终端', exact: true })).toHaveAttribute('title', '/fixture/work');
  await shell.getByRole('button', { name: '关闭终端栏', exact: true }).click();
  await expect(tool).toHaveAttribute('aria-expanded', 'false');
  await expect(shell).toBeHidden();
});

// CU4: the four <details> menus (host, pane layout, a rail row's 「⋯」, the terminal's 「+」 place) share one rule: Esc closes
// the menu and puts the focus back on its button; the focus leaving it closes it too.
test('the host, pane, rail and terminal menus close on Esc (focus back on the button) and when the focus leaves', async ({ page }) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '终端', exact: true }).click();
  const shell = page.getByRole('complementary', { name: '终端', exact: true });
  await expect(shell.getByRole('tab', { name: /^终端 1/ })).toBeVisible();
  // A terminal that becomes ready takes the focus (WorkspaceShell.tsx, terminal-ready): wait for it, or it lands in the
  // middle of the loop below and closes whichever menu is open (seen under load, serial and parallel alike).
  await expect(shell.locator('.xterm-helper-textarea')).toBeFocused();
  const menus = {
    host: page.locator('details.shell-station-menu'),
    pane: selected(page).locator('details.pane-layout-menu'),
    rail: rail(page).locator('details.shell-group-menu').filter({ has: page.locator('summary[aria-label="work 工作空间菜单"]') }),
    terminal: shell.locator('details.workspace-shell-menu'),
  };
  for (const [name, menu] of Object.entries(menus)) {
    const summary = menu.locator('summary');
    // A rail row's 「⋯」 shows while its row is hovered.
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
    await composer(page).click();
    await expect(menu, name).not.toHaveAttribute('open');
  }
});

// Owner 12-05 (dev30-backlog §3): the sidebar's top block is as tall as the toolbar and the session tab bar together, so
// its bottom line continues the tab bar's; one interface font size up keeps them together.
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
  // A phone-wide window: the sidebar is a drawer over the page, its top block still ending on the tab bar's line.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await expect(rail(page)).toBeVisible();
  expect(Math.abs(await bottom('.shell-brand') - await bottom('.conversation-pane[data-selected="true"] .pane-tabbar'))).toBeLessThanOrEqual(1);
  await page.screenshot({ path: testInfo.outputPath('rail-top-390.png'), clip: { x: 0, y: 0, width: 390, height: 160 } });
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
  const generalAdd = rail(page).getByRole('button', { name: '新建对话', exact: true });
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
  // The reload reopens the layout the workstation keeps. The page saves it 300 ms after the last change; a reload
  // sooner leaves it to the write sent on leaving, which can reach the workstation after the reloaded page's read.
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
  // The workstation keeps the layout; the browser keeps nothing.
  await expect.poll(async () => JSON.stringify((await savedState(page)).paneLayout)).toContain('"active":"seed-claude"');
  expect(await browserStorage(page)).toEqual({ local: [], session: [] });

  // The browser login resumes on reload and reads the list at once, so the list is filtered before it.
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

test('a reload with an unsent draft asks first: staying keeps the draft, an emptied box reloads unasked', async ({ page }) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  // Typed by hand: the browser asks only on a page the user acted on.
  await composer(page).click();
  await page.keyboard.type('没发出的一句');
  const asked: string[] = [];
  page.on('dialog', dialog => { asked.push(dialog.type()); void dialog.dismiss(); });
  // The reload stopped by 「留下」 never ends for Playwright.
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

// On a 普通屏, the design's values through ./screens.ts (it shows them at 13/12).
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
    // 外观 holds the sizes and the layout (S3); a choice of a few short options is segments (C10).
    await settings.getByRole('slider', { name: '对话字号' }).fill('18');
    await settings.getByRole('group', { name: /^会话宽度/ }).getByRole('radio', { name: '窄', exact: true }).check();
    // 600–1980 px: at its widest, two panes take 1980 px each and the split scrolls.
    await settings.getByRole('textbox', { name: '窗格最小宽度' }).fill('1980');
    await settings.getByRole('textbox', { name: '窗格最小宽度' }).press('Enter');
    await settings.getByRole('switch', { name: '紧凑列表' }).check();
    await settings.getByRole('button', { name: '使用偏好', exact: true }).click();
    await settings.getByRole('group', { name: '发送', exact: true }).getByRole('radio', { name: 'Ctrl / ⌘ + Enter', exact: true }).check();
    // Placeholders that never worked are gone (owner 2026-12-02, Q8 #1): no 通知 switch, no 账户 category.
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
      // Two lines, told apart yet tighter than the 44 px without it.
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

// 设置 › 外观 › 对话字号 is pi-web's slider (12–24 px, step 1, ↺ back to 14); 窗格最小宽度 there is a number, 600–1980 in tens.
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

  // Home and End go to the ends, the arrows step 1 px; the conversation follows each step, the dialog still open.
  await slider.focus();
  await page.keyboard.press('Home');
  await expect(slider).toHaveValue('12');
  await expect(shown).toHaveText('12 px');
  await expect(slider).toHaveAttribute('aria-valuetext', '12 px');
  await expect.poll(bodySize).toBe('12px');
  const at12 = (await slider.boundingBox())!.x;
  await page.keyboard.press('End');
  await expect(shown).toHaveText('24 px');
  await expect.poll(bodySize).toBe('24px');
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
  await openSettings();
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

// 设置 → 外观 → 界面字号: the sidebar title's size, 11–18 px; the rest of the interface text follows in
// proportion, the conversation text does not. A 高清屏 (devicePixelRatio ≥ 1.5) keeps the design (12 px, the rows' 550);
// a 普通屏 starts at 13 px, takes the regular weight for small text and nothing under 11 px; each keeps its own value.
test('the UI font size scales the interface text but not the conversation, and each kind of screen keeps its own', async ({ page, browser, baseURL }) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  const type = (locator: Locator) => locator.evaluate(element => `${getComputedStyle(element).fontSize} ${getComputedStyle(element).fontWeight}`);
  const title = (at: Page) => rail(at).locator('.shell-session-title').first();
  const meta = rail(page).locator('.shell-session-meta').first();
  const body = (at: Page) => at.locator('.conversation-pane .session-message[data-role="assistant"] .session-message-body').first();
  // The current row's title (Pi 历史, opened above) is of medium weight where the screen allows it; its time line 11px regular
  // at the design's 12, so 11 × 13/12 here.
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

  // The window moving to a 高清屏 and back: the value kept for each kind of screen applies at once. Chromium's emulated
  // device scale alone does not re-evaluate media queries (a real move between screens does), so the move nudges the
  // window's height by a pixel and back.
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

  // A browser on a 高清屏 (device scale 2) and one on a 普通屏 (1) each get their own value back from the host.
  for (const [deviceScaleFactor, expected] of [[2, '11px 500'], [1, '15px 400']] as const) {
    const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 980 }, deviceScaleFactor });
    try {
      const next = await context.newPage();
      await next.goto('/');
      await signIn(next, true);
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

test('the jobs tool counts running work items; the top bar has no breadcrumb', async ({ page, request }) => {
  await signIn(page);
  await expect(page.getByRole('navigation', { name: '面包屑' })).toHaveCount(0);
  await expect(tool(page, '运行态').locator('.shell-tool-count')).toHaveText('1');
  await expect(tool(page, '运行态')).toHaveAccessibleDescription('1 个工单进行中');
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  // No toolbar refresh or workstation shortcut: the list refreshes by pulling past its top with the wheel.
  await expect(page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: /刷新会话|主机设置/ })).toHaveCount(0);
  // Nor does the station menu: the pull and the refresh after each reply keep the list current. On the host's own
  // page it lists that host only, by its host and port (本机 names the Mac's own host); signing out is on Settings → 主机.
  const stationMenu = page.locator('.shell-station-menu summary');
  await stationMenu.click();
  await expect(page.locator('.shell-station-popover').getByRole('button')).toHaveText([/^127\.0\.0\.1:\d+/]);
  // The current workstation is chosen already: picking it closes the menu and opens nothing.
  await page.locator('.shell-station-popover').getByRole('button', { name: /^127\.0\.0\.1:\d+/ }).click();
  await expect(page.locator('.shell-station-popover')).toBeHidden();
  await expect(stationMenu).toBeFocused();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const list = rail(page).getByLabel('会话列表', { exact: true });
  await list.hover();
  // Scrolling down is no pull; a wheel gesture ends after 300ms without events.
  await page.mouse.wheel(0, 30);
  await page.waitForTimeout(500);
  await expect(tool(page, '运行态').locator('.shell-tool-count')).toHaveText('1');
  await page.mouse.wheel(0, -120);
  await expect(tool(page, '运行态').locator('.shell-tool-count')).toHaveCount(0);
  await rail(page).getByRole('button', { name: '工单入口', exact: true }).click();
  await expect(page.getByRole('main', { name: '工作', exact: true })).toBeVisible();
});

test('without a workspace the sidebar says so in one line, and an empty list adds no line of its own', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { workspaces: { list: [] } } })).ok()).toBe(true);
  await signIn(page);
  await expect(rail(page).getByRole('region', { name: '工作空间', exact: true })).toHaveText('暂无工作空间');
  await expect(rail(page).getByText('暂无会话')).toHaveCount(0);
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
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await expect(files).toBeVisible();
  await expect(team).toBeHidden();
  await workNav.click();
  await expect(team).toBeVisible();
  await rail(page).getByRole('button', { name: '记忆', exact: true }).click();
  await expect(files).toBeVisible();

  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await page.setViewportSize({ width: 900, height: 900 });
  const center = page.locator('.shell-center');
  await expect(files).toBeVisible();
  await expect(center).toHaveAttribute('inert', '');
  await page.keyboard.press('Escape');
  await expect(files).toBeHidden();
  await expect(center).not.toHaveAttribute('inert', '');
});

test('Esc that ends an input method composition in a panel text box keeps the panel open', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack', butler: true } })).ok()).toBe(true);
  await signIn(page);
  // The ticket butler's composer beside the panel.
  await jobsPanel(page).getByRole('button', { name: /^polyforge#473/ }).click();
  const reply = jobsPanel(page).getByRole('region', { name: '票管家对话' }).getByRole('textbox', { name: '消息' });
  await reply.fill('选第二个方案');
  // Chromium reports isComposing; some input methods only send keyCode 229.
  for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
    await reply.dispatchEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init });
    await page.evaluate(() => new Promise(requestAnimationFrame));
    await expect(jobsPanel(page)).toBeVisible();
    await expect(topJobs(page)).toHaveAttribute('aria-expanded', 'true');
  }
  await expect(reply).toHaveValue('选第二个方案');
  // The step's flyout closes first, then the panel.
  await jobsPanel(page).getByRole('button', { name: /^审查，/ }).click();
  const step = page.locator('dialog.step-flyout');
  await expect(step).toBeVisible();
  await reply.press('Escape');
  await expect(step).toHaveCount(0);
  await expect(jobsPanel(page)).toBeVisible();
  await jobsPanel(page).getByRole('button', { name: /^polyforge#473/ }).press('Escape');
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
  // The two folds are independent of each other.
  await general.click();
  await expect(general).toHaveAttribute('aria-expanded', 'false');
  await expect(generalRow).toHaveCount(0);
  await expect(spaces).toHaveAttribute('aria-expanded', 'false');
  await spaces.click();
  await expect(spaces).toHaveAttribute('aria-expanded', 'true');
  await expect(project(page, '/fixture/work')).toBeVisible();
  await expect(general).toHaveAttribute('aria-expanded', 'false');

  // Folded, a search still lists the workspace sessions it matches; opening one keeps 工作空间 open after the search.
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
  await expect(spaces.locator('.shell-directory-toggle')).toHaveText([/^work.*default·polyforge default·sandbox.*3$/, /^alpha.*未配置项目.*0$/]);
  await expect(project(page, '/fixture/work')).toHaveAttribute('aria-expanded', 'true');
  await expect(spaces.getByRole('button', { name: 'Pi 历史', exact: false })).toBeVisible();
  await expect(rail(page).locator('.shell-general-rows').getByRole('button', { name: '根目录闲聊 Pi', exact: true })).toBeVisible();
  const loose = rail(page).getByRole('region', { name: '未初始化目录', exact: true });
  await expect(loose.locator('.shell-directory-toggle')).toHaveText(['tmp1']);
  await expect(loose.getByRole('button', { name: /在 .* 新建会话/ })).toHaveCount(0);
  await project(page, '/fixture/scratch/tmp').click();
  await expect(loose.getByRole('button', { name: '临时目录会话 Pi', exact: true })).toBeVisible();

  // Any directory, however deep, can be registered.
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

  // A session row's icon and title start the same distance right of its group header's first icon (a workspace's folder,
  // 对话's chevron) in both groups, with a 1px guide line between that icon and the row.
  const indent = async (head: Locator, row: Locator) => {
    const left = (await box(head.locator('svg').first())).x;
    const guide = await row.evaluate(node => {
      const rows = node.closest('.shell-directory-rows')!;
      const style = getComputedStyle(rows);
      return { x: rows.getBoundingClientRect().left, width: style.borderInlineStartWidth,
        style: style.borderInlineStartStyle, color: style.borderInlineStartColor };
    });
    const icon = (await box(row.locator('svg'))).x;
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

  // The workspace header: a folder (no arrow: whether it is open shows by its rows), then the name over its
  // 「AIHub · 项目」 line. Its name stands a level above a session's title: bold and a pixel larger, both in the text colour.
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

  // Count then 「+」 on the right; the 「+」 is the rightmost control of both groups, in one column.
  const count = workHead.locator('.shell-group-count');
  await expect(count).toHaveText('3');
  const countBox = await box(count);
  const workPlus = await box(rail(page).getByRole('button', { name: '在 work 新建会话', exact: true }));
  const generalPlus = await box(rail(page).getByRole('button', { name: '新建对话', exact: true }));
  expect(countBox.x).toBeGreaterThanOrEqual(nameBox.x + nameBox.width);
  expect(countBox.x + countBox.width).toBeLessThanOrEqual(workPlus.x);
  expect(Math.abs(workPlus.x + workPlus.width - (generalPlus.x + generalPlus.width))).toBeLessThanOrEqual(1);
  // Under the pointer the workspace menu takes the count's place, still left of the 「+」, beside the header button
  // rather than drawn over it.
  await workHead.hover();
  await expect(count).toBeHidden();
  const summary = rail(page).locator('summary[aria-label="work 工作空间菜单"]');
  const menu = await box(summary);
  expect(menu.x).toBeLessThanOrEqual(countBox.x);
  expect(menu.x + menu.width).toBeGreaterThanOrEqual(countBox.x + countBox.width);
  expect(menu.x + menu.width).toBeLessThanOrEqual(workPlus.x);
  const toggle = await box(workHead);
  expect(menu.x).toBeGreaterThanOrEqual(toggle.x + toggle.width);
  // Away from the pointer the count is back; Tab from the header button reaches the ⋯, which takes the same place.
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
  expect((await request.post('/__fixture/reset', { data: { workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [] }] },
    harnesses: { pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' },
      antigravity: { state: 'ready', version: '1.6.1' } } } })).ok()).toBe(true);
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
  await expect(menu.getByRole('option')).toHaveCount(3);
  await expect(menu.getByRole('option', { name: 'antigravity', exact: true })).toBeVisible();
  await expect(menu.getByRole('option', { name: 'pi', exact: true })).toHaveAttribute('aria-selected', 'true');
  await menu.getByRole('option', { name: 'Claude Code', exact: true }).click();

  // The tab keeps its place and draft, now on a Claude Code session; the left Pi session, which nobody used, is deleted.
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-2');
  await expect(tabs).toHaveCount(2);
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(chip).toHaveText('Claude Code');
  await expect(composer(page)).toHaveValue('先写好的草稿');
  await expect(composer(page)).toHaveAttribute('placeholder', '消息…输入 / 使用命令，输入 @ 查找会话或文件');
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
  // To Antigravity and back to Claude Code: the draft keeps and the left sessions go.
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
  await expect(rail(page).getByRole('button', { name: '新会话 Claude Code', exact: true })).toHaveCount(1);
  await expect(page.locator('.desktop-toast')).toHaveCount(0);
  expect(requests).toEqual([
    { type: 'ensure_session', cwd: '/fixture/work', harness: 'pi' },
    { type: 'ensure_session', cwd: '/fixture/work', harness: 'claude' },
    { type: 'ensure_session', cwd: '/fixture/work', harness: 'pi' },
    { type: 'ensure_session', cwd: '/fixture/work', harness: 'claude' },
    { type: 'ensure_session', cwd: '/fixture/work', harness: 'antigravity' },
    { type: 'ensure_session', cwd: '/fixture/work', harness: 'claude' },
  ]);

  await selected(page).getByRole('button', { name: '发送', exact: true }).click();
  await expect(selected(page).locator('[data-streaming]')).toBeVisible();
  // Once the conversation has its first message, the Harness is fixed.
  await expect(chip).toHaveCount(0);
  expect((await trace(page)).filter(row => row.type === 'prompt').map(row => row.pathname)).toEqual(['/api/agent/fixture-6']);
  expect((await page.request.post('/__fixture/release', { data: { id: 'fixture-6' } })).ok()).toBe(true);
  await expect(rail(page).getByRole('button', { name: '先写好的草稿 Claude Code', exact: true })).toBeVisible();

  // The session picker of a split pane opens a new tab directly too, in that pane; an empty pane starts a general one.
  await split(page);
  await selected(page).getByRole('button', { name: '选择会话', exact: true }).click();
  await page.getByRole('dialog', { name: '在当前窗格打开会话' }).getByRole('button', { name: '新建会话', exact: true }).click();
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
  await rail(page).getByRole('button', { name: '在 work 新建会话', exact: true }).click();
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
  // A steer into a running Antigravity turn is refused for after the turn and goes then as the next prompt.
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
  await expect(page.locator('.desktop-toast')).toHaveText('空会话删除失败：会话正在运行，不能删除。');
  await expect(page.locator('.desktop-toast')).toHaveAttribute('role', 'status');
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-2');
  await expect(selected(page).getByRole('tab')).toHaveCount(1);
  await expect(chip).toHaveText('Claude Code');
  await expect(composer(page)).toHaveValue('草稿');
  // Back to pi, refused again: the left Claude Code session (listed by the workstation) stays in the sidebar.
  await chip.click();
  await page.getByRole('option', { name: 'pi', exact: true }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-3');
  await expect(page.locator('.desktop-toast')).toHaveText('空会话删除失败：会话正在运行，不能删除。');
  await expect(rail(page).getByRole('button', { name: '新会话 Claude Code', exact: true })).toBeVisible();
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
    // As a pointer user: the ⋯ takes the count's slot once the header is hovered.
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
  // A rule is added in place, a blank or known one refused; it is then a row with its ×.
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
  // A day count out of range is refused in red and not saved; Esc puts the saved one back, as does focus leaving.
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
  // 0 is no limit, shown as such.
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
  const gone = rail(page).getByRole('region', { name: '已注销的工作空间', exact: true });
  const fold = gone.getByRole('button', { name: '已注销的工作空间', exact: true });
  const group = gone.getByRole('button', { name: /^gone/ });
  const note = rail(page).locator('.shell-filter-note');
  // 「N 个会话早于 M 天未列出」, no 「另有」 and no comma.
  await expect(note).toHaveText('1 个会话早于 15 天未列出');
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  await expect(group).toBeVisible();

  // At the foot: the section and the note under it end where the list ends, well below 对话 on a short list.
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

  // Its title is a fold of the same kind as 工作空间's: the same chevron, type and colour.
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

  // The fold is the host's page state, as the sidebar filter is: a reload keeps it folded.
  await expect.poll(async () => (await savedState(page)).deletedWorkspacesFolded).toBe(true);
  await page.reload();
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await expect(group).toHaveCount(0);
  // Folded, a search still lists what it matches.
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
  // Not connected: the name alone, no version, nothing to open.
  await expect(brand).toHaveText('Polyforge');
  await expect(brand.locator('small, button, summary, a, [tabindex]')).toHaveCount(0);
  await brand.click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.pf-version')).toHaveCount(0);
  await signIn(page);
  // Connected: the host's Bundle version under the name, without a 「v」 or a prefix.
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
  // Under the brand, left edges aligned, inside the window.
  const button = (await trigger.boundingBox())!;
  const box = (await panel.boundingBox())!;
  expect(box.y - (button.y + button.height)).toBeGreaterThan(0);
  expect(box.y - (button.y + button.height)).toBeLessThan(10);
  expect(Math.abs(box.x - button.x)).toBeLessThan(1);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await page.screenshot({ path: info.outputPath('brand-version.png') });
  // Esc closes it and hands focus back to the brand.
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

test('the brand shows the app icon beside the name, centred on it, signed out and in, at 1280 and 1440', async ({ page }, info) => {
  await page.route('**/api/version', route => route.fulfill({ json: { version: '0.3.0-dev.18', minClient: '0.3.0-dev.1' } }));
  const brand = rail(page).locator('.shell-brand');
  await page.setViewportSize({ width: 1280, height: 800 });
  await expectBrandMark(brand);
  await signIn(page);
  await expect(brand.locator('small')).toHaveText('0.3.0-dev.18');
  for (const width of [1280, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    await expectBrandMark(brand);
    await page.screenshot({ path: info.outputPath(`brand-${width}.png`), clip: { x: 0, y: 0, width: 360, height: 140 } });
  }
});

// Once on each kind of screen, the design's values through ./screens.ts (a 普通屏 shows them at 13/12).
for (const screen of screens) test.describe(`on a ${screen.name}`, () => {
  test.use({ deviceScaleFactor: screen.deviceScaleFactor });
  test('the sidebar takes the design\'s type: 550 links, regular session rows, 12px/700 section titles, a plain count and 11px time lines', async ({ page, request }) => {
    expect((await request.post('/__fixture/reset', { data: { sessions: [{ id: 'general-1', name: '根目录闲聊', cwd: '/fixture' }] } })).ok()).toBe(true);
    await page.goto('/');
    await signIn(page);
    const type = (locator: Locator) => locator.evaluate(node => {
      const style = getComputedStyle(node);
      return { size: style.fontSize, weight: style.fontWeight, background: style.backgroundColor };
    });
    const row = rail(page).getByRole('button', { name: 'Pi 历史 Pi', exact: true });
    for (const item of [rail(page).getByRole('button', { name: '工单入口' }), rail(page).getByRole('button', { name: '设置', exact: true })]) {
      expect(await type(item)).toMatchObject({ size: fontSize(screen, 12), weight: fontWeight(screen, 550, 12) });
    }
    // A session row in the regular weight: its workspace's bold name stands above it.
    expect(await type(row)).toMatchObject({ size: fontSize(screen, 12), weight: '400' });
    // 工作空间 and 对话 are one level of section title: both 12px/700 in the muted colour, each with
    // its chevron, the two chevrons and the two names in one column.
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

// A desktop window as narrow as a phone is not a phone (a phone is the phone app, or a touch browser up to
// 700 px, mobile-shell.ts onPhone): the session tab bar, the theme menu and the drawer's workspace ⋯ stay.
test('a desktop window at a phone\'s width keeps the desktop: the tab bar, the theme menu and the workspace ⋯', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await signIn(page);
  await expect(page.locator('.app-shell')).not.toHaveAttribute('data-phone');
  await expect(page.getByRole('button', { name: /^主题：/ })).toBeVisible();
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await expect(rail(page).locator('summary[aria-label="work 工作空间菜单"]')).toHaveCount(1);
  await rail(page).getByTitle('Pi 历史', { exact: true }).click();
  await expect(selected(page).getByRole('tablist', { name: '会话标签' })).toBeVisible();
  await expect(page.locator('.shell-station-dot')).toBeHidden();
});

/** A ticket as its card carries it, and the words its talk opens with. */
const ticket = { wi: 'wi_636', slug: 'polyforge#636', profile: 'default', project: 'polyforge', workspace: '/fixture/site' };
const words = '用聊票技能和我聊 polyforge#636：先用三句话说清这张票要做什么，再一起把没定的地方定下来。';
const chatDialog = (page: Page) => page.getByRole('dialog', { name: '选择会话开聊' });

/** A picture for a review, in the directory TICKET_CHAT_SHOTS names. */
async function shot(page: Page, name: string) {
  if (!process.env.TICKET_CHAT_SHOTS) return;
  if (page.viewportSize()!.width > 1000) await page.setViewportSize({ width: 1280, height: 800 });
  await page.screenshot({ path: `${process.env.TICKET_CHAT_SHOTS}/${name}-${page.viewportSize()!.width}.png` });
}

const draftOf = (over: Partial<typeof ticket> = {}) => ({ ...ticket, key: `wi:default:${over.wi ?? ticket.wi}`, goal: '队列页签', status: 'draft', group: 'queue', ...over });
/** One draft of each project the cases talk about. */
const drafts = [draftOf(), ...['tools', 'fresh', 'gone'].map(project => draftOf({ wi: `wi_${project}`, slug: `${project}#1`, project }))];
/** 「开聊」 on the ticket's card in 「队列」, wherever the page is. */
async function startChat(page: Page, slug = ticket.slug) {
  if (await topJobs(page).getAttribute('aria-expanded') !== 'true') await topJobs(page).click();
  await jobsPanel(page).getByRole('tab', { name: /^队列/ }).click();
  await jobsPanel(page).getByRole('button', { name: `开聊 ${slug}`, exact: true }).click();
  await expect(chatDialog(page)).toBeVisible();
}

const bind = (path: string, projects: string[], more = {}) =>
  ({ path, name: path.split('/').at(-1), bindings: projects.length ? [{ profile: 'default', projects }] : [], ...more });
/** `work` holds the seeded sessions and two projects, `site` one session, `old` is out of use. */
const chatHost = (more = {}) => ({
  workspaces: { list: [bind('/fixture/work', ['polyforge', 'tools']), bind('/fixture/site', ['polyforge']), bind('/fixture/other', ['notes']),
    bind('/fixture/empty', ['fresh']), bind('/fixture/old', ['polyforge'], { disabled: true })] },
  sessions: [{ id: 'site', name: '站点会话', cwd: '/fixture/site' }, { id: 'other', name: '别的项目', cwd: '/fixture/other' },
    { id: 'archived', name: '归档的会话', cwd: '/fixture/work' }, { id: 'old', name: '停用的会话', cwd: '/fixture/old' },
    { id: 'outside', name: '目录外的会话', cwd: '/somewhere' }],
  archived: ['archived'], butler: { cards: drafts, analyses: [], rows: [] }, ...more,
});

/** Answers the sessions' options, keeping what was picked; `refuse` turns a pick down. Lists every command sent. */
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
/** The host's default chain: its first Harness is not installed, its second's model is not connected. */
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
  // The other project of the shared workspace lists the same sessions; none of `site`.
  await startChat(page, 'tools#1');
  expect((await titles.allTextContents()).sort()).toEqual(['Claude 历史', 'Pi 历史', '未知会话']);
  await page.keyboard.press('Escape');
  await startChat(page, 'fresh#1');
  await expect(chatDialog(page).getByText('项目 fresh 的工作空间里还没有会话，可以新建一个。')).toBeVisible();
  await page.keyboard.press('Escape');
  await startChat(page, 'gone#1');
  await expect(chatDialog(page).getByText('项目 gone 还没有绑定到这台主机在用的工作空间，所以没有它的会话。')).toBeVisible();
});

test('a talk in an existing session goes after its draft, once, the cursor at its end, and nothing is sent', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: chatHost() })).ok()).toBe(true);
  const sent = await recordCommands(page);
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await composer(page).fill('还没发的话');
  // From another page of the shell, twice.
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
  // A session no pane shows yet opens with the words alone.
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
  // The model of the chain's pick, then its Effort; the open pane shows them.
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
