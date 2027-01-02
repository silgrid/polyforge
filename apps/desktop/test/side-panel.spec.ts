// carries: packages/ui/src/kit/SidePanelTabs.tsx, packages/ui/src/kit/side-panel-tabs.css, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/app-shell.css, packages/ui/src/session/session-panes.css, packages/ui/src/execution/RunPane.tsx, packages/ui/src/execution/jobs-pane.css, packages/ui/src/files/WorkspaceShell.tsx, packages/ui/src/files/workspace-shell.css, packages/ui/src/files/FileExplorer.tsx, packages/ui/src/files/file-explorer.css
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { signIn as enter } from './page-fixture.ts';
import { routeFiles } from './file-explorer-fixture.ts';
import { chooseTheme } from './theme-mist-fixture.ts';
import { buildDashboardFixture, routeDashboardFixture } from './dashboard-fixture.ts';
import { fakeAndroidApp } from './fake-bridges.ts';
import { openPane, queueCard, queueWorld, stepCell, stepFlyout, world } from './run-world.ts';

const tool = (page: Page, name: string) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name, exact: true });
const panel = (page: Page, name: string) => page.getByRole('complementary', { name, exact: true });
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const height = (page: Page, selector: string) => page.locator(selector).first().evaluate(element => element.getBoundingClientRect().height);
const headers = {
  jobs: '.jobs-pane > header', files: '.shell-files-panel header.side-tabs-head', messages: '.team-messages > header',
} as const;
const toolLabels = { jobs: '运行中的工作流', files: '文件', messages: '团队消息' } as const;
const panelLabels = { jobs: '运行中的工作流', files: '文件', messages: '团队消息' } as const;

async function signIn(page: Page) {
  await enter(page);
  await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
  await expect(page.locator('.conversation-pane[data-session="seed-pi"]')).toBeVisible();
}

test.use({ viewport: { width: 1440, height: 980 }, launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });
test.beforeEach(async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack' } })).ok()).toBe(true);
  await routeFiles(page);
});

test('the session tab bar and every side panel header share one 32px height', async ({ page }) => {
  await signIn(page);
  expect(await height(page, '.shell-topbar')).toBe(42);
  expect(await height(page, '.pane-tabbar')).toBe(32);
  for (const which of ['jobs', 'files', 'messages'] as const) {
    if (await tool(page, toolLabels[which]).getAttribute('aria-expanded') !== 'true') await tool(page, toolLabels[which]).click();
    await expect(panel(page, panelLabels[which])).toBeVisible();
    expect(await height(page, headers[which]), which).toBe(32);
    const [bar, head] = await Promise.all(['.pane-tabbar', headers[which]].map(selector =>
      page.locator(selector).first().evaluate(element => element.getBoundingClientRect().bottom)));
    expect(head, which).toBe(bar);
    if (which !== 'files') continue;
    expect(await height(page, '.file-ide-tree-head')).toBe(32);
    expect(await page.locator('.file-ide-tree-head').evaluate(element => element.getBoundingClientRect().bottom)).toBe(bar);
  }
});

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true });
  test('the tab bar and the side panel headers grow to 42px together', async ({ page }) => {
    await signIn(page);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    expect(await height(page, '.pane-tabbar')).toBe(42);
    expect(await height(page, headers.jobs)).toBe(42);
    await tool(page, '文件').click();
    expect(await height(page, headers.files)).toBe(42);
    expect(await height(page, '.file-ide-tree-head')).toBe(42);
  });
});

test('each category has its own row of tabs; Shell keeps its terminal across categories and sessions', async ({ page }) => {
  const shellRequests: { type?: string; channel?: string; session?: string }[] = [];
  const closed: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (/^\/api\/stream\/[\w-]+\/shell$/.test(path)) shellRequests.push(request.postDataJSON());
    if (/^\/api\/stream\/[\w-]+\/close$/.test(path)) closed.push(request.postDataJSON().channel);
  });
  await signIn(page);
  const jobs = panel(page, '运行中的工作流');
  await expect(jobs.getByRole('heading', { level: 2, name: /^运行中的工作流/ })).toBeVisible();
  await expect(jobs.getByRole('tab')).toHaveCount(0);

  await tool(page, '文件').click();
  await expect(jobs).toBeHidden();
  await expect(panel(page, '文件').getByRole('navigation', { name: '项目文件树' })).toBeVisible();
  await expect(panel(page, '文件').getByRole('tablist', { name: '文件标签' }).getByRole('tab')).toHaveCount(0);

  const termButton = rail(page).locator('.shell-rail-footer').getByRole('button', { name: '终端', exact: true });
  await termButton.click();
  const shell = panel(page, '终端');
  await expect(shell.getByRole('tablist', { name: '终端' }).getByRole('tab')).toHaveText([/^终端 1/]);
  await expect(shell.getByRole('status')).toHaveText('已连接');
  await expect(shell.locator('.xterm-rows')).toContainText('~ $');
  const opened = shellRequests.filter(body => body.type === 'open');
  expect(opened).toHaveLength(1);
  expect(opened[0].session).toBeUndefined();
  await shell.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('echo kept');
  await expect(shell.locator('.xterm-rows')).toContainText('echo kept');

  await tool(page, '运行中的工作流').click();
  await expect(shell).toBeVisible();
  await expect(jobs).toBeVisible();
  await tool(page, '文件').click();
  await expect(shell).toBeVisible();
  await expect(panel(page, '文件')).toBeVisible();
  await expect(shell.locator('.xterm-rows')).toContainText('echo kept');
  await shell.getByRole('button', { name: '收起终端（进程继续运行）', exact: true }).click();
  await expect(shell).toBeHidden();
  await rail(page).getByRole('button', { name: 'Claude 历史' }).click();
  await termButton.click();
  await expect(shell.locator('.xterm-rows')).toContainText('echo kept');
  await expect(shell.getByRole('status')).toHaveText('已连接');
  expect(shellRequests.filter(body => body.type === 'open')).toHaveLength(1);
  expect(closed).not.toContain(opened[0].channel);
  await shell.getByRole('button', { name: '关闭终端 1（结束其中的进程）', exact: true }).click();
  await expect.poll(() => closed).toContain(opened[0].channel);
  const start = shell.locator('.workspace-shell-empty').getByRole('button', { name: '新建终端', exact: true });
  await start.hover();
  await expect(start).toHaveCSS('background-color', 'rgb(48, 62, 82)');
  await expect(start).toHaveCSS('color', 'rgb(226, 234, 247)');
  expect(shellRequests.filter(body => body.type === 'open')).toHaveLength(1);
});

const rectOf = (locator: Locator) => locator.evaluate(node => {
  const { left, right, top, bottom, width, height } = node.getBoundingClientRect();
  return { left, right, top, bottom, width, height };
});
const scrollMetrics = (locator: Locator) => locator.evaluate((node: HTMLElement) => ({
  scrollLeft: node.scrollLeft,
  scrollTop: node.scrollTop,
  scrollWidth: node.scrollWidth,
  clientWidth: node.clientWidth,
  offsetWidth: node.offsetWidth,
  clientHeight: node.clientHeight,
  offsetHeight: node.offsetHeight,
}));

test('across wide windows the right panel floats with shadow, persists dragged width without covering the rail, and never shifts center layout or scroll', async ({ page, request }) => {
  const longText = '这是一段足够长的消息正文，用来在右侧栏开关和拖动宽度时验证折行高度与滚动位置不会发生变化。'.repeat(6);
  const longHistory = Array.from({ length: 18 }, (_, index) => [
    { role: 'user', content: [{ type: 'text', text: `第 ${index + 1} 问：${longText}` }], timestamp: Date.now() - 60_000 + index * 2 },
    { role: 'assistant', content: [{ type: 'text', text: `第 ${index + 1} 答：${longText}` }], timestamp: Date.now() - 60_000 + index * 2 + 1 },
  ]).flat();
  expect((await request.post('/__fixture/reset', { data: {
    jobMode: 'ack',
    sessions: [{ id: 'wrap-chat', name: '折行对话', cwd: '/fixture/work', context: longHistory }],
  } })).ok()).toBe(true);
  await enter(page);
  await rail(page).getByRole('button', { name: '折行对话', exact: false }).click();
  await expect(page.locator('.conversation-pane[data-session="wrap-chat"]')).toBeVisible();

  const slot = page.locator('#workstation-panels');
  const center = page.locator('.shell-center');
  const thread = page.locator('.conversation-pane[data-selected="true"] .session-thread');
  const bubble = thread.locator('.session-message-body').first();

  for (const width of [1280, 1440, 1920, 2560]) {
    await page.setViewportSize({ width, height: 900 });
    if (await tool(page, '运行中的工作流').getAttribute('aria-expanded') === 'true') {
      await tool(page, '运行中的工作流').click();
      await expect(slot).toBeHidden();
    }
    await thread.evaluate(node => { node.scrollTop = 240; });
    const closedCenter = Math.round((await rectOf(center)).width);
    const closedBubble = Math.round((await rectOf(bubble)).height);
    const closedScroll = await thread.evaluate(node => node.scrollTop);

    await tool(page, '运行中的工作流').click();
    await expect(slot).toBeVisible();
    const [panelBox, railBox] = [await rectOf(slot), await rectOf(rail(page))];
    expect(await slot.evaluate(node => getComputedStyle(node).boxShadow), String(width)).not.toBe('none');
    expect(Math.abs(panelBox.right - width), String(width)).toBeLessThanOrEqual(1);
    expect(panelBox.left, String(width)).toBeGreaterThanOrEqual(railBox.right);
    expect(Math.round((await rectOf(center)).width), String(width)).toBe(closedCenter);
    expect(Math.round((await rectOf(bubble)).height), String(width)).toBe(closedBubble);
    expect(await thread.evaluate(node => node.scrollTop), String(width)).toBe(closedScroll);

    if (width === 1440) {
      const handle = await rectOf(page.getByRole('separator', { name: '调整右栏宽度', exact: true }));
      await page.mouse.move(handle.left + handle.width / 2, handle.top + 100);
      await page.mouse.down();
      await page.mouse.move(handle.left - 120, handle.top + 100, { steps: 6 });
      await page.mouse.up();
      const draggedWidth = Math.round((await rectOf(slot)).width);
      expect(draggedWidth).toBeGreaterThan(640);
      expect((await rectOf(slot)).left).toBeGreaterThanOrEqual((await rectOf(rail(page))).right);
      expect(Math.round((await rectOf(center)).width)).toBe(closedCenter);
      expect(Math.round((await rectOf(bubble)).height)).toBe(closedBubble);
      expect(await thread.evaluate(node => node.scrollTop)).toBe(closedScroll);

      await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.rightSidebarWidth).toBe(draggedWidth);
      await page.reload();
      await expect(slot).toBeVisible();
      expect(Math.round((await rectOf(slot)).width)).toBe(draggedWidth);
      await thread.evaluate(node => { node.scrollTop = 240; });
    }

    await tool(page, '运行中的工作流').click();
    await expect(slot).toBeHidden();
    expect(Math.round((await rectOf(center)).width), String(width)).toBe(closedCenter);
    expect(Math.round((await rectOf(bubble)).height), String(width)).toBe(closedBubble);
    expect(await thread.evaluate(node => node.scrollTop), String(width)).toBe(closedScroll);
  }
});

test('floating right panel adds horizontal scroll across single pane, split panes and center pages, aligns right edges, reveals covered targets, and restores scroll on close', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await signIn(page);
  const slot = page.locator('#workstation-panels');
  const viewport = page.locator('.pane-viewport');
  const canvas = page.locator('.pane-canvas');

  await tool(page, '运行中的工作流').click();
  await expect(slot).toBeHidden();
  const closedSingle = await scrollMetrics(viewport);
  expect(closedSingle.scrollWidth).toBe(closedSingle.clientWidth);
  expect(closedSingle.scrollLeft).toBe(0);

  await tool(page, '运行中的工作流').click();
  await expect(slot).toBeVisible();
  const panelWidth = Math.round((await rectOf(slot)).width);
  const openSingle = await scrollMetrics(viewport);
  expect(Math.abs(openSingle.scrollWidth - openSingle.clientWidth - panelWidth)).toBeLessThanOrEqual(1);

  const vpBox = await rectOf(viewport);
  await page.mouse.move(vpBox.left + 80, vpBox.top + 80);
  await page.mouse.wheel(panelWidth + 200, 0);
  await expect.poll(async () => Math.abs((await rectOf(canvas)).right - (await rectOf(slot)).left)).toBeLessThanOrEqual(1);

  await page.mouse.wheel(-(panelWidth + 200), 0);
  await expect.poll(async () => (await scrollMetrics(viewport)).scrollLeft).toBe(0);
  await page.keyboard.down('Shift');
  await page.mouse.wheel(0, panelWidth + 200);
  await page.keyboard.up('Shift');
  await expect.poll(async () => Math.abs((await rectOf(canvas)).right - (await rectOf(slot)).left)).toBeLessThanOrEqual(1);

  const send = page.locator('.conversation-pane[data-selected="true"]').getByRole('button', { name: '发送', exact: true });
  expect((await rectOf(send)).right).toBeLessThanOrEqual((await rectOf(slot)).left + 1);
  const box = page.locator('.conversation-pane[data-selected="true"]').getByRole('textbox', { name: '消息', exact: true });
  await box.fill('覆盖后的发送');
  await send.click();
  await expect(page.locator('.conversation-pane[data-selected="true"] [data-streaming]')).toBeVisible();
  expect((await page.request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);

  await viewport.evaluate(node => { node.scrollLeft = 0; });
  await box.click({ position: { x: 20, y: 12 } });
  await page.keyboard.type('a'.repeat(90));
  await expect.poll(async () => (await scrollMetrics(viewport)).scrollLeft).toBeGreaterThan(0);

  await viewport.evaluate(node => { node.scrollLeft = 0; });
  await send.focus();
  await expect.poll(async () => (await rectOf(send)).right).toBeLessThanOrEqual((await rectOf(slot)).left + 1);

  await tool(page, '运行中的工作流').click();
  await expect(slot).toBeHidden();
  await expect.poll(async () => (await scrollMetrics(viewport)).scrollLeft).toBe(0);
  const afterClose = await scrollMetrics(viewport);
  expect(afterClose.scrollWidth).toBe(afterClose.clientWidth);

  const firstPane = page.locator('.conversation-pane').first();
  await firstPane.locator('summary[aria-label="窗格布局"]').click();
  await firstPane.getByRole('button', { name: '左右分屏', exact: true }).click();
  await expect(page.locator('.conversation-pane')).toHaveCount(2);
  await viewport.evaluate(node => { node.scrollLeft = 60; });
  expect((await scrollMetrics(viewport)).scrollLeft).toBe(60);

  await tool(page, '运行中的工作流').click();
  await expect(slot).toBeVisible();
  await page.mouse.move(vpBox.left + 80, vpBox.top + 80);
  await page.mouse.wheel(2000, 0);
  await expect.poll(async () => Math.abs((await rectOf(canvas)).right - (await rectOf(slot)).left)).toBeLessThanOrEqual(1);
  const rightClose = page.locator('.conversation-pane').nth(1).getByRole('button', { name: '关闭窗格', exact: true });
  expect((await rectOf(rightClose)).right).toBeLessThanOrEqual((await rectOf(slot)).left + 1);

  await tool(page, '运行中的工作流').click();
  await expect(slot).toBeHidden();
  await expect.poll(async () => (await scrollMetrics(viewport)).scrollLeft).toBe(60);

  await viewport.evaluate(node => { node.scrollLeft = 0; });
  await tool(page, '运行中的工作流').click();
  await page.mouse.move(vpBox.left + 80, vpBox.top + 80);
  await page.mouse.wheel(2000, 0);
  await expect.poll(async () => (await scrollMetrics(viewport)).scrollLeft).toBeGreaterThan(200);
  await tool(page, '运行中的工作流').click();
  await expect.poll(async () => (await scrollMetrics(viewport)).scrollLeft).toBe(0);

  for (const name of ['大盘', '工单入口', '记忆', '工作流'] as const) {
    await rail(page).getByRole('button', { name, exact: true }).click();
    const scroller = page.locator('.shell-center-scroll');
    const inner = page.locator('.shell-center-page');
    await expect(inner).toBeVisible();
    if (await tool(page, '运行中的工作流').getAttribute('aria-expanded') === 'true') {
      await tool(page, '运行中的工作流').click();
      await expect(slot).toBeHidden();
    }
    const closedPage = await scrollMetrics(scroller);
    expect(closedPage.scrollWidth, name).toBe(closedPage.clientWidth);

    await tool(page, '运行中的工作流').click();
    await expect(slot).toBeVisible();
    const openWidth = Math.round((await rectOf(slot)).width);
    const openPage = await scrollMetrics(scroller);
    expect(Math.abs(openPage.scrollWidth - openPage.clientWidth - openWidth), name).toBeLessThanOrEqual(1);
    const scrollerBox = await rectOf(scroller);
    await page.mouse.move(scrollerBox.left + 80, scrollerBox.top + 80);
    await page.mouse.wheel(openWidth + 200, 0);
    await expect.poll(async () => Math.abs((await rectOf(inner)).right - (await rectOf(slot)).left), { message: name }).toBeLessThanOrEqual(1);

    await tool(page, '运行中的工作流').click();
    await expect(slot).toBeHidden();
    await expect.poll(async () => (await scrollMetrics(scroller)).scrollLeft).toBe(0);
  }
});

test('Top Layer pane layout menu renders above the floating right panel without elevating the pane', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await signIn(page);
  const slot = page.locator('#workstation-panels');
  const viewport = page.locator('.pane-viewport');
  const pane = page.locator('.conversation-pane[data-selected="true"]');
  await expect(slot).toBeVisible();

  await viewport.evaluate(node => { node.scrollLeft = node.scrollWidth; });
  await pane.locator('summary[aria-label="窗格布局"]').click();
  const menu = pane.locator('.pane-layout-menu .pane-menu-popover');
  await expect(menu).toBeVisible();
  expect(await menu.evaluate(node => node.matches(':popover-open'))).toBe(true);
  await expect(pane.locator('xpath=..')).toHaveCSS('z-index', 'auto');

  await viewport.evaluate(node => { node.scrollLeft = Math.max(0, node.scrollLeft - 100); });
  await expect.poll(async () => (await rectOf(menu)).right - (await rectOf(slot)).left).toBeGreaterThan(20);
  const [menuBox, panelBox] = [await rectOf(menu), await rectOf(slot)];
  expect(await page.evaluate(({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest('.pane-menu-popover')),
    { x: panelBox.left + 15, y: menuBox.top + menuBox.height / 2 })).toBe(true);
  expect(await page.evaluate(({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest('#workstation-panels')),
    { x: panelBox.left + 15, y: menuBox.bottom + 40 })).toBe(true);

  await menu.getByRole('button', { name: '左右分屏', exact: true }).click();
  await expect(page.locator('.conversation-pane')).toHaveCount(2);
});

test('opening a pane layout or switcher menu fires a single popover toggle event', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  await signIn(page);
  if (await tool(page, '运行中的工作流').getAttribute('aria-expanded') !== 'true') {
    await tool(page, '运行中的工作流').click();
  }
  await expect(page.locator('#workstation-panels')).toBeVisible();

  await page.evaluate(() => {
    (window as unknown as { __panePopToggles: number }).__panePopToggles = 0;
    document.addEventListener('toggle', event => {
      if (event.target instanceof Element && event.target.matches('.pane-menu-popover')) {
        (window as unknown as { __panePopToggles: number }).__panePopToggles++;
      }
    }, true);
  });
  const summary = page.locator('.conversation-pane[data-selected="true"] summary[aria-label="窗格布局"]');
  await summary.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.pane-menu-popover:popover-open')).toBeVisible();
  await page.evaluate(() => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(ok)))));
  expect(await page.evaluate(() => (window as unknown as { __panePopToggles: number }).__panePopToggles)).toBe(1);
  await page.keyboard.press('Escape');
  await expect(page.locator('.pane-menu-popover:popover-open')).toHaveCount(0);

  await tool(page, '运行中的工作流').click();
  await expect(page.locator('#workstation-panels')).toBeHidden();
  await summary.click();
  await page.locator('.pane-layout-menu .pane-menu-popover').getByRole('button', { name: '左右分屏', exact: true }).click();
  await expect(page.locator('.conversation-pane')).toHaveCount(2);

  await page.setViewportSize({ width: 700, height: 800 });
  const switcher = page.locator('.conversation-pane[data-selected="true"] summary[aria-label="切换会话窗格"]');
  await expect(switcher).toBeVisible();
  await page.evaluate(() => { (window as unknown as { __panePopToggles: number }).__panePopToggles = 0; });
  await switcher.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.pane-switcher .pane-menu-popover:popover-open')).toBeVisible();
  await page.evaluate(() => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(ok)))));
  expect(await page.evaluate(() => (window as unknown as { __panePopToggles: number }).__panePopToggles)).toBe(1);
  await page.keyboard.press('Escape');
  await expect(page.locator('.pane-switcher .pane-menu-popover:popover-open')).toHaveCount(0);
});

test('keyboard ArrowRight and ArrowLeft tab navigation reveals focused tabs under the 460 px floating panel and restores scroll on close', async ({ page, request }) => {
  const sessions = Array.from({ length: 3 }, (_, i) => ({ id: `tab-nav-${i}`, name: `会话测试第${i}个标题足够长`, cwd: '/fixture/work' }));
  expect((await request.post('/__fixture/reset', { data: { sessions, jobMode: 'ack' } })).ok()).toBe(true);
  await page.setViewportSize({ width: 900, height: 800 });
  await enter(page);
  for (const row of sessions) await rail(page).getByRole('button', { name: row.name }).first().click();

  const slot = page.locator('#workstation-panels');
  const viewport = page.locator('.pane-viewport');
  await tool(page, '运行中的工作流').click();
  await expect(slot).toBeVisible();

  const tabs = page.locator('.pane-tab-select');
  await tabs.first().focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');

  const checkFocusedTab = async (expectedName: string) => {
    const facts = await page.evaluate(() => {
      const tab = document.activeElement as HTMLElement;
      const r = tab.getBoundingClientRect();
      const vp = document.querySelector<HTMLElement>('.pane-viewport')!;
      const panel = document.querySelector<HTMLElement>('#workstation-panels')!;
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        text: tab.textContent,
        left: r.left,
        right: r.right,
        visibleLeft: vp.getBoundingClientRect().left,
        panelLeft: panel.getBoundingClientRect().left,
        scrollLeft: vp.scrollLeft,
        hitTab: Boolean(hit?.closest('[role="tab"]')),
        hitPanel: Boolean(hit?.closest('#workstation-panels')),
      };
    });
    expect(facts.text).toBe(expectedName);
    expect(facts.left).toBeGreaterThanOrEqual(facts.visibleLeft - 1);
    expect(facts.right).toBeLessThanOrEqual(facts.panelLeft + 1);
    expect(facts.hitTab).toBe(true);
    expect(facts.hitPanel).toBe(false);
    return facts;
  };

  const tab3 = await checkFocusedTab(sessions[2]!.name);
  expect(tab3.scrollLeft).toBeGreaterThan(0);

  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await checkFocusedTab(sessions[0]!.name);

  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  expect((await checkFocusedTab(sessions[2]!.name)).scrollLeft).toBeGreaterThan(0);

  await tool(page, '运行中的工作流').click();
  await expect(slot).toBeHidden();
  await expect.poll(async () => (await scrollMetrics(viewport)).scrollLeft).toBe(0);
});

test('between 701 and 1000 px the right panel floats when main area is at least 701 px and falls back to full width below 701 px', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  await signIn(page);
  const slot = page.locator('#workstation-panels');
  const center = page.locator('.shell-center');
  const shell = page.locator('.app-shell');
  const viewport = page.locator('.pane-viewport');
  if (await tool(page, '运行中的工作流').getAttribute('aria-expanded') !== 'true') {
    await tool(page, '运行中的工作流').click();
  }
  await expect(slot).toBeVisible();
  expect(Math.round((await rectOf(slot)).width)).toBe(460);
  await expect(shell).not.toHaveAttribute('data-panel-full');
  await expect(center).not.toHaveAttribute('inert');
  const metrics900 = await scrollMetrics(viewport);
  expect(Math.abs(metrics900.scrollWidth - metrics900.clientWidth - 460)).toBeLessThanOrEqual(1);

  const selectedPane = page.locator('.conversation-pane[data-selected="true"]');
  const send = selectedPane.getByRole('button', { name: '发送', exact: true });
  await selectedPane.getByRole('textbox', { name: '消息', exact: true }).fill('窄窗覆盖测试');
  await viewport.evaluate(node => { node.scrollLeft = 0; });
  await send.focus();
  await expect.poll(async () => (await rectOf(send)).right).toBeLessThanOrEqual((await rectOf(slot)).left + 1);

  await selectedPane.getByRole('textbox', { name: '消息', exact: true }).focus();
  await page.keyboard.press('Escape');
  await expect(slot).toBeVisible();

  await viewport.evaluate(node => { node.scrollLeft = node.scrollWidth; });
  await selectedPane.locator('summary[aria-label="窗格布局"]').click();
  await selectedPane.getByRole('button', { name: '左右分屏', exact: true }).click();
  await expect(page.locator('.conversation-pane')).toHaveCount(2);
  await expect.poll(async () => (await rectOf(page.locator('.conversation-pane').nth(1).getByRole('button', { name: '选择会话', exact: true }))).right)
    .toBeLessThanOrEqual((await rectOf(slot)).left + 1);

  await page.getByRole('separator', { name: '调整会话导航宽度', exact: true }).press('End');
  await page.setViewportSize({ width: 780, height: 800 });
  await expect(shell).toHaveAttribute('data-panel-full');
  await expect(center).toHaveAttribute('inert', '');
  expect(Math.round((await rectOf(slot)).width)).toBe(Math.round((await rectOf(page.locator('.shell-main'))).width));
  await page.keyboard.press('Escape');
  await expect(slot).toBeHidden();
  await expect(center).not.toHaveAttribute('inert');

  await page.setViewportSize({ width: 700, height: 800 });
  await tool(page, '运行中的工作流').click();
  await expect(slot).toBeVisible();
  await expect(shell).toHaveAttribute('data-panel-full');
  await expect(center).toHaveAttribute('inert', '');
  expect(Math.round((await rectOf(slot)).width)).toBe(700);
  await page.keyboard.press('Escape');
  await expect(slot).toBeHidden();
});

test('with non-overlay scrollbars, single pane and center pages show no scrollbar on panel toggle; row splits keep vertical scrollbar only; column splits keep horizontal scrollbar', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);
  const slot = page.locator('#workstation-panels');
  const viewport = page.locator('.pane-viewport');
  const canvas = page.locator('.pane-canvas');

  await tool(page, '运行中的工作流').click();
  await expect(slot).toBeHidden();
  const singleClosed = await scrollMetrics(viewport);
  expect(singleClosed.offsetHeight - singleClosed.clientHeight).toBe(0);
  await tool(page, '运行中的工作流').click();
  await expect(slot).toBeVisible();
  const singleOpen = await scrollMetrics(viewport);
  expect(singleOpen.clientHeight).toBe(singleClosed.clientHeight);
  expect(singleOpen.scrollTop).toBe(singleClosed.scrollTop);
  expect(singleOpen.offsetHeight - singleOpen.clientHeight).toBe(0);

  await rail(page).getByRole('button', { name: '工单入口', exact: true }).click();
  const scroller = page.locator('.shell-center-scroll');
  await expect(scroller).toBeVisible();
  const pageClosed = await scrollMetrics(scroller);
  expect(pageClosed.offsetHeight - pageClosed.clientHeight).toBe(0);
  await tool(page, '运行中的工作流').click();
  await expect(slot).toBeVisible();
  const pageOpen = await scrollMetrics(scroller);
  expect(pageOpen.clientHeight).toBe(pageClosed.clientHeight);
  expect(pageOpen.offsetHeight - pageOpen.clientHeight).toBe(0);
  await tool(page, '运行中的工作流').click();

  await rail(page).getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await tool(page, '运行中的工作流').click();
  await expect(slot).toBeHidden();

  await page.setViewportSize({ width: 1280, height: 500 });
  const pane0 = page.locator('.conversation-pane').first();
  await pane0.locator('summary[aria-label="窗格布局"]').click();
  await pane0.getByRole('button', { name: '上下分屏', exact: true }).click();
  const pane1 = page.locator('.conversation-pane').nth(1);
  await pane1.locator('summary[aria-label="窗格布局"]').click();
  await pane1.getByRole('button', { name: '上下分屏', exact: true }).click();
  await expect(page.locator('.conversation-pane')).toHaveCount(3);

  await viewport.evaluate(node => { node.scrollTop = 80; });
  const rowClosed = await scrollMetrics(viewport);
  const sbWidth = rowClosed.offsetWidth - rowClosed.clientWidth;
  expect(sbWidth).toBeGreaterThan(0);
  expect(rowClosed.offsetHeight - rowClosed.clientHeight).toBe(0);

  await tool(page, '运行中的工作流').click();
  await expect(slot).toBeVisible();
  const rowOpen = await scrollMetrics(viewport);
  expect(rowOpen.clientHeight).toBe(rowClosed.clientHeight);
  expect(rowOpen.scrollTop).toBe(rowClosed.scrollTop);
  expect(rowOpen.offsetWidth - rowOpen.clientWidth).toBe(sbWidth);
  expect(rowOpen.offsetHeight - rowOpen.clientHeight).toBe(0);

  const vpBox = await rectOf(viewport);
  await page.mouse.move(vpBox.left + 80, vpBox.top + 80);
  await page.mouse.wheel(1000, 0);
  await expect.poll(async () => Math.abs((await rectOf(canvas)).right - ((await rectOf(slot)).left - sbWidth))).toBeLessThanOrEqual(1);
  await page.mouse.wheel(-1000, 0);
  await expect.poll(async () => (await scrollMetrics(viewport)).scrollLeft).toBe(0);
  await page.keyboard.down('Shift');
  await page.mouse.wheel(0, 1000);
  await page.keyboard.up('Shift');
  await expect.poll(async () => Math.abs((await rectOf(canvas)).right - ((await rectOf(slot)).left - sbWidth))).toBeLessThanOrEqual(1);

  await tool(page, '运行中的工作流').click();
  await expect(slot).toBeHidden();
  const rowReclosed = await scrollMetrics(viewport);
  expect(rowReclosed.clientHeight).toBe(rowClosed.clientHeight);
  expect(rowReclosed.scrollTop).toBe(rowClosed.scrollTop);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator('.conversation-pane').nth(2).getByRole('button', { name: '关闭窗格', exact: true }).click();
  await page.locator('.conversation-pane').nth(1).getByRole('button', { name: '关闭窗格', exact: true }).click();
  await page.locator('.conversation-pane').first().locator('summary[aria-label="窗格布局"]').click();
  await page.locator('.conversation-pane').first().getByRole('button', { name: '左右分屏', exact: true }).click();
  await expect.poll(async () => {
    const m = await scrollMetrics(viewport);
    return m.offsetHeight - m.clientHeight;
  }).toBeGreaterThan(0);
});

test('floating right panel visual checks across light, dark and misty themes', async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);
  await expect(page.locator('#workstation-panels')).toBeVisible();
  for (const [label, slug, attr] of [['浅色', 'light', 'light'], ['深色', 'dark', 'dark'], ['雾青', 'misty', 'mist']] as const) {
    await chooseTheme(page, label);
    await expect(page.locator('html')).toHaveAttribute('data-theme', attr);
    await page.screenshot({ path: info.outputPath(`side-panel-float-${slug}.png`), animations: 'disabled' });
  }
});

test('center-page content panes chain real horizontal wheel and Shift+wheel under the floating right panel', async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const dash = buildDashboardFixture();
  const cells = [
    { profile: 'own', state: 'serving', configHash: 'sha-0', builtin: 'unknown' },
    { profile: 'team', state: 'serving', configHash: 'sha-1' },
  ];
  const workspaces = [
    { path: '/fixture/work', name: 'polyforge', bindings: [{ profile: 'team', projects: ['商城前端', '订单服务', '移动端'] }] },
  ];
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack', workspaces: { cells, list: workspaces } } })).ok()).toBe(true);
  await routeDashboardFixture(page, dash);
  await page.route(/\/api\/dashboard\/agents(\?.*)?$/, route => route.fulfill({
    json: { profile: 'team', readAt: new Date(dash.now).toISOString(), me: 'me', agents: [] },
  }));
  await page.route(/\/api\/polyforge\/work-items\/wi_[\w-]+(\?.*)?$/, route => {
    const reqUrl = new URL(route.request().url());
    return route.fulfill({
      json: {
        item: {
          id: reqUrl.pathname.split('/').at(-1),
          slug: '商城前端#10',
          project: '商城前端',
          profile: reqUrl.searchParams.get('profile') ?? 'team',
          goal: '检查工单详情横滑联动',
          status: 'draft',
          displayStatus: 'draft',
          content: Array.from({ length: 25 }, (_, i) => `第 ${i + 1} 段工单详情正文内容。`).join('\n\n'),
          createdAt: '2026-11-29T12:00:00Z',
          thread: [],
        },
      },
    });
  });
  await enter(page);

  const slot = page.locator('#workstation-panels');
  const scroller = page.locator('.shell-center-scroll').first();
  const inner = page.locator('.shell-center-page').first();
  const ensurePanelOpen = async () => {
    if (await tool(page, '运行中的工作流').getAttribute('aria-expanded') !== 'true') await tool(page, '运行中的工作流').click();
    await expect(slot).toBeVisible();
  };
  const wheelOver = async (label: string, target: Locator, startScroll = 0) => {
    await expect(target).toBeVisible();
    expect(await target.evaluate(el => getComputedStyle(el).overscrollBehaviorY), `${label} vertical contain`).toBe('contain');
    for (const mode of ['wheel', 'shift'] as const) {
      await scroller.evaluate((el, left) => { el.scrollLeft = left; }, startScroll);
      const [panelBox, targetBox, scrollerBox] = await Promise.all([rectOf(slot), rectOf(target), rectOf(scroller)]);
      const minLeft = Math.max(targetBox.left + 8, scrollerBox.left + 8);
      const maxRight = Math.min(targetBox.right - 8, panelBox.left - 8);
      expect(maxRight, `${label} uncovered x range`).toBeGreaterThan(minLeft);
      const x = Math.round((minLeft + maxRight) / 2);
      const y = Math.round(targetBox.top + Math.min(60, targetBox.height / 2));
      const delta = Math.round(panelBox.width + 300);
      await page.mouse.move(x, y);
      if (mode === 'shift') {
        await page.keyboard.down('Shift');
        await page.mouse.wheel(0, delta);
        await page.keyboard.up('Shift');
      } else {
        await page.mouse.wheel(delta, 0);
      }
      await expect.poll(
        async () => Math.abs((await rectOf(inner)).right - (await rectOf(slot)).left),
        { message: `${label} [${mode}]`, timeout: 2500 },
      ).toBeLessThanOrEqual(1);
    }
    await scroller.evaluate(el => { el.scrollLeft = 0; });
  };

  await rail(page).getByRole('button', { name: '工单入口', exact: true }).click();
  await ensurePanelOpen();
  await page.locator('.work-list .work-row').first().click();
  await expect(page.locator('.work-detail h2').first()).toBeVisible();
  await wheelOver('工单 .work-list', page.locator('.work-list'));
  await wheelOver('工单 .work-detail', page.locator('.work-detail'));

  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();
  await ensurePanelOpen();
  await page.getByRole('navigation', { name: '大盘', exact: true }).getByRole('button', { name: /^协作/ }).click();
  await wheelOver('大盘(协作) .graph-side', page.locator('.graph-side'), 340);
  await page.getByRole('navigation', { name: '大盘', exact: true }).getByRole('button', { name: /^团队/ }).click();
  await expect(page.locator('.team-heat-scroll')).toHaveCSS('overscroll-behavior-x', 'contain');

  await rail(page).getByRole('button', { name: '技能', exact: true }).click();
  await ensurePanelOpen();
  await expect(page.locator('.agents-page .agents-list')).toBeVisible();
  await scroller.evaluate(el => { el.scrollLeft = el.scrollWidth; });
  await page.locator('.agents-page').getByRole('button', { name: '新建技能', exact: true }).click();
  await ensurePanelOpen();
  await wheelOver('编辑页 .split-editor > article', page.locator('.split-editor > article'));
});

test('portaled RunFlyout and StepFlyout stay below and inert behind the open left navigation drawer on phone and <=760px windows', async ({ browser, baseURL }) => {
  const verify = async (vp: { width: number; height: number }, phone: boolean, step: boolean) => {
    const context = await browser.newContext({
      baseURL, viewport: vp, isMobile: phone, hasTouch: phone, deviceScaleFactor: phone ? 2 : 1,
    });
    const page = await context.newPage();
    try {
      if (phone) await fakeAndroidApp(page);
      await openPane(page, step
        ? world({ wi: 'wi_a', changes: [{ kind: 'step.started', step: 'build', session: 'step-review', model: 'claude:claude-opus-5-5:high' }] })
        : queueWorld());
      const trigger = step
        ? stepCell(page, '审查')
        : queueCard(page, 'polyforge#611').getByRole('button', { name: /^polyforge#611 / });
      const sel = step ? '.step-flyout' : '.run-flyout';
      const flyout = step ? stepFlyout(page) : page.locator(sel);
      await trigger.click();
      await expect(flyout).toBeVisible();

      await page.getByRole('button', { name: /^会话导航/ }).click();
      await expect(page.locator('.shell-rail.is-open')).toBeVisible();

      const openState = await page.evaluate(selector => {
        const railEl = document.querySelector<HTMLElement>('.shell-rail.is-open')!;
        const scrimEl = document.querySelector<HTMLElement>('.shell-nav-scrim')!;
        const flyEl = document.querySelector<HTMLElement>(selector);
        const rb = railEl.getBoundingClientRect();
        const sb = scrimEl.getBoundingClientRect();
        const railHit = document.elementFromPoint(Math.round(rb.left + Math.min(120, rb.width / 2)), 90);
        const scrimHit = document.elementFromPoint(Math.round(rb.right + Math.min(40, (sb.right - rb.right) / 2)), 90);
        const layer = (el: HTMLElement) => Number(getComputedStyle(el).zIndex);
        return {
          layered: layer(flyEl!) < layer(scrimEl) && layer(scrimEl) < layer(railEl),
          inRail: Boolean(railHit?.closest('.shell-rail')),
          inFlyout: Boolean(railHit?.closest(selector)),
          scrimAboveFlyout: Boolean(scrimHit?.closest('.shell-nav-scrim')),
          flyoutInert: Boolean(flyEl?.closest('[inert]')),
        };
      }, sel);
      expect(openState).toEqual({ layered: true, inRail: true, inFlyout: false, scrimAboveFlyout: true, flyoutInert: true });

      await page.locator('.shell-nav-scrim').click({ position: { x: vp.width - 12, y: 90 } });
      await expect(page.locator('.shell-rail.is-open')).toHaveCount(0);
      await expect(flyout).toBeVisible();
      const restored = await page.evaluate(selector => {
        const flyEl = document.querySelector<HTMLElement>(selector)!;
        const fb = flyEl.getBoundingClientRect();
        const hit = document.elementFromPoint(Math.round(fb.left + fb.width / 2), Math.round(fb.top + 24));
        return { inert: Boolean(flyEl.closest('[inert]')), hitFlyout: Boolean(hit?.closest(selector)) };
      }, sel);
      expect(restored).toEqual({ inert: false, hitFlyout: true });
    } finally {
      await context.close();
    }
  };

  await verify({ width: 390, height: 844 }, true, false);
  await verify({ width: 700, height: 800 }, false, false);
  await verify({ width: 700, height: 800 }, false, true);
});
