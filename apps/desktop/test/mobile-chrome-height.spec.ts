// carries: apps/desktop/src/renderer/app-shell.css, packages/ui/src/session/SessionPanes.tsx, packages/ui/src/session/tab-drag.ts, packages/ui/src/session/session-panes.css, packages/ui/src/workitem/work-items-view.css, packages/ui/src/session/session-view.css
// The phone's chrome 15% shorter (owner 2026-12-03, MOBH), once per phone width (playwright.config.ts phone-*), 844 px
// tall: on a phone's touch screen the top bar, the session tab bar and every side panel's tab header keep 85% of
// their old height, in whole pixels, and their controls shrink with them yet stay 32 px targets at least; the work
// page's 工单/任务 tabs are 32 px, pressed over 44. The top bar names no session; its four tools are 36 px wide. The row under the message box is 32 px.
// The safe areas of the iPhone app and an installed PWA stay outside the bar. A desktop keeps its sizes
// (side-panel.spec.ts, desktop-chrome.spec.ts). A session tab is at most 140 px there (session-tabs.ts).
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { button, expectFinger } from './finger-target.ts';
import { rangePreferences } from '@polyforge/ui/kit/state';
import { checkTabs, dragTab, longTitles, setScale, tabSessions } from './session-tabs.ts';

/** The heights before (dev.27 at 390×844, touch), and 85% of each. */
const before = { topbar: 48, topControl: 44, tabbar: 42, tabControl: 38 } as const;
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
  await page.getByLabel('主机密钥').fill('fixture-secret');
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

test('every side panel tab header shrinks with the session tab bar @phone-390-only', async ({ page }) => {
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

test('the work page\'s 工单/任务 tabs are 32 px tall and pressed over 44 @phone-390-only', async ({ page }) => {
  await signIn(page);
  await navButton(page).click();
  await rail(page).getByRole('button', { name: '工单入口' }).click();
  const tabs = page.getByRole('navigation', { name: '工作分类' });
  await expect(tabs).toBeVisible();
  expect((await box(tabs)).height).toBe(36);
  await controlsInside(tabs, tabs.getByRole('button'), 32);
  for (const tab of await tabs.getByRole('button').all()) await expectFinger(tab, button);
});

// The drawer's rows: the brand 42 px; the four pages in one row, 36 px; a section title 32 px and its buttons with it; a
// workspace, a session (no gap between two) and the buttons in them 36 px; the foot's icons 40 px. The workspace's name
// 14 px bold, a session's title 13 px in the regular weight. Every row stays clickable across its whole width and an
// icon button in it is 44 px wide.
const row = 36;
const titleRow = 32;
const footIcon = 40;
const iconWidth = 44;
const pages = ['工单入口', '记忆', '工作流', 'AIHub'];
test('the drawer\'s rows: the pages in one row, sessions and workspaces 36 px, section titles 32 px, the foot 40 px', async ({ page }, info) => {
  await signIn(page);
  await navButton(page).click();
  const drawer = rail(page);
  await expect(drawer).toBeVisible();
  const top = async (locator: Locator) => (await box(locator)).top;
  const brand = await box(drawer.locator('.shell-brand'));
  expect(brand.height).toBe(42);
  // The four pages side by side right under the brand, with no title of their own; equal in width, touching.
  await expect(drawer.getByRole('button', { name: 'polyforge', exact: true })).toHaveCount(0);
  const links = pages.map(name => drawer.getByRole('button', { name, exact: true }));
  const cells = await Promise.all(links.map(link => link.evaluate(element => element.getBoundingClientRect().toJSON() as DOMRect)));
  for (const [at, cell] of cells.entries()) {
    expect(Math.round(cell.height), pages[at]).toBe(row);
    expect(cell.top, pages[at]).toBe(cells[0].top);
    expect(Math.abs(cell.width - cells[0].width), pages[at]).toBeLessThanOrEqual(1);
    if (at) expect(Math.abs(cell.left - cells[at - 1].right), pages[at]).toBeLessThanOrEqual(1);
  }
  expect(cells[0].top - brand.bottom).toBe(2);
  expect(await links[0].evaluate(element => getComputedStyle(element).fontSize)).toBe('12px');
  const glyphWidth = (locator: Locator) => locator.locator('svg').first().evaluate(element => element.getBoundingClientRect().width);
  expect(await glyphWidth(links[0])).toBe(await glyphWidth(drawer.locator('.shell-rail-footer').getByRole('button', { name: '设置', exact: true })));
  const heading = drawer.getByRole('button', { name: '工作空间', exact: true });
  // 2 px and the group's line under the pages.
  expect(await top(heading) - cells[0].bottom).toBe(3);
  for (const name of ['工作空间', '筛选会话', '添加工作空间', '对话', '新建对话']) {
    expect(Math.round((await box(drawer.getByRole('button', { name, exact: true }))).height), name).toBe(titleRow);
  }
  expect(Math.round((await box(drawer.locator('.shell-projects-heading').first())).height)).toBe(titleRow);
  // 设置, 端口 and 反馈问题 as icons side by side at the drawer's foot's right end, each 44 × 40 px, named and titled.
  const footer = drawer.locator('.shell-rail-footer');
  const refresh = drawer.locator('.shell-brand').getByRole('button', { name: '刷新页面', exact: true });
  await expect(refresh).toHaveAttribute('title', '刷新页面');
  const footNames = ['设置', '端口', '反馈问题'];
  const foot = footNames.map((_, at) => footer.getByRole('button').nth(at));
  await expect(footer.getByRole('button')).toHaveText(['', '', '']);
  const rect = (locator: Locator) => locator.evaluate(element => element.getBoundingClientRect().toJSON() as DOMRect);
  for (const [at, button] of foot.entries()) {
    const { width, height } = await rect(button);
    expect([Math.round(width), Math.round(height)], `${at}`).toEqual([iconWidth, footIcon]);
    await expect(button).toHaveAccessibleName(footNames[at]);
    await expect(button).toHaveAttribute('title', footNames[at]);
  }
  const reload = await rect(refresh);
  expect([Math.round(reload.width), Math.round(reload.height)]).toEqual([iconWidth, footIcon]);
  // Beside the name and version, neither of them cut, inside the drawer.
  const name = drawer.locator('.shell-brand-button');
  expect((await rect(name)).right).toBeLessThanOrEqual(reload.left);
  expect(await name.locator('.shell-brand-text').evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(reload.right).toBeLessThanOrEqual((await rect(drawer)).right);
  for (const button of foot) expect(await top(button)).toBe(await top(foot[0]));
  // 1 px and the foot's line above them, nothing below but the safe area.
  expect((await rect(foot[0])).top - await top(footer)).toBe(2);
  expect((await rect(foot[0])).bottom).toBe((await rect(drawer)).bottom);
  const end = await footer.evaluate(element => element.getBoundingClientRect().right - parseFloat(getComputedStyle(element).paddingRight));
  const [settings, ports, report] = await Promise.all(foot.map(rect));
  expect(Math.abs(report.right - end)).toBeLessThanOrEqual(1);
  for (const gap of [ports.left - settings.right, report.left - ports.right]) {
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThanOrEqual(4);
  }
  const workspace = drawer.locator('.shell-workspace .shell-directory-toggle').first();
  expect(Math.round((await box(workspace)).height)).toBe(row);
  // The whole workspace row, its 「＋」 included; a session's 「⋯」 with its row.
  expect(Math.round((await box(drawer.locator('.shell-workspace > .shell-directory-head').first())).height)).toBe(row);
  expect(Math.round((await box(drawer.locator('.shell-session-item summary').first())).height)).toBe(row);
  const sessions = drawer.locator('.shell-session-row');
  expect(await sessions.count()).toBeGreaterThanOrEqual(2);
  expect(Math.round((await box(sessions.first())).height)).toBe(row);
  expect(Math.round(await top(sessions.nth(1)) - await top(sessions.nth(0)))).toBe(row);
  const css = (locator: Locator, inner: string, name: string) =>
    locator.evaluate((element, [selector, property]) => getComputedStyle(element.querySelector(selector!)!).getPropertyValue(property!), [inner, name]);
  expect(await css(workspace, '.shell-workspace-name', 'font-size')).toBe('14px');
  expect(await css(workspace, '.shell-workspace-name', 'font-weight')).toBe('500');
  expect(await css(sessions.first(), '.shell-session-title', 'font-size')).toBe('13px');
  expect(await css(sessions.first(), '.shell-session-title', 'font-weight')).toBe('400');
  // An icon button is 44 px wide.
  const width = (locator: Locator) => locator.evaluate(element => element.getBoundingClientRect().width);
  for (const button of await drawer.locator(':is(.shell-icon-button, .shell-group-menu summary):visible').all()) {
    expect(await width(button), String(button)).toBeGreaterThanOrEqual(iconWidth);
  }
  // A session's menu keeps a finger's rows: 删除 is one of them.
  await drawer.locator('.shell-session-item summary').first().click();
  const items = drawer.getByRole('menu').getByRole('menuitem');
  await expect(items).toHaveText(['重命名', '归档', '删除']);
  for (const item of await items.all()) expect(Math.round((await box(item)).height), String(item)).toBe(44);
  await page.keyboard.press('Escape');
  await expect(items.first()).toBeHidden();
  await page.screenshot({ path: info.outputPath(`drawer-${page.viewportSize()!.width}.png`), animations: 'disabled' });
});

test('the first session starts high: at most 160 px from the top of a 390 px phone @phone-390-only', async ({ page }) => {
  await signIn(page);
  await navButton(page).click();
  const first = rail(page).locator('.shell-session-row').first();
  await expect(first).toBeVisible();
  expect((await box(first)).top).toBeLessThanOrEqual(160);
});

// Once a page's name is wider than a quarter of the drawer, the four stand two by two.
test('the page links at the largest interface font stand in two rows, none cut, inside the drawer', async ({ page, request }, info) => {
  const largest = String(rangePreferences.uiFontSizeHighDpi.max) as `${number}`;
  expect((await request.post('/__fixture/reset', { data: { clientState: { uiFontSizeHighDpi: largest } } })).ok()).toBe(true);
  await signIn(page);
  await navButton(page).click();
  const drawer = rail(page);
  await expect(drawer).toBeVisible();
  const edge = await drawer.evaluate(element => element.getBoundingClientRect().right);
  const links = pages.map(name => drawer.getByRole('button', { name, exact: true }));
  await expect(links[0]).toHaveCSS('font-size', `${largest}px`);
  const cells = await Promise.all(links.map(link => link.evaluate(element => {
    const { top, left, right, bottom } = element.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(element.querySelector('.shell-rail-label')!);
    const text = range.getBoundingClientRect();
    return { top, left, right, bottom, lines: range.getClientRects().length, icon: element.querySelector('svg')!.getBoundingClientRect().left,
      text: { top: text.top, right: text.right, bottom: text.bottom } };
  })));
  for (const [at, cell] of cells.entries()) {
    expect(cell.lines, pages[at]).toBe(1);
    expect(cell.icon, pages[at]).toBeGreaterThanOrEqual(cell.left);
    expect(cell.text.right, pages[at]).toBeLessThanOrEqual(cell.right);
    expect(cell.text.top, pages[at]).toBeGreaterThanOrEqual(cell.top);
    expect(cell.text.bottom, pages[at]).toBeLessThanOrEqual(cell.bottom);
    expect(cell.right, pages[at]).toBeLessThanOrEqual(edge);
  }
  expect(cells.map(cell => Math.round(cell.top - cells[0].top))).toEqual([0, 0, 1, 1].map(line => line * Math.round(cells[0].bottom - cells[0].top)));
  await page.screenshot({ path: info.outputPath(`drawer-largest-${page.viewportSize()!.width}.png`), animations: 'disabled' });
});

test('the phone apps keep their safe areas: the bar sits below the status bar at its shorter height @phone-390-only', async ({ page }) => {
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

test('a tab held for half a second is dragged, a swipe still scrolls the tab bar', async ({ page, request }) => {
  const titles = [1, 2, 3, 4, 5].map(n => `第 ${n} 个会话的标题写得长一些`);
  expect((await request.post('/__fixture/reset', { data: { sessions: tabSessions(titles) } })).ok()).toBe(true);
  await signIn(page);
  for (const title of titles) {
    await navButton(page).click();
    await rail(page).getByTitle(title, { exact: true }).click();
    await expect(rail(page)).toBeHidden();
  }
  const bar = page.locator('.pane-tabs');
  const tab = (n: number) => bar.getByRole('tab', { name: titles[n - 1], exact: true });
  const order = async () => (await bar.locator('.pane-tab-title').allTextContents()).map(title => titles.indexOf(title) + 1).join(' ');
  const scrolled = () => bar.evaluate(node => node.scrollLeft);
  const scroll = (left: number) => bar.evaluate((node, left) => { node.scrollLeft = left; }, left);
  const { x, y, width, height } = (await bar.boundingBox())!;
  const middle = y + height / 2;
  await scroll(0);
  await (await dragTab(page, tab(2), { x: x + 30, y: middle }, 0))();
  await expect.poll(scrolled).toBeGreaterThan(50);
  expect(await order()).toBe('1 2 3 4 5');

  await scroll(0);
  await page.waitForTimeout(300);
  await tab(1).tap();
  await expect(tab(1)).toHaveAttribute('aria-selected', 'true');
  expect(await order()).toBe('1 2 3 4 5');

  // Held, then moved: the bar stays and the tab goes.
  const release = await dragTab(page, tab(2), { x: x + 30, y: middle }, 700);
  expect(await scrolled()).toBe(0);
  await expect(bar.locator('.pane-drop')).toHaveCount(1);
  await expect(bar.locator('.pane-tab').nth(1)).toHaveCSS('opacity', '0.5');
  await release();
  await expect.poll(order).toBe('2 1 3 4 5');
  await expect(tab(2)).toHaveAttribute('aria-selected', 'true');
  // At the bar's end it scrolls on under the finger.
  const further = await dragTab(page, tab(2), { x: x + width - 4, y: middle }, 700);
  expect(await scrolled()).toBeGreaterThan(0);
  await further();
  await expect.poll(order).not.toBe('2 1 3 4 5');
  const kept = await order();
  await page.waitForTimeout(600); // the layout saves 300 ms after a change
  await page.reload();
  await expect(bar.getByRole('tab')).toHaveCount(5, { timeout: 20_000 });
  expect(await order()).toBe(kept);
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
