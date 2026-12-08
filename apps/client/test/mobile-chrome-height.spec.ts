// carries: apps/client/src/renderer/app-shell.css, apps/client/src/renderer/session-panes.css, apps/client/src/renderer/work-items-view.css, apps/client/src/renderer/session-view.css
// The phone's chrome 15% shorter (owner 2026-12-03, MOBH), once per phone width (playwright.config.ts phone-*), 844 px
// tall: on a phone's touch screen the top bar, the session tab bar, every side panel's tab header and the work page's
// 工单/任务 tabs keep 85% of their old height, in whole pixels, and their controls shrink with them yet stay 32 px
// targets at least. The top bar names no session; its four tools are 36 px wide. The row under the message box is 32 px.
// The safe areas of the iPhone app and an installed PWA stay outside the bar. A desktop keeps its sizes
// (side-panel.spec.ts, desktop-chrome.spec.ts). A session tab is at most 140 px there (session-tabs.ts).
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { checkTabs, longTitles, setScale, tabSessions } from './session-tabs.ts';

/** The heights before (dev.27 at 390×844, touch), and 85% of each. */
const before = { topbar: 48, topControl: 44, tabbar: 42, tabControl: 38, workTabs: 48, workTab: 44 } as const;
const shorter = (px: number) => Math.round(px * .85);
const target = 32;

type Box = { top: number; bottom: number; height: number };
const box = (locator: Locator): Promise<Box> => locator.evaluate(element => {
  const { top, bottom, height } = element.getBoundingClientRect();
  return { top, bottom, height };
});
const tool = (page: Page, name: string) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name, exact: true });
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const navButton = (page: Page) => page.getByRole('button', { name: '会话导航', exact: true });

/** Each of `controls` is `height` tall (a 32 px target at least) and lies inside `bar`. */
async function controlsInside(bar: Locator, controls: Locator, height?: number) {
  const outer = await box(bar);
  const all = await controls.all();
  expect(all.length, String(controls)).toBeGreaterThan(0);
  for (const control of all) {
    if (!(await control.isVisible())) continue;
    const inner = await box(control);
    if (height !== undefined) {
      expect(inner.height, String(control)).toBe(height);
      expect(inner.height, String(control)).toBeGreaterThanOrEqual(target);
    }
    expect(inner.top, String(control)).toBeGreaterThanOrEqual(outer.top);
    expect(inner.bottom, String(control)).toBeLessThanOrEqual(outer.bottom);
  }
}

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
}

async function openSession(page: Page) {
  await navButton(page).click();
  await rail(page).getByRole('button', { name: /^Pi 历史/ }).click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
}

test.beforeEach(async ({ page, request }) => {
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 844 });
  expect((await request.post('/__fixture/reset', { data: { workspaces: {
    list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'public', projects: ['polyforge'] }] }],
    cells: [{ profile: 'public', state: 'serving', configHash: 'sha-1' }],
  } } })).ok()).toBe(true);
});

test('the top bar and the session tab bar are 15% shorter, their controls inside them; the tools 36 px wide, no session name', async ({ page }) => {
  await signIn(page);
  await openSession(page);
  const topbar = page.locator('.shell-topbar');
  expect((await box(topbar)).height).toBe(shorter(before.topbar));
  await controlsInside(topbar, page.locator('.shell-topbar :is(.shell-mobile-nav, .shell-top-tools .shell-icon-button, .shell-station-menu summary)'),
    shorter(before.topControl));
  const widths = await page.locator('.shell-top-tools .shell-icon-button').evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().width));
  expect(widths).toEqual([36, 36, 36, 36, 36]);
  expect((await page.locator('.shell-mobile-nav').boundingBox())!.width).toBe(44);
  await expect(page.locator('.shell-topbar .shell-top-title')).toHaveCount(0);
  const tabbar = page.locator('.pane-tabbar');
  expect((await box(tabbar)).height).toBe(shorter(before.tabbar));
  expect((await box(tabbar)).top).toBe((await box(topbar)).bottom);
  await controlsInside(tabbar, tabbar.locator('.pane-tab-add'), shorter(before.tabControl));
  await controlsInside(tabbar, tabbar.locator(':is(.pane-tab-select, .pane-tab-close)'));
});

test('every side panel tab header shrinks with the session tab bar', async ({ page }) => {
  await signIn(page);
  await openSession(page);
  const tabbar = await box(page.locator('.pane-tabbar'));
  for (const [name, header] of [['运行态', '.jobs-pane > header'], ['团队消息', '.team-messages > header'], ['文件', '.shell-files-panel > header']] as const) {
    await tool(page, name).click();
    const head = page.locator(header);
    await expect(head).toBeVisible();
    expect((await box(head)).height, name).toBe(shorter(before.tabbar));
    expect((await box(head)).top, name).toBe(tabbar.top);
    await controlsInside(head, head.locator('[role="tab"], .shell-icon-button'));
  }
});

test('the work page\'s 工单/任务 tabs are 15% shorter', async ({ page }) => {
  await signIn(page);
  await navButton(page).click();
  await rail(page).getByRole('button', { name: '工单入口' }).click();
  const tabs = page.getByRole('navigation', { name: '工作分类' });
  await expect(tabs).toBeVisible();
  expect((await box(tabs)).height).toBe(shorter(before.workTabs));
  await controlsInside(tabs, tabs.getByRole('button'), shorter(before.workTab));
});

// The drawer's rows at a finger's size (owner 2026-12-06, polyforge#313, overturning 12-05's tighter drawer): a session
// row 48 px with no gap between rows, a workspace row and the foot's 设置 and 端口 icons 44 px; the page links at the top 36 px,
// a fifth less, below the touch floor; the workspace's name 14 px bold, a session's title 13 px in the regular weight; the
// brand block stays 52 px. Every row stays clickable across its whole width and an icon button in it is 44 px wide.
const drawerTarget = 44;
const linkRow = 36;
const sessionRow = 48;
test('the drawer\'s rows: sessions 48 px, workspaces and the foot 44 px, the page links 36 px', async ({ page }, info) => {
  await signIn(page);
  await navButton(page).click();
  const drawer = rail(page);
  await expect(drawer).toBeVisible();
  const top = async (locator: Locator) => (await box(locator)).top;
  expect((await box(drawer.locator('.shell-brand'))).height).toBe(52);
  // The page links 36 px apart, touching (they were 45, then 44): their icons and text keep their sizes; the group's
  // foot 2 px above its line.
  const links = ['工单入口', '记忆', '工作流', 'AIHub'].map(name => drawer.getByRole('button', { name, exact: true }));
  for (let at = 1; at < links.length; at++) {
    const step = await top(links[at]) - await top(links[at - 1]);
    expect(step, `${at}`).toBe(linkRow);
    expect(Math.round((await box(links[at])).height)).toBe(linkRow);
  }
  expect(await links[0].evaluate(element => getComputedStyle(element).fontSize)).toBe('12px');
  const iconWidth = (locator: Locator) => locator.locator('svg').first().evaluate(element => element.getBoundingClientRect().width);
  expect(await iconWidth(links[0])).toBe(await iconWidth(drawer.locator('.shell-rail-footer').getByRole('button', { name: '设置', exact: true })));
  const heading = drawer.getByRole('button', { name: '工作空间', exact: true });
  expect(await top(heading) - (await box(links.at(-1)!)).bottom).toBe(5);
  // 设置 and 端口 as icons side by side at the drawer's foot's right end, each a 44 px square target, named and titled.
  const footer = drawer.locator('.shell-rail-footer');
  const foot = ['设置', '端口'].map(name => footer.getByRole('button', { name, exact: true }));
  await expect(footer.getByRole('button')).toHaveText(['', '']);
  const rect = (locator: Locator) => locator.evaluate(element => element.getBoundingClientRect().toJSON() as DOMRect);
  for (const [at, button] of foot.entries()) {
    const { width, height } = await rect(button);
    expect([Math.round(width), Math.round(height)], `${at}`).toEqual([drawerTarget, drawerTarget]);
    await expect(button).toHaveAttribute('title', ['设置', '端口'][at]);
  }
  expect(await top(foot[1])).toBe(await top(foot[0]));
  const end = await footer.evaluate(element => element.getBoundingClientRect().right - parseFloat(getComputedStyle(element).paddingRight));
  const [settings, ports] = [await rect(foot[0]), await rect(foot[1])];
  expect(Math.abs(ports.right - end)).toBeLessThanOrEqual(1);
  expect(ports.left - settings.right).toBeLessThanOrEqual(4);
  const workspace = drawer.locator('.shell-workspace .shell-directory-toggle').first();
  expect(Math.round((await box(workspace)).height)).toBe(drawerTarget);
  const sessions = drawer.locator('.shell-session-row');
  expect(await sessions.count()).toBeGreaterThanOrEqual(2);
  expect(Math.round((await box(sessions.first())).height)).toBe(sessionRow);
  expect(Math.round(await top(sessions.nth(1)) - await top(sessions.nth(0)))).toBe(sessionRow);
  const css = (locator: Locator, inner: string, name: string) =>
    locator.evaluate((element, [selector, property]) => getComputedStyle(element.querySelector(selector!)!).getPropertyValue(property!), [inner, name]);
  expect(await css(workspace, '.shell-workspace-name', 'font-size')).toBe('14px');
  expect(await css(workspace, '.shell-workspace-name', 'font-weight')).toBe('700');
  expect(await css(sessions.first(), '.shell-session-title', 'font-size')).toBe('13px');
  expect(await css(sessions.first(), '.shell-session-title', 'font-weight')).toBe('400');
  // A row is as wide as the drawer's column; an icon button is 44 px wide.
  const width = (locator: Locator) => locator.evaluate(element => element.getBoundingClientRect().width);
  expect(Math.abs(await width(links[0]) - await width(drawer.locator('.shell-rail-links')))).toBeLessThanOrEqual(1);
  for (const button of await drawer.locator(':is(.shell-icon-button, .shell-group-menu summary):visible').all()) {
    expect(await width(button), String(button)).toBeGreaterThanOrEqual(44);
  }
  await page.screenshot({ path: info.outputPath(`drawer-${page.viewportSize()!.width}.png`), animations: 'disabled' });
});

// The drawer's brand carries the newer-version mark too (owner 12-06, polyforge#313; version-popover.spec.ts covers the
// desktop rail): the amber 「↑」 after the installed version, the new version beside it only where the 52 px brand has
// the room, nothing cut; a tap opens the version popover.
test('the drawer\'s brand marks a newer Bundle with the amber 「↑」, and a tap opens the version popover', async ({ page }) => {
  await page.route('**/api/settings', route => route.fulfill({ json: { version: 'v0.3.0-dev.14', bundleVersion: '0.3.0-dev.19' } }));
  await page.route('**/api/settings/components', route =>
    route.fulfill({ json: { kind: 'bundle', current: '0.3.0-dev.19', latest: '0.3.0-dev.20', upgradable: true } }));
  await signIn(page);
  await navButton(page).click();
  const brand = rail(page).locator('.shell-brand');
  await expect(brand).toBeVisible();
  const version = brand.locator('small');
  await expect(version).toHaveText(/^0\.3\.0-dev\.19( · dev\.20)? ↑$/);
  const mark = brand.locator('.shell-brand-news');
  await expect(mark).toBeVisible();
  expect(await version.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect((await box(brand)).height).toBe(52);
  const amber = await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--amber)';
    document.body.append(probe);
    const colour = getComputedStyle(probe).color;
    probe.remove();
    return colour;
  });
  expect(await mark.evaluate(element => getComputedStyle(element).color)).toBe(amber);
  await brand.locator('.shell-brand-button').click();
  await expect(page.getByRole('dialog', { name: 'Bundle 版本', exact: true }).getByRole('status')).toHaveText('可更新到 0.3.0-dev.20');
});

test('the phone apps keep their safe areas: the bar sits below the status bar at its shorter height', async ({ page }) => {
  // The Android app pads its WebView itself (no inset); the iPhone app and an installed PWA leave the status bar and the
  // home indicator to env(safe-area-inset-*): Chromium's override stands in for an iPhone with a Dynamic Island.
  await page.addInitScript(() => Object.defineProperty(window, 'polyforgeClient', {
    value: Object.freeze({ platform: 'android', version: '0.1.0-test', onBack() { return () => {}; } }) }));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34, left: 0, right: 0 } });
  await signIn(page);
  await expect(page.locator('html')).toHaveAttribute('data-shell', 'android');
  expect(await page.locator('.app-shell').evaluate(element => getComputedStyle(element).paddingTop)).toBe('59px');
  const topbar = await box(page.locator('.shell-topbar'));
  expect(topbar).toEqual({ top: 59, bottom: 59 + shorter(before.topbar), height: shorter(before.topbar) });
  expect((await box(page.locator('.pane-tabbar'))).top).toBe(topbar.bottom);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, bottom: 0, left: 0, right: 0 } });
  expect((await box(page.locator('.shell-topbar'))).top).toBe(0);
});

// A phone's tabs: at most 140 px at scale 1 (desktop 180, session-panes.spec.ts), so a 390 px bar shows two and a bit.
test('a session tab is at most 140 px wide on a phone and grows with the interface font, with no icon', async ({ page, request }, info) => {
  const titles = [...longTitles, '你好，查天气'];
  expect((await request.post('/__fixture/reset', { data: { clientState: { uiFontSizeHighDpi: '12' }, sessions: tabSessions(titles) } })).ok()).toBe(true);
  await signIn(page);
  for (const title of titles) {
    await navButton(page).click();
    await rail(page).getByTitle(title, { exact: true }).click();
    await expect(rail(page)).toBeHidden();
  }
  const pane = page.locator('.conversation-pane');
  await expect(pane.getByRole('tab')).toHaveCount(3);
  const width = page.viewportSize()!.width;
  await page.screenshot({ path: info.outputPath(`session-tabs-${width}.png`), clip: { x: 0, y: 0, width, height: 120 } });
  const natural = await checkTabs(pane, titles, 140, 'scale 1');
  await setScale(page, 1.5);
  expect(await checkTabs(pane, titles, 210, 'scale 1.5')).toBeGreaterThan(natural);
});

// The row under the message box (添加附件, model, Effort, 权限, the context use) 32 px instead of 39: its chips 30 px
// tall, each still at least 44 px wide.
test('the row under the message box is 32 px, its chips 30 px tall and a finger wide', async ({ page }) => {
  await signIn(page);
  await openSession(page);
  const bar = page.locator('.session-composer-bar');
  await expect(bar).toBeVisible();
  expect(Math.round((await box(bar)).height)).toBe(32);
  for (const chip of await bar.locator(':is(.session-chip, .session-paperclip):visible').all()) {
    expect(Math.round((await chip.boundingBox())!.height), String(chip)).toBe(30);
  }
  for (const name of ['选择模型', '选择 Effort']) {
    expect((await bar.getByRole('button', { name, exact: true }).boundingBox())!.width, name).toBeGreaterThanOrEqual(44);
  }
});

// 紧凑列表 on a phone: the drawer's workspace and session rows 36 px (44 and 48 without it), a session's two lines
// closer; the page links are 36 px either way. How many sessions the first screen holds, logged.
test('紧凑列表 on a phone: the drawer\'s workspace and session rows are 36 px', async ({ page, request }, info) => {
  const rows: Record<string, number> = {};
  for (const compact of [false, true]) {
    expect((await request.post('/__fixture/reset', { data: { clientState: { compact }, workspaces: {
      list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'public', projects: ['polyforge'] }] }],
      cells: [{ profile: 'public', state: 'serving', configHash: 'sha-1' }],
    } } })).ok()).toBe(true);
    if (!compact) await signIn(page);
    else {
      // Signed in already: the page loads again with the host's new client state.
      await page.goto('/');
      await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
      await expect(page.locator('.app-shell')).toHaveAttribute('data-compact', 'true');
    }
    await navButton(page).click();
    const drawer = rail(page);
    await expect(drawer).toBeVisible();
    const sessions = drawer.locator('.shell-session-row');
    expect(await sessions.count()).toBeGreaterThanOrEqual(2);
    const height = compact ? 36 : sessionRow;
    expect(Math.round((await box(sessions.first())).height), `compact ${compact}`).toBe(height);
    expect(Math.round((await box(sessions.nth(1))).top - (await box(sessions.nth(0))).top), `compact ${compact}`).toBe(height);
    expect(Math.round((await box(drawer.locator('.shell-workspace .shell-directory-toggle').first())).height)).toBe(compact ? 36 : drawerTarget);
    // The whole workspace row, its 「＋」 included.
    expect(Math.round((await box(drawer.locator('.shell-workspace > .shell-directory-head').first())).height)).toBe(compact ? 36 : drawerTarget);
    expect(Math.round((await box(drawer.getByRole('button', { name: '记忆', exact: true }))).height)).toBe(linkRow);
    expect(await sessions.first().evaluate(row => getComputedStyle(row.querySelector('.shell-session-title')!).fontSize)).toBe('13px');
    // The first screen: from the first session row down to the drawer's foot, in whole rows.
    const first = (await box(sessions.first())).top;
    const foot = (await box(drawer.locator('.shell-rail-footer'))).top;
    rows[compact ? 'compact' : 'normal'] = Math.floor((foot - first) / height);
    await page.screenshot({ path: info.outputPath(`drawer-${compact ? 'compact' : 'normal'}-${page.viewportSize()!.width}.png`), animations: 'disabled' });
  }
  console.log(`first screen sessions at ${page.viewportSize()!.width}x844: ${JSON.stringify(rows)}`);
});
