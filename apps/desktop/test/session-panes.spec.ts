// carries: apps/desktop/src/renderer/**, apps/desktop/src/shared/**, packages/ui/src/session/SessionPanes.tsx, packages/ui/src/session/CollapsedPane.tsx, packages/ui/src/session/pane-layout.ts, packages/ui/src/session/pane-geometry.ts, packages/ui/src/session/session-activity.ts, packages/ui/src/session/SessionDialog.tsx, packages/ui/src/session/session-panes.css, packages/ui/src/session/tab-drag.ts, packages/ui/src/kit/ui/icons.tsx
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { createWww, serveFrame } from '../../station/src/faces/files.ts';
import { plainSession } from './new-session.ts';
import { signIn } from './page-fixture.ts';
import { goToSettings } from './settings-nav.ts';
import { checkTabs, dragTab, longTitles, setScale, tabSessions } from './session-tabs.ts';

const panes = (page: Page) => page.locator('.conversation-pane');
const message = (pane: Locator) => pane.getByRole('textbox', { name: '消息', exact: true });
const tab = (pane: Locator, name: string) => pane.getByRole('tab', { name, exact: true });
const sidebar = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const selected = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const open = (page: Page, name: string) => sidebar(page).getByRole('button', { name }).click();

const overflows = (viewport: Locator) => viewport.evaluate(node => node.scrollWidth > node.clientWidth + 1);

async function expectNoPaneNav(page: Page) {
  for (const name of ['向左滚动窗格', '向右滚动窗格']) await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
  await expect(page.locator('.pane-workspace > :not(.pane-viewport)')).toHaveCount(0);
}

async function split(pane: Locator, axis: '左右分屏' | '上下分屏') {
  await pane.locator('summary[aria-label="窗格布局"]').click();
  const popover = pane.locator('.pane-layout-menu .pane-menu-popover');
  await expect(popover).toBeVisible();
  expect(await popover.evaluate(node => node.matches(':popover-open'))).toBe(true);
  await expect(pane.locator('xpath=..')).toHaveCSS('z-index', 'auto');
  await pane.getByRole('button', { name: axis, exact: true }).click();
}

test.use({ viewport: { width: 1440, height: 980 } });
test.beforeEach(async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack', clientState: { rightSidebarWidth: 389 } } })).ok()).toBe(true);
  await signIn(page);
});

test('1440×980 split geometry, pane selection and tab ownership survive merge', async ({ page }, testInfo) => {
  const [left, upper, lower] = [0, 1, 2].map(index => panes(page).nth(index));
  await expect(panes(page)).toHaveCount(1);
  await open(page, 'Pi 历史');
  await message(left).fill('左侧 Pi 的草稿');
  await split(left, '左右分屏');
  await expect(selected(page)).toHaveAttribute('data-session', '');
  await expect(upper.getByRole('button', { name: '选择会话', exact: true })).toBeFocused();
  await open(page, 'Claude 历史');
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-claude');
  await message(upper).fill('右上 Claude 的草稿');
  await split(upper, '上下分屏');
  const origin = new URL(page.url()).origin;
  expect((await page.request.post('/api/workspaces/register', { headers: { origin }, data: { path: '/fixture/alpha' } })).ok()).toBe(true);
  const list = page.getByLabel('会话列表', { exact: true });
  await list.evaluate(el => { el.scrollTop = 0; });
  await list.hover();
  await page.waitForTimeout(350);
  await page.mouse.wheel(0, -120);
  await expect(sidebar(page).getByTitle('/fixture/alpha', { exact: true })).toBeVisible();
  await lower.getByRole('button', { name: '选择会话', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await plainSession(sidebar(page).getByRole('button', { name: '在 alpha 新建会话', exact: true }));
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-1');
  await expect(lower).toHaveAttribute('data-session', 'fixture-1');
  await message(lower).fill('右下新会话的草稿');
  await expect(page.getByRole('complementary', { name: '运行中的工作流', exact: true })).toBeVisible();

  const boxes = await panes(page).evaluateAll(nodes => nodes.map(node => {
    const { x, y, width, height } = node.getBoundingClientRect();
    return { x, y, width, height };
  }));
  expect(boxes.map(box => box.width)).toEqual([640, 640, 640]);
  expect(boxes[1].x - boxes[0].x).toBe(641);
  expect(boxes[2].x).toBe(boxes[1].x);
  expect(boxes[2].height).toBeCloseTo(boxes[1].height, 0);
  expect(boxes[2].y - boxes[1].y - boxes[1].height).toBeCloseTo(1, 3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1440);
  const viewport = page.getByRole('region', { name: '会话分屏区域' });
  expect(await viewport.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
  await page.screenshot({ path: testInfo.outputPath('session-splits-1440x980.png') });
  await expectNoPaneNav(page);
  await viewport.hover();
  await page.keyboard.down('Shift');
  await page.mouse.wheel(0, -2000);
  await page.keyboard.up('Shift');
  await expect.poll(() => viewport.evaluate(node => node.scrollLeft)).toBe(0);
  await viewport.focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => viewport.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
  await page.keyboard.press('ArrowLeft');
  await expect.poll(() => viewport.evaluate(node => node.scrollLeft)).toBe(0);
  await tab(lower, '新会话').click();
  await expect(selected(page)).toHaveAttribute('data-session', 'fixture-1');
  await expect.poll(() => viewport.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);

  // Selecting the sliver of the left pane must not move its button before pointerup.
  await left.getByRole('button', { name: '反馈', exact: true }).click();
  await expect(left.getByRole('button', { name: '反馈', exact: true })).toHaveAttribute('aria-expanded', 'true');
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-pi');
  await expect.poll(() => viewport.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);

  const work = sidebar(page).getByTitle('/fixture/work', { exact: true });
  await expect(work).toHaveAttribute('aria-expanded', 'false');
  await expect(sidebar(page).getByTitle('/fixture/alpha', { exact: true })).toHaveAttribute('aria-expanded', 'true');
  await work.click();
  await open(page, 'Pi 历史');
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-pi');
  await expect(page.getByRole('tab', { name: 'Pi 历史' })).toHaveCount(1);
  await expect(page.locator('[data-session="seed-pi"]')).toHaveCount(1);
  await expect(message(left)).toHaveValue('左侧 Pi 的草稿');
  await lower.getByRole('button', { name: '关闭窗格', exact: true }).click();
  await expect(panes(page)).toHaveCount(2);
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-claude');
  await expect(message(upper)).toHaveValue('右上 Claude 的草稿');
  await tab(upper, '新会话').click();
  await expect(message(upper)).toHaveValue('右下新会话的草稿');
  await expect(left.getByRole('button', { name: '关闭窗格', exact: true })).toHaveCount(0);
});

test('a divider that goes while it is dragged (the window narrows to one pane) leaves no drag cursor behind', async ({ page }) => {
  await page.setViewportSize({ width: 2200, height: 980 });
  const left = panes(page).nth(0);
  await open(page, 'Pi 历史');
  await split(left, '左右分屏');
  const columns = page.getByRole('separator', { name: '调整窗格大小' }).and(page.locator('[aria-orientation="vertical"]'));
  const handle = (await columns.boundingBox())!;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 100);
  await page.mouse.down();
  await page.mouse.move(handle.x - 60, handle.y + 100, { steps: 3 });
  await expect(page.locator('.pane-workspace')).toHaveAttribute('data-resizing', 'columns');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(columns).toHaveCount(0);
  await page.mouse.up();
  await expect(page.locator('.pane-workspace')).not.toHaveAttribute('data-resizing');
  const cursor = await panes(page).filter({ visible: true }).first().evaluate(node => [getComputedStyle(node).cursor, getComputedStyle(node).userSelect].join(' '));
  expect(cursor).not.toContain('resize');
  expect(cursor).not.toContain('none');
});

test('one pane\'s window grew before it is split: both panes fill the height there is now', async ({ page }) => {
  await open(page, 'Pi 历史');
  await page.setViewportSize({ width: 1440, height: 760 });
  await page.setViewportSize({ width: 1440, height: 1100 });
  await split(panes(page).first(), '上下分屏');
  await expect(panes(page)).toHaveCount(2);
  const facts = () => page.evaluate(() => {
    const box = (element: Element) => element.getBoundingClientRect();
    const viewport = box(document.querySelector('.pane-viewport')!), [upper, lower] = [...document.querySelectorAll('.conversation-pane')].map(box);
    return { height: viewport.height, top: upper!.top - viewport.top, bottom: viewport.bottom - lower!.bottom, upper: upper!.height, lower: lower!.height };
  });
  const { height, top, bottom, upper, lower } = await facts();
  expect(height).toBeGreaterThan(900);
  expect(Math.abs(top)).toBeLessThanOrEqual(1);
  expect(Math.abs(bottom)).toBeLessThanOrEqual(1);
  expect(Math.abs(upper - lower)).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(async () => Math.abs((await facts()).bottom)).toBeLessThanOrEqual(1);
});

test('pointer and keyboard resize tracks, extra splits stop at four, and mobile switches panes', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 2200, height: 980 });
  const left = panes(page).nth(0);
  const right = panes(page).nth(1);
  await open(page, 'Pi 历史');
  await message(left).fill('左窗格草稿');
  await split(left, '左右分屏');
  await open(page, 'Claude 历史');
  await message(right).fill('右窗格草稿');
  const columns = page.getByRole('separator', { name: '调整窗格大小' }).and(page.locator('[aria-orientation="vertical"]'));
  const initial = (await left.boundingBox())!.width;
  await columns.press('ArrowRight');
  await expect(columns).toHaveAttribute('aria-valuenow', '55');
  expect((await left.boundingBox())!.width - initial).toBeGreaterThan(40);
  const handle = (await columns.boundingBox())!;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 100);
  await page.mouse.down();
  await page.mouse.move(handle.x - 140, handle.y + 100, { steps: 5 });
  const cursor = () => message(left).evaluate(node => [getComputedStyle(node).cursor, getComputedStyle(node).userSelect].join(' '));
  expect(await cursor()).toBe('col-resize none');
  await page.mouse.up();
  expect(await cursor()).not.toContain('col-resize');
  expect((await left.boundingBox())!.width).toBeLessThan(initial);
  const line = (await columns.boundingBox())!;
  const taken = line.x + line.width + 5;
  await page.mouse.move(taken, line.y + 100);
  await page.mouse.down();
  await page.mouse.move(taken + 80, line.y + 100, { steps: 5 });
  await page.mouse.up();
  expect(Math.abs((await columns.boundingBox())!.x - line.x - 80)).toBeLessThan(12);

  await split(right, '上下分屏');
  const rows = page.getByRole('separator', { name: '调整窗格大小' }).and(page.locator('[aria-orientation="horizontal"]'));
  const height = (await right.boundingBox())!.height;
  await rows.press('ArrowUp');
  await expect(rows).toHaveAttribute('aria-valuenow', '45');
  expect((await right.boundingBox())!.height).toBeLessThan(height - 30);
  await split(panes(page).nth(2), '上下分屏');
  await expect(panes(page)).toHaveCount(4);
  const rightHeights = await panes(page).evaluateAll(nodes => nodes.slice(1).map(node => node.getBoundingClientRect().height));
  expect(Math.max(...rightHeights) - Math.min(...rightHeights)).toBeLessThan(1);
  await selected(page).locator('summary[aria-label="窗格布局"]').click();
  await expect(selected(page).getByRole('button', { name: '左右分屏' })).toBeDisabled();
  await expect(selected(page).getByRole('button', { name: '上下分屏' })).toBeDisabled();
  await page.keyboard.press('Escape');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(panes(page).filter({ visible: true })).toHaveCount(1);
  await expect(page.getByRole('separator', { name: '调整窗格大小' })).toHaveCount(0);
  const switcher = () => selected(page).locator('summary[aria-label="切换会话窗格"]');
  await expect(switcher().locator('svg')).toHaveCount(1);
  expect((await switcher().locator('svg').boundingBox())!.width).toBeGreaterThanOrEqual(13);
  await switcher().click();
  await selected(page).getByRole('button', { name: 'Claude 历史', exact: true }).click();
  await expect(switcher()).toBeFocused();
  await expect(message(selected(page))).toHaveValue('右窗格草稿');
  await switcher().click();
  await selected(page).getByRole('button', { name: 'Pi 历史', exact: true }).click();
  await expect(message(selected(page))).toHaveValue('左窗格草稿');
  await expect(panes(page).filter({ visible: true })).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await page.screenshot({ path: testInfo.outputPath('session-splits-390x844.png') });
});

test('distinct panes stream simultaneously while focusing and splitting retain live views', async ({ page, request }) => {
  const left = panes(page).nth(0);
  const right = panes(page).nth(1);
  await open(page, 'Pi 历史');
  await message(left).fill('左侧并行测试');
  await left.getByRole('button', { name: '发送', exact: true }).click();
  await expect(left.locator('[data-streaming]')).toBeVisible();
  await split(left, '上下分屏');
  await right.getByRole('button', { name: '选择会话', exact: true }).click();
  await page.getByRole('dialog', { name: '在当前窗格打开会话' }).getByRole('button', { name: /Claude 历史/ }).click();
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-claude');
  await expect(left.locator('[data-streaming]')).toBeVisible();
  await message(right).fill('右侧并行测试');
  await right.getByRole('button', { name: '发送', exact: true }).click();
  await expect(right.locator('[data-streaming]')).toBeVisible();
  await expect(left.locator('[data-streaming]')).toBeVisible();
  await message(right).fill('等待发出的右侧草稿');
  await left.getByRole('button', { name: '反馈', exact: true }).focus();
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-pi');
  await expect(message(right)).toHaveValue('等待发出的右侧草稿');
  for (const id of ['seed-pi', 'seed-claude']) {
    expect((await request.post('/__fixture/release', { data: { id } })).ok()).toBe(true);
  }
  for (const pane of [left, right]) await expect(pane.getByText('流式回答完成', { exact: true })).toHaveCount(1);
  const trace = await (await request.get('/__fixture/trace')).json() as { pathname: string; session?: string; topics?: string[] }[];
  expect(trace.filter(row => row.pathname === '/api/stream')).toHaveLength(1);
  expect(trace.filter(row => row.pathname.endsWith('/watch') && !row.topics).map(row => row.session).sort()).toEqual(['seed-claude', 'seed-pi']);
});

test('the pane minimum width preference decides when desktop splits scroll', async ({ page }) => {
  await page.setViewportSize({ width: 1800, height: 900 });
  expect((await page.request.post('/__fixture/reset', { data: { jobMode: 'ack', clientState: { paneMinWidth: '600', conversationPanel: 'closed' } } })).ok()).toBe(true);
  await page.reload();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  const viewport = page.getByRole('region', { name: '会话分屏区域' });
  await open(page, 'Pi 历史');
  await split(panes(page).first(), '左右分屏');
  await expect(panes(page)).toHaveCount(2);
  await expect.poll(() => overflows(viewport)).toBe(false);
  const widths = () => panes(page).evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().width)));
  for (const width of await widths()) expect(width).toBeGreaterThan(600);
  await split(selected(page), '左右分屏');
  await expect.poll(() => overflows(viewport)).toBe(true);
  await expectNoPaneNav(page);
  expect(await widths()).toEqual([600, 600, 600]);
});

test('the pane minimum width is typed as a number in its range, and the saved value splits the panes (1280)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  expect((await page.request.post('/__fixture/reset', { data: { jobMode: 'ack', clientState: { paneMinWidth: '800' } } })).ok()).toBe(true);
  await page.reload();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await open(page, 'Pi 历史');
  await sidebar(page).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await goToSettings(page, '外观');
  const field = settings.getByRole('textbox', { name: '窗格最小宽度', exact: true });
  await expect(field).toHaveValue('800');
  for (const outside of ['599', '1981']) {
    await field.fill(outside);
    await field.press('Enter');
    await expect(settings.getByRole('alert')).toHaveText('请填写 600–1980 的整十数。');
  }
  await field.fill('700');
  await field.press('Enter');
  await expect(settings.getByRole('alert')).toHaveCount(0);
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json() as { state: Record<string, unknown> }).state.paneMinWidth)
    .toBe('700');
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();

  const widths = () => panes(page).evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().width)));
  await split(panes(page).first(), '左右分屏');
  await split(selected(page), '左右分屏');
  await expect(panes(page)).toHaveCount(3);
  await expect.poll(() => overflows(page.getByRole('region', { name: '会话分屏区域' }))).toBe(true);
  await expectNoPaneNav(page);
  expect(await widths()).toEqual([700, 700, 700]);
  await page.reload();
  await expect(panes(page)).toHaveCount(3);
  await expect.poll(widths).toEqual([700, 700, 700]);
});

async function railColours(page: Page) {
  const rails = page.getByRole('navigation', { name: '会话轮次' });
  await expect(rails).toHaveCount(2);
  const rows: string[][] = [];
  for (const rail of await rails.all()) {
    const box = (await rail.boundingBox())!;
    const x = Math.floor(box.x) - 24;
    const clip = { x, y: Math.round(box.y + box.height / 2), width: Math.floor(box.x + box.width) - x, height: 1 };
    const png = (await page.screenshot({ clip, animations: 'disabled' })).toString('base64');
    rows.push(await page.evaluate(async png => {
      const bytes = Uint8Array.from(atob(png), char => char.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
      context.drawImage(bitmap, 0, 0);
      const { data } = context.getImageData(0, 0, bitmap.width, 1);
      return [...new Set(Array.from({ length: bitmap.width }, (_, at) => `rgb(${data.slice(at * 4, at * 4 + 3).join(', ')})`))];
    }, png));
  }
  return rows;
}

const dotHits = (pane: Locator) => pane.locator('.session-turn-rail button[aria-current]').evaluate(marker => {
  const box = marker.getBoundingClientRect();
  const centre = box.x + box.width / 2;
  const right = Math.floor(centre + parseFloat(getComputedStyle(marker, '::after').width) / 2);
  return [centre, right].map(x => document.elementFromPoint(x, box.y + box.height / 2) === marker);
});

test('split panes are one line apart, and the turn rails beside it stand on the page\'s own ground and take their clicks', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '运行中的工作流', exact: true }).click();
  const left = panes(page).nth(0);
  const right = panes(page).nth(1);
  await open(page, 'Pi 历史');
  await split(left, '左右分屏');
  await open(page, 'Claude 历史');
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-claude');
  const columns = page.getByRole('separator', { name: '调整窗格大小' });
  await expect(columns).toHaveCount(1);
  const colour = (locator: Locator) => locator.evaluate(node => getComputedStyle(node).backgroundColor);
  const token = (name: string) => page.evaluate(name => {
    const probe = document.createElement('span');
    probe.style.background = `var(${name})`;
    document.body.append(probe);
    const value = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return value;
  }, name);
  const theme = async (scheme: 'light' | 'dark') => {
    await page.emulateMedia({ colorScheme: scheme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
    await page.mouse.move(1, 1);
    await page.waitForTimeout(200);
  };
  for (const scheme of ['light', 'dark'] as const) {
    await theme(scheme);
    await page.screenshot({ path: testInfo.outputPath(`pane-divider-1280-${scheme}.png`) });
    const edge = (await columns.boundingBox())!;
    await page.screenshot({ path: testInfo.outputPath(`pane-divider-1280-${scheme}-zoom.png`),
      clip: { x: edge.x - 60, y: edge.y + 40, width: 130, height: 160 } });
  }
  for (const scheme of ['light', 'dark'] as const) {
    await theme(scheme);
    const ground = await token('--surface');
    expect(await railColours(page), scheme).toEqual([[ground], [ground]]);
    const content = await colour(left.locator('.session-view'));
    expect(await colour(right.locator('.session-view'))).toBe(content);
    expect(await colour(columns)).toBe(await token('--line-solid'));
  }
  const [first, second] = [(await left.boundingBox())!, (await right.boundingBox())!];
  expect(second.x - first.x - first.width).toBeCloseTo(1, 3);
  expect((await columns.boundingBox())!.width).toBe(1);
  expect(await dotHits(left)).toEqual([true, true]);
  expect(await page.locator('.app-shell').evaluate(node => { node.scrollTop = 100; return node.scrollTop; })).toBe(0);
  await columns.hover();
  await expect.poll(() => colour(columns)).toBe(await token('--blue'));
  expect(await columns.evaluate(node => getComputedStyle(node).cursor)).toBe('col-resize');

  await split(right, '上下分屏');
  const rows = page.getByRole('separator', { name: '调整窗格大小' }).and(page.locator('[aria-orientation="horizontal"]'));
  await expect(rows).toHaveCount(1);
  expect(await colour(rows)).toBe(await token('--line-solid'));
  const [upper, lower] = [(await right.boundingBox())!, (await panes(page).nth(2).boundingBox())!];
  expect(lower.y - upper.y - upper.height).toBeCloseTo(1, 3);
  expect((await rows.boundingBox())!.height).toBe(1);
  for (const from of [-3, 3]) {
    const line = (await rows.boundingBox())!;
    const taken = line.y + from;
    await page.mouse.move(line.x + 200, taken);
    await page.mouse.down();
    await page.mouse.move(line.x + 200, taken + 60, { steps: 5 });
    await page.mouse.up();
    expect(Math.abs((await rows.boundingBox())!.y - line.y - 60)).toBeLessThan(12);
  }
  await page.emulateMedia({ colorScheme: 'light' });
});

test('a session tab is at most 180 px wide at scale 1 and grows with the interface font; a long title ends in …, no icon before it', async ({ page }, testInfo) => {
  const titles = [...longTitles, '你好，帮我查下天气'];
  expect((await page.request.post('/__fixture/reset', { data: {
    jobMode: 'ack', clientState: { uiFontSizeStandard: '12', rightSidebarWidth: 389 }, sessions: tabSessions(titles),
  } })).ok()).toBe(true);
  await page.setViewportSize({ width: 1700, height: 900 });
  await page.reload();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  for (const title of titles) await sidebar(page).getByTitle(title, { exact: true }).click();
  const pane = panes(page).first();
  await expect(pane.getByRole('tab')).toHaveCount(3);
  await page.screenshot({ path: testInfo.outputPath('session-tabs-1700x900.png'), clip: { x: 0, y: 0, width: 1700, height: 120 } });

  const natural = await checkTabs(pane, titles, 180, 'scale 1');
  await setScale(page, 1.5);
  expect(await checkTabs(pane, titles, 270, 'scale 1.5')).toBeGreaterThan(natural);
  await page.screenshot({ path: testInfo.outputPath('session-tabs-1700x900-scale-1.5.png'), clip: { x: 0, y: 0, width: 1700, height: 120 } });
  await setScale(page, 1);

  await split(pane, '左右分屏');
  await expect(panes(page)).toHaveCount(2);
  await checkTabs(pane, titles, 180, 'split');
});

const tabNames = (pane: Locator) => pane.locator('.pane-tab-title');
async function at(target: Locator, dx: number) {
  const { x, y, width, height } = (await target.boundingBox())!;
  return { x: dx < 0 ? x + width + dx : x + dx, y: y + height / 2 };
}
const dropLine = (page: Page) => page.locator('.pane-drop');

test('a tab dragged within its pane stays there after a reload', async ({ page }) => {
  const pane = panes(page).first();
  for (const name of ['Pi 历史', 'Claude 历史', '未知会话']) await open(page, name);
  await expect(tabNames(pane)).toHaveText(['Pi 历史', 'Claude 历史', '未知会话']);
  const near = await at(tab(pane, 'Pi 历史'), 23);
  await (await dragTab(page, tab(pane, 'Pi 历史'), near))();
  await expect(tab(pane, 'Pi 历史')).toHaveAttribute('aria-selected', 'true');
  await expect(tabNames(pane)).toHaveText(['Pi 历史', 'Claude 历史', '未知会话']);

  const release = await dragTab(page, tab(pane, '未知会话'), await at(tab(pane, 'Pi 历史'), 5));
  await expect(dropLine(page)).toHaveCount(1);
  const line = (await dropLine(page).boundingBox())!;
  expect([line.width, Math.abs(line.x - (await pane.locator('.pane-tabs').boundingBox())!.x)]).toEqual([2, 0]);
  await expect(pane.locator('.pane-tab').nth(2)).toHaveCSS('opacity', '0.5');
  await release();
  await expect(tabNames(pane)).toHaveText(['未知会话', 'Pi 历史', 'Claude 历史']);
  await expect(dropLine(page)).toHaveCount(0);
  await expect(tab(pane, '未知会话')).toBeFocused();
  await expect(tab(pane, '未知会话')).toHaveAttribute('aria-selected', 'true');

  const outside = await dragTab(page, tab(pane, 'Pi 历史'), await at(sidebar(page), 60));
  await expect(dropLine(page)).toHaveCount(0);
  await outside();
  await expect(tab(pane, 'Pi 历史')).toHaveAttribute('aria-selected', 'true');
  await expect(pane.locator('.pane-tab[data-dragging]')).toHaveCount(0);
  const close = await dragTab(page, pane.getByRole('button', { name: '关闭 Claude 历史', exact: true }), await at(tab(pane, '未知会话'), 5));
  await expect(dropLine(page)).toHaveCount(0);
  await close();
  const order = ['未知会话', 'Pi 历史', 'Claude 历史'];
  await expect(tabNames(pane)).toHaveText(order);
  await page.waitForTimeout(600);
  await page.reload();
  await expect(tabNames(pane)).toHaveText(order, { timeout: 20_000 });
  await expect(tab(pane, 'Pi 历史')).toHaveAttribute('aria-selected', 'true');
});

test('a tab closed while it is dragged leaves no drop line and no drag cursor behind', async ({ page }) => {
  const pane = panes(page).first();
  for (const name of ['Pi 历史', 'Claude 历史', '未知会话']) await open(page, name);
  const release = await dragTab(page, tab(pane, '未知会话'), await at(tab(pane, 'Pi 历史'), 5));
  await expect(dropLine(page)).toHaveCount(1);
  await expect(page.locator('.pane-workspace')).toHaveAttribute('data-tab-drag');
  await page.keyboard.press('Delete');
  await expect(tabNames(pane)).toHaveText(['Pi 历史', 'Claude 历史']);
  const over = await at(tab(pane, 'Claude 历史'), 30);
  await page.mouse.move(over.x, over.y, { steps: 4 });
  await expect(pane.locator('.pane-tab[data-dragging]')).toHaveCount(0);
  const box = (await pane.boundingBox())!;
  await page.mouse.move(box.x + 200, box.y + 300);
  await release();
  await expect(dropLine(page)).toHaveCount(0);
  await expect(page.locator('.pane-workspace')).not.toHaveAttribute('data-tab-drag');
  expect(await message(pane).evaluate(node => getComputedStyle(node).cursor)).not.toBe('grabbing');
  await expect(tabNames(pane)).toHaveText(['Pi 历史', 'Claude 历史']);
});

test('a running session dragged to another pane keeps its draft and its reply', async ({ page, request }) => {
  const slow = { timeout: 20_000 };
  expect((await request.post('/__fixture/reset', { data: {
    jobMode: 'ack', clientState: { paneMinWidth: '600', rightSidebarWidth: 389 }, sessions: tabSessions(['会话甲', '会话乙']),
  } })).ok()).toBe(true);
  await page.setViewportSize({ width: 2400, height: 980 });
  await page.reload();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  const [left, middle, right] = [0, 1, 2].map(index => panes(page).nth(index));
  const queue = (pane: Locator) => pane.getByRole('region', { name: '待发送', exact: true });
  const prompts: string[] = [];
  page.on('request', sent => {
    const body = sent.method() === 'POST' && new URL(sent.url()).pathname === '/api/agent/seed-pi' ? sent.postDataJSON() as { type?: string; message?: string } : undefined;
    if (body?.type === 'prompt') prompts.push(body.message!);
  });
  await open(page, 'Pi 历史');
  await split(left, '左右分屏');
  await open(page, 'Claude 历史');
  await open(page, '会话甲');
  await message(middle).fill('甲的草稿');
  await split(middle, '左右分屏');
  await open(page, '会话乙');
  await expect(right).toHaveAttribute('data-session', 'tab-1');
  await right.locator('.session-view').evaluate(node => { node.setAttribute('data-mark', 'same'); });

  await message(left).fill('开始回复');
  await left.getByRole('button', { name: '发送', exact: true }).click();
  await expect(left.locator('[data-streaming]')).toContainText('流式', slow);
  await message(left).fill('排队的一条');
  await left.getByRole('button', { name: '排队', exact: true }).click();
  await expect(queue(left)).toContainText('待发送 1 条');
  await message(left).fill('没发的草稿');

  const release = await dragTab(page, tab(left, 'Pi 历史'), await at(tab(middle, '会话甲'), 5));
  await expect(middle.locator('.pane-drop')).toHaveCount(1);
  await release();
  await expect(tabNames(middle)).toHaveText(['Claude 历史', 'Pi 历史', '会话甲']);
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-pi');
  await expect(middle).toHaveAttribute('data-session', 'seed-pi');
  await expect(message(middle)).toHaveValue('没发的草稿');
  await expect(queue(middle)).toContainText('待发送 1 条');
  await expect(left.getByRole('heading', { name: '在此窗格打开会话' })).toBeVisible();
  await expect(left.getByRole('tab')).toHaveCount(0);
  await expect(right.locator('.session-view')).toHaveAttribute('data-mark', 'same');
  await expect(middle.locator('[data-streaming]')).toContainText('流式', slow);
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-pi',
    event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '接着出' } } } })).ok()).toBe(true);
  await expect(middle.locator('[data-streaming]')).toContainText('流式接着出', slow);
  expect(prompts).toEqual(['开始回复']);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(middle.getByText('流式回答完成', { exact: true })).toHaveCount(1, slow);
  await expect(middle.getByRole('article').filter({ hasText: '排队的一条' })).toHaveCount(1, slow);
  await expect(queue(middle)).toHaveCount(0);
  expect(prompts).toEqual(['开始回复', '排队的一条']);

  await tab(middle, '会话甲').click();
  await expect(message(middle)).toHaveValue('甲的草稿');
  const { x, y, width, height } = (await left.boundingBox())!;
  const home = await dragTab(page, tab(middle, 'Pi 历史'), { x: x + width / 2, y: y + height / 2 });
  await expect(left.locator('.pane-drop')).toHaveCount(1);
  await home();
  await expect(left).toHaveAttribute('data-session', 'seed-pi');
  await expect(message(left)).toHaveValue('没发的草稿');
  await expect(tabNames(middle)).toHaveText(['Claude 历史', '会话甲']);
  await expect(left.getByText('流式回答完成', { exact: true })).toHaveCount(1);
  await expect(right.locator('.session-view')).toHaveAttribute('data-mark', 'same');
});

test('Shift and an arrow move the focused tab, into the next pane at the end, and say where it is', async ({ page }) => {
  await page.setViewportSize({ width: 2200, height: 980 });
  const [left, right] = [panes(page).nth(0), panes(page).nth(1)];
  const said = page.locator('.pane-viewport > [aria-live="polite"]');
  for (const name of ['Pi 历史', 'Claude 历史', '未知会话']) await open(page, name);
  await tab(left, '未知会话').press('Home');
  await expect(tab(left, 'Pi 历史')).toBeFocused();
  await page.keyboard.press('Shift+ArrowRight');
  await expect(tabNames(left)).toHaveText(['Claude 历史', 'Pi 历史', '未知会话']);
  await expect(tab(left, 'Pi 历史')).toBeFocused();
  await expect(said).toHaveText('“Pi 历史”已移到第 2 个，共 3 个');
  await page.keyboard.press('ArrowRight');
  await expect(tab(left, '未知会话')).toBeFocused();
  await expect(tab(left, '未知会话')).toHaveAttribute('aria-selected', 'true');
  await expect(tabNames(left)).toHaveText(['Claude 历史', 'Pi 历史', '未知会话']);

  await split(left, '左右分屏');
  await tab(left, '未知会话').press('Shift+ArrowRight');
  await expect(tabNames(left)).toHaveText(['Claude 历史', 'Pi 历史']);
  await expect(tabNames(right)).toHaveText(['未知会话']);
  await expect(tab(right, '未知会话')).toBeFocused();
  await expect(said).toHaveText('“未知会话”已移到窗格 2 第 1 个，共 1 个');
  await tab(left, 'Pi 历史').press('Shift+ArrowRight');
  await expect(tabNames(right)).toHaveText(['Pi 历史', '未知会话']);
  await expect(tab(right, 'Pi 历史')).toBeFocused();
  await expect(said).toHaveText('“Pi 历史”已移到窗格 2 第 1 个，共 2 个');
  await page.keyboard.press('Shift+ArrowLeft');
  await expect(tabNames(left)).toHaveText(['Claude 历史', 'Pi 历史']);
  await expect(tab(left, 'Pi 历史')).toBeFocused();
  await expect(said).toHaveText('“Pi 历史”已移到窗格 1 第 2 个，共 2 个');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(panes(page).filter({ visible: true })).toHaveCount(1);
  await tab(left, 'Pi 历史').press('Shift+ArrowRight');
  await expect(tabNames(left)).toHaveText(['Claude 历史', 'Pi 历史']);
  await expect(tabNames(right)).toHaveText(['未知会话']);
  await tab(left, 'Pi 历史').press('Shift+ArrowLeft');
  await expect(tabNames(left)).toHaveText(['Pi 历史', 'Claude 历史']);
  await expect(said).toHaveText('“Pi 历史”已移到第 1 个，共 2 个');
});

const collapseButton = (pane: Locator) => pane.getByRole('button', { name: '收起窗格', exact: true });
const openPanes = (page: Page) => panes(page).filter({ visible: true });
const collapsedStrips = (page: Page) => page.locator('.pane-collapsed');
const expandButton = (strip: Locator) => strip.getByRole('button', { name: '展开窗格', exact: true });

test('split panes collapse to strips with exact width restore, keyboard focus, persistence and edge rules', async ({ page, request }, testInfo) => {
  await page.setViewportSize({ width: 2200, height: 980 });
  expect((await request.post('/__fixture/reset', { data: {
    jobMode: 'ack', clientState: { paneMinWidth: '600', conversationPanel: 'closed' }, sessions: tabSessions(['会话甲']),
  } })).ok()).toBe(true);
  await page.reload();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();

  await expect(page.getByRole('button', { name: '收起窗格', exact: true })).toHaveCount(0);
  await open(page, 'Pi 历史');
  await split(openPanes(page).first(), '上下分屏');
  await expect(page.getByRole('button', { name: '收起窗格', exact: true })).toHaveCount(0);
  await openPanes(page).nth(1).getByRole('button', { name: '关闭窗格', exact: true }).click();
  await expect(openPanes(page)).toHaveCount(1);

  await split(openPanes(page).first(), '左右分屏');
  await open(page, 'Claude 历史');
  await split(openPanes(page).nth(1), '左右分屏');
  await open(page, '会话甲');
  await expect(openPanes(page)).toHaveCount(3);
  await page.screenshot({ path: testInfo.outputPath('collapse-three-panes-light.png') });

  const [left, middle, right] = [0, 1, 2].map(index => openPanes(page).nth(index));
  for (const pane of [left, middle]) {
    const btn = (await collapseButton(pane).boundingBox())!;
    const tabsBox = (await pane.locator('.pane-tabs').boundingBox())!;
    expect(btn.x).toBeLessThan(tabsBox.x);
  }
  const rightBtn = (await collapseButton(right).boundingBox())!;
  const rightClose = (await right.getByRole('button', { name: '关闭窗格', exact: true }).boundingBox())!;
  expect(rightBtn.x).toBeGreaterThan(rightClose.x);

  const viewport = page.getByRole('region', { name: '会话分屏区域' });
  const viewportWidth = Math.round((await viewport.boundingBox())!.width);
  const equalBefore = await openPanes(page).evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().width)));
  expect(Math.max(...equalBefore) - Math.min(...equalBefore)).toBeLessThanOrEqual(1);

  await collapseButton(middle).click();
  await expect(openPanes(page)).toHaveCount(2);
  await expect(collapsedStrips(page)).toHaveCount(1);
  const strip = collapsedStrips(page).first();
  await expect(strip).toContainText('Claude 历史');
  expect(Math.round((await strip.boundingBox())!.width)).toBe(36);
  const equalCollapsed = await openPanes(page).evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().width)));
  const expectedHalf = Math.round((viewportWidth - 36 - 2) / 2);
  expect(Math.abs(equalCollapsed[0] - expectedHalf)).toBeLessThanOrEqual(1);
  expect(Math.abs(equalCollapsed[1] - expectedHalf)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: testInfo.outputPath('collapse-middle-light.png') });

  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.waitForTimeout(150);
  await page.screenshot({ path: testInfo.outputPath('collapse-middle-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

  const activeDivider = page.getByRole('separator', { name: '调整窗格大小' });
  await expect(activeDivider).toHaveCount(1);
  await expect(activeDivider).toHaveAttribute('aria-valuenow', '50');
  await activeDivider.press('ArrowRight');
  await expect(activeDivider).toHaveAttribute('aria-valuenow', '55');
  await activeDivider.press('ArrowLeft');
  await expect(activeDivider).toHaveAttribute('aria-valuenow', '50');

  const stripBox = (await strip.boundingBox())!;
  await page.mouse.click(stripBox.x + 2, stripBox.y + 120);
  await expect(openPanes(page)).toHaveCount(3);
  await expect(collapsedStrips(page)).toHaveCount(0);
  const equalRestored = await openPanes(page).evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().width)));
  expect(Math.max(...equalRestored) - Math.min(...equalRestored)).toBeLessThanOrEqual(2);

  await collapseButton(middle).focus();
  await page.keyboard.press('Enter');
  await expect(collapsedStrips(page)).toHaveCount(1);
  await expect(expandButton(collapsedStrips(page).first())).toBeFocused();
  await page.keyboard.press('Space');
  await expect(collapsedStrips(page)).toHaveCount(0);
  await expect(collapseButton(middle)).toBeFocused();

  await page.setViewportSize({ width: 1280, height: 980 });
  await collapseButton(right).focus();
  await page.keyboard.press('Enter');
  await expect(collapsedStrips(page)).toHaveCount(1);
  await expect(expandButton(collapsedStrips(page).first())).toBeFocused();
  await page.keyboard.press('Space');
  await expect(collapsedStrips(page)).toHaveCount(0);
  await expect(collapseButton(right)).toBeFocused();
  const visibleViewport = (await viewport.boundingBox())!;
  const focusedRightBtn = (await collapseButton(right).boundingBox())!;
  expect(focusedRightBtn.x).toBeGreaterThanOrEqual(visibleViewport.x - 1);
  expect(focusedRightBtn.x + focusedRightBtn.width).toBeLessThanOrEqual(visibleViewport.x + visibleViewport.width + 1);
  await page.setViewportSize({ width: 2200, height: 980 });

  await collapseButton(left).click();
  await collapseButton(openPanes(page).first()).click();
  await expect(collapsedStrips(page)).toHaveCount(2);
  await expect(openPanes(page)).toHaveCount(1);
  await expect(page.getByRole('button', { name: '收起窗格', exact: true })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('collapse-two-light.png') });

  await open(page, 'Claude 历史');
  await expect(collapsedStrips(page)).toHaveCount(1);
  await expect(openPanes(page)).toHaveCount(2);
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-claude');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('button', { name: '收起窗格', exact: true })).toHaveCount(0);
  await expect(collapsedStrips(page).filter({ visible: true })).toHaveCount(0);
  await page.setViewportSize({ width: 2200, height: 980 });
  await expect(collapsedStrips(page)).toHaveCount(1);

  await page.waitForTimeout(400);
  await page.reload();
  await expect(collapsedStrips(page)).toHaveCount(1);
  await expect(openPanes(page)).toHaveCount(2);

  await expandButton(collapsedStrips(page).first()).click();
  await expect(openPanes(page)).toHaveCount(3);
  await openPanes(page).nth(2).getByRole('button', { name: '关闭窗格', exact: true }).click();
  await expect(openPanes(page)).toHaveCount(2);
  const newRight = openPanes(page).nth(1);
  const newRightBtn = (await collapseButton(newRight).boundingBox())!;
  const newRightClose = (await newRight.getByRole('button', { name: '关闭窗格', exact: true }).boundingBox())!;
  expect(newRightBtn.x).toBeGreaterThan(newRightClose.x);

  await collapseButton(openPanes(page).nth(0)).click();
  await expect(collapsedStrips(page)).toHaveCount(1);
  await openPanes(page).first().getByRole('button', { name: '关闭窗格', exact: true }).click();
  await expect(collapsedStrips(page)).toHaveCount(0);
  await expect(openPanes(page)).toHaveCount(1);
});

test('a collapsed running pane keeps live stream, queued send, dialog drafts, web tabs, and accepts dropped tabs', async ({ page, request }) => {
  const slow = { timeout: 20_000 };
  await page.setViewportSize({ width: 2200, height: 980 });
  expect((await request.post('/__fixture/reset', { data: {
    jobMode: 'ack', clientState: { paneMinWidth: '600', conversationPanel: 'closed' }, sessions: tabSessions(['会话甲']),
  } })).ok()).toBe(true);
  await page.reload();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();

  const prompts: string[] = [];
  page.on('request', sent => {
    const body = sent.method() === 'POST' && new URL(sent.url()).pathname === '/api/agent/seed-claude'
      ? sent.postDataJSON() as { type?: string; message?: string } : undefined;
    if (body?.type === 'prompt') prompts.push(body.message!);
  });

  await open(page, 'Pi 历史');
  await split(openPanes(page).first(), '左右分屏');
  await open(page, 'Claude 历史');
  await split(openPanes(page).nth(1), '左右分屏');
  await open(page, '会话甲');
  const [left, middle] = [openPanes(page).nth(0), openPanes(page).nth(1)];
  const queue = (pane: Locator) => pane.getByRole('region', { name: '待发送', exact: true });

  await message(middle).fill('流式测试消息');
  await middle.getByRole('button', { name: '发送', exact: true }).click();
  await expect(middle.locator('[data-streaming]')).toContainText('流式', slow);
  await message(middle).fill('排队的一条');
  await middle.getByRole('button', { name: '排队', exact: true }).click();
  await expect(queue(middle)).toContainText('待发送 1 条');
  await message(middle).fill('收起前的未发草稿');

  await collapseButton(middle).click();
  const strip = collapsedStrips(page).first();
  await expect(strip).toBeVisible();
  await expect(strip.locator('[data-activity="running"]')).toBeVisible(slow);
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-claude',
    event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '收起后继续输出' } } } })).ok()).toBe(true);

  await expandButton(strip).click();
  await expect(openPanes(page)).toHaveCount(3);
  const expanded = openPanes(page).nth(1);
  await expect(expanded).toHaveAttribute('data-session', 'seed-claude');
  await expect(expanded.locator('[data-streaming]')).toContainText('收起后继续输出', slow);
  await expect(message(expanded)).toHaveValue('收起前的未发草稿');
  await expect(queue(expanded)).toContainText('待发送 1 条');

  const inputDialog = { id: 'collapse-dialog-input', method: 'input', title: '补充说明', placeholder: '输入补充' };
  expect((await request.post('/__fixture/dialog', { data: { id: 'seed-claude', dialog: inputDialog } })).ok()).toBe(true);
  await expanded.getByPlaceholder('输入补充').fill('未提交的待答草稿');
  await collapseButton(expanded).click();
  await expect(collapsedStrips(page).first().locator('[data-activity="awaiting"]')).toBeVisible(slow);
  await expandButton(collapsedStrips(page).first()).click();
  await expect(openPanes(page).nth(1).getByPlaceholder('输入补充')).toHaveValue('未提交的待答草稿');
  await openPanes(page).nth(1).getByRole('button', { name: '取消答复', exact: true }).click();

  const editorDialog = { id: 'collapse-dialog-editor', method: 'editor', title: '编辑内容', prefill: '初始' };
  expect((await request.post('/__fixture/dialog', { data: { id: 'seed-claude', dialog: editorDialog } })).ok()).toBe(true);
  await openPanes(page).nth(1).getByRole('textbox', { name: '编辑内容', exact: true }).fill('编辑后的待答草稿');
  await collapseButton(openPanes(page).nth(1)).click();
  await expandButton(collapsedStrips(page).first()).click();
  await expect(openPanes(page).nth(1).getByRole('textbox', { name: '编辑内容', exact: true })).toHaveValue('编辑后的待答草稿');
  await openPanes(page).nth(1).getByRole('button', { name: '取消答复', exact: true }).click();

  await collapseButton(openPanes(page).nth(1)).click();
  expect((await request.post('/__fixture/release', {
    data: { id: 'seed-claude', reply: { role: 'assistant', content: [{ type: 'text', text: '第一轮回答完成' }] } },
  })).ok()).toBe(true);
  await expect.poll(() => prompts, slow).toEqual(['流式测试消息', '排队的一条']);
  expect((await request.post('/__fixture/release', {
    data: { id: 'seed-claude', reply: { role: 'assistant', content: [{ type: 'text', text: '第二轮排队回答完成' }] } },
  })).ok()).toBe(true);

  await expandButton(collapsedStrips(page).first()).click();
  const settled = openPanes(page).nth(1);
  await expect(settled.getByText('第一轮回答完成', { exact: true })).toHaveCount(1, slow);
  await expect(settled.getByText('第二轮排队回答完成', { exact: true })).toHaveCount(1, slow);
  await expect(settled.getByRole('article').filter({ hasText: '排队的一条' })).toHaveCount(1, slow);
  await expect(queue(settled)).toHaveCount(0);
  await expect(message(settled)).toHaveValue('收起前的未发草稿');

  await collapseButton(settled).click();
  const collapsedMid = collapsedStrips(page).first();
  const stripBox = (await collapsedMid.boundingBox())!;
  const release = await dragTab(page, tab(left, 'Pi 历史'), { x: stripBox.x + stripBox.width / 2, y: stripBox.y + 120 });
  await expect(collapsedMid).toHaveAttribute('data-drop', 'true');
  await release();
  await expect(collapsedStrips(page)).toHaveCount(0);
  await expect(tabNames(openPanes(page).nth(1))).toHaveText(['Claude 历史', 'Pi 历史']);
  await expect(selected(page)).toHaveAttribute('data-session', 'seed-pi');
});

test('a saved layout restores open, a real web tab keeps form state across collapse, and an overflowed tab scrolls into view on expand', async ({ page, request }) => {
  await page.setViewportSize({ width: 2200, height: 980 });
  const fixturePort = Number(process.env.CLIENT_FIXTURE_PORT || 31866);
  const host = `http://127.0.0.1:${fixturePort}`;
  const previewPort = fixturePort + 18;
  const preview = `http://127.0.0.1:${previewPort}`;
  const workspace = join(mkdtempSync(join(tmpdir(), 'pf-panes-www-')), 'work');
  mkdirSync(join(workspace, 'www', 'form'), { recursive: true });
  writeFileSync(join(workspace, 'www', 'form', 'index.html'), '<!doctype html><title>表单页</title><input placeholder="网页表单" />');
  let loads = 0;
  const www = createWww({ workspaces: () => [{ path: workspace }] });
  const previewServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', preview);
    if (url.pathname.startsWith('/frame/')) return void serveFrame(req, res, url, new URL(host));
    if (url.pathname.startsWith('/files/')) {
      if (url.pathname.endsWith('/form/') || url.pathname.endsWith('/form/index.html')) loads++;
      return void www.serve(req, res, url, new URL(host));
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => previewServer.listen(previewPort, '127.0.0.1', resolve));

  try {
    const legacyLayout = {
      tree: {
        kind: 'split', id: 2, axis: 'columns', ratio: 50, even: true,
        first: { kind: 'pane', id: 0, tabs: ['seed-pi', 'web:/files/work/form/'], active: 'web:/files/work/form' },
        second: { kind: 'pane', id: 1, tabs: ['seed-claude'], active: 'seed-claude' },
      },
      selected: 1, nextId: 3,
    };
    expect((await request.post('/__fixture/reset', { data: {
      jobMode: 'ack', previewOrigin: preview, clientState: { paneMinWidth: '600', conversationPanel: 'closed', paneLayout: legacyLayout },
    } })).ok()).toBe(true);
    await page.reload();
    await expect(openPanes(page)).toHaveCount(2);
    await expect(collapsedStrips(page)).toHaveCount(0);

    const webTab = page.locator('.web-tab[data-base="/files/work/form"]');
    const formInput = page.frameLocator('.web-tab[data-base="/files/work/form"] iframe')
      .frameLocator('iframe').getByPlaceholder('网页表单');
    await expect(formInput).toBeVisible({ timeout: 20_000 });
    await formInput.fill('填了一半的网页表单');
    expect(loads).toBe(1);

    await collapseButton(openPanes(page).first()).click();
    await expect(collapsedStrips(page)).toHaveCount(1);
    await expect(webTab).toBeHidden();
    await expandButton(collapsedStrips(page).first()).click();
    await expect(webTab).toBeVisible();
    await expect(formInput).toHaveValue('填了一半的网页表单');
    expect(loads).toBe(1);
  } finally {
    await new Promise(resolve => previewServer.close(resolve));
    rmSync(join(workspace, '..'), { recursive: true, force: true });
  }
});

test('expanding a restored collapsed pane with overflowing tabs scrolls the active tab into view', async ({ page, request }) => {
  const extraTitles = Array.from({ length: 8 }, (_, index) => `超长溢出标签标题用于验证展开滚动定位-${index + 1}`);
  const overflowLayout = {
    tree: {
      kind: 'split', id: 2, axis: 'columns', ratio: 50, even: true,
      first: { kind: 'pane', id: 0, tabs: extraTitles.map((_, index) => `tab-${index}`), active: 'tab-7', collapsed: true },
      second: { kind: 'pane', id: 1, tabs: ['seed-claude'], active: 'seed-claude' },
    },
    selected: 1, nextId: 3,
  };
  expect((await request.post('/__fixture/reset', { data: {
    jobMode: 'ack',
    sessions: tabSessions(extraTitles),
    clientState: { paneMinWidth: '600', conversationPanel: 'closed', paneLayout: overflowLayout },
  } })).ok()).toBe(true);
  await page.setViewportSize({ width: 1440, height: 980 });
  await page.reload();
  await expect(collapsedStrips(page)).toHaveCount(1);
  await expandButton(collapsedStrips(page).first()).click();
  const expandedPane = openPanes(page).first();
  const activeTab = expandedPane.locator('[role="tab"][aria-selected="true"]');
  const strip = expandedPane.locator('.pane-tabs');
  await expect.poll(async () => {
    const [tabBox, stripBox] = [(await activeTab.boundingBox())!, (await strip.boundingBox())!];
    return tabBox.x >= stripBox.x - 1 && tabBox.x + tabBox.width <= stripBox.x + stripBox.width + 1;
  }).toBe(true);
});
