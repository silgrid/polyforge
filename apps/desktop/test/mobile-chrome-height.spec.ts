// carries: apps/desktop/src/renderer/app-shell.css, packages/ui/src/session/SessionPanes.tsx, packages/ui/src/session/tab-drag.ts, packages/ui/src/session/session-panes.css, packages/ui/src/workitem/work-items-view.css, packages/ui/src/session/session-view.css
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { fakeAndroidApp } from './fake-bridges.ts';
import { button, expectFinger } from './finger-target.ts';
import { rangePreferences } from '@polyforge/ui/kit/state';
import { signIn } from './page-fixture.ts';
import { checkTabs, dragTab, longTitles, setScale, tabSessions } from './session-tabs.ts';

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

async function signInByTouch(page: Page) {
  await signIn(page);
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
  await signInByTouch(page);
  await openSession(page);
  const topbar = page.locator('.shell-topbar');
  expect((await box(topbar)).height).toBe(shorter(before.topbar));
  await controlsInside(topbar, page.locator('.shell-topbar :is(.shell-mobile-nav, .shell-top-tools .shell-icon-button, .shell-station-menu summary)'),
    shorter(before.topControl));
  const widths = await page.locator('.shell-top-tools .shell-icon-button').evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().width));
  expect(widths).toEqual([36, 36, 36, 36, 36, 36]);
  expect((await page.locator('.shell-mobile-nav').boundingBox())!.width).toBe(44);
  await expect(page.locator('.shell-topbar .shell-top-title')).toHaveCount(0);
  const tabbar = page.locator('.pane-tabbar');
  expect((await box(tabbar)).height).toBe(shorter(before.tabbar));
  expect((await box(tabbar)).top).toBe((await box(topbar)).bottom);
  await controlsInside(tabbar, tabbar.locator('.pane-tab-add'), shorter(before.tabControl));
  await controlsInside(tabbar, tabbar.locator(':is(.pane-tab-select, .pane-tab-close)'));
});

test('every side panel tab header shrinks with the session tab bar @phone-390-only', async ({ page }) => {
  await signInByTouch(page);
  await openSession(page);
  const tabbar = await box(page.locator('.pane-tabbar'));
  for (const [name, header] of [['运行中的工作流', '.jobs-pane > header'], ['工单队列', '.jobs-pane > header'], ['团队消息', '.team-messages > header'], ['文件', '.shell-files-panel > header']] as const) {
    await tool(page, name).click();
    const head = page.locator(header);
    await expect(head).toBeVisible();
    expect((await box(head)).height, name).toBe(shorter(before.tabbar));
    expect((await box(head)).top, name).toBe(tabbar.top);
    await controlsInside(head, head.locator('[role="tab"], .shell-icon-button'));
  }
});

test('the work page\'s 工单/任务 tabs are 32 px tall and pressed over 44 @phone-390-only', async ({ page }) => {
  await signInByTouch(page);
  await navButton(page).click();
  await rail(page).getByRole('button', { name: '工单入口' }).click();
  const tabs = page.getByRole('navigation', { name: '工作分类' });
  await expect(tabs).toBeVisible();
  expect((await box(tabs)).height).toBe(36);
  await controlsInside(tabs, tabs.getByRole('button'), 32);
  for (const tab of await tabs.getByRole('button').all()) await expectFinger(tab, button);
});

const row = 36;
const titleRow = 32;
const agentRow = 28;
const footIcon = 40;
const iconWidth = 44;
const pageRow = 36;
const cards = [['大盘', '工单入口', '记忆'], ['技能', '智能体', '工作流', '自动化']];
const cardButton = (drawer: Locator, name: string) => name === '自动化'
  ? drawer.getByRole('button', { name: /^自动化/ })
  : drawer.getByRole('button', { name, exact: true });
test('the drawer\'s rows: top pages and abilities share a 4-column horizontal grid at 36 px with no 能力 title, agents header 32 px, workspaces and sessions 36 px, section titles 32 px, the foot 40 px', async ({ page }, info) => {
  await signInByTouch(page);
  await navButton(page).click();
  const drawer = rail(page);
  await expect(drawer).toBeVisible();
  const top = async (locator: Locator) => (await box(locator)).top;
  const rect = (locator: Locator) => locator.evaluate(element => element.getBoundingClientRect().toJSON() as DOMRect);
  const brand = await box(drawer.locator('.shell-brand'));
  expect(brand.height).toBe(42);
  await expect(drawer.getByRole('button', { name: 'polyforge', exact: true })).toHaveCount(0);
  await expect(drawer.getByRole('region', { name: 'polyforge', exact: true })).toHaveCount(0);
  await expect(drawer.getByRole('button', { name: '能力', exact: true })).toHaveCount(0);
  const abilityCard = drawer.getByRole('region', { name: '能力', exact: true });
  await expect(abilityCard.locator('.shell-projects-heading')).toHaveCount(0);
  await expect(abilityCard.getByText('能力', { exact: true })).toHaveCount(0);
  const rows = await Promise.all(cards.map(pages => Promise.all(pages.map(name =>
    rect(cardButton(drawer, name))))));
  for (const [card, cells] of rows.entries()) {
    for (const [at, cell] of cells.entries()) {
      const name = cards[card][at];
      expect(Math.round(cell.height), name).toBe(pageRow);
      expect(cell.top, name).toBe(cells[0].top);
      expect(Math.abs(cell.width - cells[0].width), name).toBeLessThanOrEqual(1);
      if (at) expect(Math.abs(cell.left - cells[at - 1].right), name).toBeLessThanOrEqual(1);
    }
  }
  for (let col = 0; col < rows[0].length; col++) {
    expect(Math.abs(rows[0][col].left - rows[1][col].left), cards[0][col]).toBeLessThanOrEqual(1);
    expect(Math.abs(rows[0][col].width - rows[1][col].width), cards[0][col]).toBeLessThanOrEqual(1);
  }
  const links = cards.flat().map(name => cardButton(drawer, name));
  for (const link of links) {
    const [icon, label] = await Promise.all([rect(link.locator('svg')), rect(link.locator('.shell-rail-label'))]);
    expect(icon.right, String(link)).toBeLessThanOrEqual(label.left);
    expect(icon.bottom, String(link)).toBeGreaterThan(label.top);
    expect(label.bottom, String(link)).toBeGreaterThan(icon.top);
  }
  const divider = await drawer.locator('.shell-rail-top-links').evaluate(element => {
    const style = getComputedStyle(element);
    return { width: parseFloat(style.borderBottomWidth), style: style.borderBottomStyle };
  });
  expect(divider.width).toBeGreaterThan(0);
  expect(divider.width).toBeLessThanOrEqual(1);
  expect(divider.style).toBe('solid');
  expect(rows[0][0].top - brand.bottom).toBeGreaterThanOrEqual(0);
  expect(rows[0][0].top - brand.bottom).toBeLessThanOrEqual(1);
  expect(rows[1][0].top - rows[0][0].bottom).toBeGreaterThan(0);
  expect(rows[1][0].top - rows[0][0].bottom).toBeLessThanOrEqual(2);
  expect(await links[0].evaluate(element => getComputedStyle(element).fontSize)).toBe('12px');
  const glyphWidth = (locator: Locator) => locator.locator('svg').first().evaluate(element => element.getBoundingClientRect().width);
  expect(await glyphWidth(links[0])).toBe(await glyphWidth(drawer.locator('.shell-rail-footer').getByRole('button', { name: '设置', exact: true })));
  const heading = drawer.getByRole('button', { name: '工作空间', exact: true });
  expect(await top(heading) - rows[1][0].bottom).toBeGreaterThanOrEqual(0);
  expect(await top(heading) - rows[1][0].bottom).toBeLessThanOrEqual(2);
  for (const name of ['工作空间', '筛选会话', '添加工作空间', '对话', '新建对话']) {
    expect(Math.round((await box(drawer.getByRole('button', { name, exact: true }))).height), name).toBe(titleRow);
  }
  expect(Math.round((await box(heading.locator('..'))).height)).toBe(titleRow);
  const footer = drawer.locator('.shell-rail-footer');
  const refresh = drawer.locator('.shell-brand').getByRole('button', { name: '刷新页面', exact: true });
  await expect(refresh).toHaveAttribute('title', '刷新页面');
  const footNames = ['设置', '端口', '终端', '反馈问题'];
  const foot = footNames.map((_, at) => footer.getByRole('button').nth(at));
  await expect(footer.getByRole('button')).toHaveText(['', '', '', '']);
  for (const [at, button] of foot.entries()) {
    const { width, height } = await rect(button);
    expect([Math.round(width), Math.round(height)], `${at}`).toEqual([iconWidth, footIcon]);
    await expect(button).toHaveAccessibleName(footNames[at]);
    await expect(button).toHaveAttribute('title', footNames[at]);
  }
  const reload = await rect(refresh);
  expect([Math.round(reload.width), Math.round(reload.height)]).toEqual([iconWidth, footIcon]);
  const name = drawer.locator('.shell-brand-button');
  expect((await rect(name)).right).toBeLessThanOrEqual(reload.left);
  expect(await name.locator('.shell-brand-text').evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(reload.right).toBeLessThanOrEqual((await rect(drawer)).right);
  for (const button of foot) expect(await top(button)).toBe(await top(foot[0]));
  expect((await rect(foot[0])).top - await top(footer)).toBe(2);
  expect((await rect(foot[0])).bottom).toBe((await rect(drawer)).bottom);
  const end = await footer.evaluate(element => element.getBoundingClientRect().right - parseFloat(getComputedStyle(element).paddingRight));
  const [settings, ports, terminal, report] = await Promise.all(foot.map(rect));
  expect(Math.abs(report.right - end)).toBeLessThanOrEqual(1);
  for (const gap of [ports.left - settings.right, terminal.left - ports.right, report.left - terminal.right]) {
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThanOrEqual(4);
  }
  const agentsGroup = drawer.locator('.shell-agents-group');
  const agentsToggle = agentsGroup.locator('> .shell-directory-head > .shell-directory-toggle');
  expect(Math.round((await box(agentsToggle)).height)).toBe(titleRow);
  expect(Math.round((await box(agentsGroup.locator('> .shell-directory-head'))).height)).toBe(titleRow);
  await expect(agentsToggle.locator('.shell-workspace-tags')).toHaveCount(0);
  await expect(agentsToggle.getByText('智能体的会话都在这里')).toHaveCount(0);
  expect(await agentsToggle.locator('.shell-workspace-name').evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return range.getClientRects().length;
  })).toBe(1);
  const workspace = drawer.locator('.shell-workspace:not(.shell-agents-group) .shell-directory-toggle').first();
  expect(Math.round((await box(workspace)).height)).toBe(row);
  expect(Math.round((await box(drawer.locator('.shell-workspace:not(.shell-agents-group) > .shell-directory-head').first())).height)).toBe(row);
  expect(Math.round((await box(drawer.locator('.shell-session-item summary').first())).height)).toBe(row);
  const sessions = drawer.locator('.shell-session-row');
  expect(await sessions.count()).toBeGreaterThanOrEqual(2);
  expect(Math.round((await box(sessions.first())).height)).toBe(row);
  expect(Math.round(await top(sessions.nth(1)) - await top(sessions.nth(0)))).toBe(row);
  const css = (locator: Locator, inner: string, name: string) =>
    locator.evaluate((element, [selector, property]) => getComputedStyle(element.querySelector(selector!)!).getPropertyValue(property!), [inner, name]);
  expect(await css(workspace, '.shell-workspace-name', 'font-size')).toBe('14px');
  expect(await css(workspace, '.shell-workspace-name', 'font-weight')).toBe('500');
  expect(await sessions.first().evaluate(element => getComputedStyle(element).getPropertyValue('row-gap'))).toBe('2px');
  expect(await css(sessions.first(), '.shell-session-title', 'font-size')).toBe('13px');
  expect(await css(sessions.first(), '.shell-session-title', 'font-weight')).toBe('400');
  const width = (locator: Locator) => locator.evaluate(element => element.getBoundingClientRect().width);
  for (const button of await drawer.locator(':is(.shell-icon-button, .shell-group-menu summary):visible').all()) {
    expect(await width(button), String(button)).toBeGreaterThanOrEqual(iconWidth);
  }
  await drawer.locator('.shell-session-item summary').first().click();
  const items = drawer.getByRole('menu').getByRole('menuitem');
  await expect(items).toHaveText(['重命名', '固定', '重新加载插件和 MCP', '归档', '删除']);
  for (const item of await items.all()) expect(Math.round((await box(item)).height), String(item)).toBe(44);
  await page.keyboard.press('Escape');
  await expect(items.first()).toBeHidden();
  await drawer.locator('.shell-session-item summary').first().click();
  await items.filter({ hasText: '固定' }).click();
  const pinned = drawer.locator('.shell-session-item').filter({ has: page.getByTitle('已固定') });
  await expect(pinned.getByTitle('已固定')).toBeVisible();
  await expect(pinned.locator('summary')).toBeVisible();
  for (const item of [pinned, sessions.first(), sessions.nth(1)]) expect(Math.round((await box(item)).height)).toBe(row);
  await page.screenshot({ path: info.outputPath(`drawer-${page.viewportSize()!.width}.png`), animations: 'disabled' });
});

test('the first session starts high: at most 295 px from the top of a 390 px phone @phone-390-only', async ({ page }) => {
  await signInByTouch(page);
  await navButton(page).click();
  const first = rail(page).locator('.shell-session-row').first();
  await expect(first).toBeVisible();
  expect((await box(first)).top).toBeLessThanOrEqual(295);
});

test('with 5 agents (plain and with one on duty) on a 390 px phone, agent rows are 28 px, clickable, and the first workspace starts at most 330 px down @phone-390-only', async ({ page, request }, info) => {
  const baseAgents = [
    { id: 'watch', name: '代审' },
    { id: 'coder', name: '写代码' },
    { id: 'plan', name: '审方案' },
    { id: 'debug', name: '排查问题' },
    { id: 'docs', name: '写文档' },
  ];
  for (const withDuty of [false, true]) {
    const agents = baseAgents.map((agent, at) => ({ ...agent, ...(withDuty && at === 0 ? { onDuty: true } : {}) }));
    const sessions = [
      ...agents.map((agent, at) => ({ id: `ag-${at}`, name: `${agent.name}会话`, cwd: '/fixture/work', agent: { id: agent.id, name: agent.name } })),
      { id: 'plain-1', name: '普通会话', cwd: '/fixture/work' },
    ];
    expect((await request.post('/__fixture/reset', { data: {
      empty: true,
      agents,
      sessions,
      workspaces: {
        list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'public', projects: ['polyforge'] }] }],
        cells: [{ profile: 'public', state: 'serving', configHash: 'sha-1' }],
      },
    } })).ok()).toBe(true);
    await signInByTouch(page);
    await navButton(page).click();
    const drawer = rail(page);
    await expect(drawer).toBeVisible();
    const agentsToggle = drawer.locator('.shell-agents-group > .shell-directory-head > .shell-directory-toggle');
    await expect(agentsToggle).toBeVisible();
    expect(Math.round((await box(agentsToggle)).height), `duty=${withDuty}`).toBe(titleRow);
    await expect(agentsToggle.locator('.shell-workspace-tags')).toHaveCount(0);
    const rows = drawer.locator('.rail-agent-row');
    await expect(rows).toHaveCount(5);
    for (const agent of agents) {
      const item = drawer.locator(`[data-rail-agent="${agent.id}"]`);
      expect(Math.round((await box(item)).height), `${agent.id} duty=${withDuty}`).toBe(agentRow);
      await expect(item.locator('.rail-agent-face')).toBeVisible();
      await expect(item.locator('.rail-agent-name')).toHaveText(agent.name);
    }
    if (withDuty) {
      const dutyTag = drawer.locator('[data-rail-agent="watch"] .rail-agent-duty');
      await expect(dutyTag).toBeVisible();
      await expect(dutyTag).toHaveText('值守');
      await expect(drawer.locator('.shell-agents-group .shell-pins-line')).toBeVisible();
    }
    const firstWorkspace = drawer.locator('.shell-workspace:not(.shell-agents-group)').first();
    const firstWorkspaceToggle = firstWorkspace.locator('> .shell-directory-head > .shell-directory-toggle');
    expect(Math.round((await box(firstWorkspaceToggle)).height), `workspace duty=${withDuty}`).toBe(row);
    expect((await firstWorkspace.boundingBox())!.y, `first workspace top duty=${withDuty}`).toBeLessThanOrEqual(330);
    if (withDuty) {
      await page.screenshot({ path: info.outputPath('drawer-5-agents-duty-390.png'), animations: 'disabled' });
    }
    await drawer.locator('[data-rail-agent="watch"]').click();
    await expect(page.getByRole('dialog', { name: '代审的会话' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: '代审的会话' })).toHaveCount(0);
  }
});

test('the page links at the largest interface font stand in a row for each card, none cut, inside the drawer', async ({ page, request }, info) => {
  const largest = String(rangePreferences.uiFontSizeHighDpi.max) as `${number}`;
  expect((await request.post('/__fixture/reset', { data: { clientState: { uiFontSizeHighDpi: largest } } })).ok()).toBe(true);
  await signInByTouch(page);
  await navButton(page).click();
  const drawer = rail(page);
  await expect(drawer).toBeVisible();
  const edge = await drawer.evaluate(element => element.getBoundingClientRect().right);
  const pages = cards.flat();
  const links = pages.map(name => cardButton(drawer, name));
  await expect(links[0]).toHaveCSS('font-size', '13.5px');
  const cells = await Promise.all(links.map(link => link.evaluate(element => {
    const { top, left, right, bottom } = element.getBoundingClientRect();
    const iconRect = element.querySelector('svg')!.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(element.querySelector('.shell-rail-label')!);
    const text = range.getBoundingClientRect();
    return { top, left, right, bottom, lines: range.getClientRects().length, icon: iconRect.left, iconRight: iconRect.right,
      text: { left: text.left, top: text.top, right: text.right, bottom: text.bottom } };
  })));
  for (const [at, cell] of cells.entries()) {
    expect(cell.lines, pages[at]).toBe(1);
    expect(cell.icon, pages[at]).toBeGreaterThanOrEqual(cell.left);
    expect(cell.iconRight, pages[at]).toBeLessThanOrEqual(cell.text.left);
    expect(cell.text.right, pages[at]).toBeLessThanOrEqual(cell.right);
    expect(cell.text.top, pages[at]).toBeGreaterThanOrEqual(cell.top);
    expect(cell.text.bottom, pages[at]).toBeLessThanOrEqual(cell.bottom);
    expect(cell.right, pages[at]).toBeLessThanOrEqual(edge);
  }
  const [upper, lower] = [cells.slice(0, 3), cells.slice(3)];
  for (const row of [upper, lower]) {
    expect(new Set(row.map(cell => cell.top)).size).toBe(1);
    for (let at = 1; at < row.length; at++) {
      expect(row[at].left).toBeGreaterThanOrEqual(row[at - 1].right - 0.5);
    }
  }
  for (let col = 0; col < upper.length; col++) {
    expect(Math.abs(upper[col].left - lower[col].left), pages[col]).toBeLessThanOrEqual(1);
  }
  expect(lower[0].top).toBeGreaterThanOrEqual(upper[0].bottom);
  await page.screenshot({ path: info.outputPath(`drawer-largest-${page.viewportSize()!.width}.png`), animations: 'disabled' });
});

test('the phone apps keep their safe areas: the bar sits below the status bar at its shorter height @phone-390-only', async ({ page }) => {
  await fakeAndroidApp(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34, left: 0, right: 0 } });
  await signInByTouch(page);
  await expect(page.locator('html')).toHaveAttribute('data-shell', 'android');
  expect(await page.locator('.app-shell').evaluate(element => getComputedStyle(element).paddingTop)).toBe('59px');
  const topbar = await box(page.locator('.shell-topbar'));
  expect(topbar).toEqual({ top: 59, bottom: 59 + shorter(before.topbar), height: shorter(before.topbar) });
  expect((await box(page.locator('.pane-tabbar'))).top).toBe(topbar.bottom);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, bottom: 0, left: 0, right: 0 } });
  expect((await box(page.locator('.shell-topbar'))).top).toBe(0);
});

test('a session tab is at most 140 px wide on a phone and grows with the interface font, with no icon', async ({ page, request }, info) => {
  const titles = [...longTitles, '你好，查天气'];
  expect((await request.post('/__fixture/reset', { data: { clientState: { uiFontSizeHighDpi: '12' }, sessions: tabSessions(titles) } })).ok()).toBe(true);
  await signInByTouch(page);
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
  await signInByTouch(page);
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

  const release = await dragTab(page, tab(2), { x: x + 30, y: middle }, 700);
  expect(await scrolled()).toBe(0);
  await expect(bar.locator('.pane-drop')).toHaveCount(1);
  await expect(bar.locator('.pane-tab').nth(1)).toHaveCSS('opacity', '0.5');
  await release();
  await expect.poll(order).toBe('2 1 3 4 5');
  await expect(tab(2)).toHaveAttribute('aria-selected', 'true');
  const further = await dragTab(page, tab(2), { x: x + width - 4, y: middle }, 700);
  expect(await scrolled()).toBeGreaterThan(0);
  await further();
  await expect.poll(order).not.toBe('2 1 3 4 5');
  const kept = await order();
  await page.waitForTimeout(600);
  await page.reload();
  await expect(bar.getByRole('tab')).toHaveCount(5, { timeout: 20_000 });
  expect(await order()).toBe(kept);
});

test('the row under the message box is 32 px, its chips 30 px tall and a finger wide', async ({ page }) => {
  await signInByTouch(page);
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
