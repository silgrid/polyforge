// carries: apps/client/src/renderer/dashboard/*, apps/client/src/renderer/App.tsx, apps/client/src/renderer/SettingsView.tsx, apps/client/src/renderer/settings/nav.tsx
// The AIHub page on a phone (design v2 §11, §15 B9; v1 §11 A8), once per phone width (playwright.config.ts phone-*) and
// once at 375×812: the drawer's 「AIHub」 opens it, in the phone app and in a phone's browser; the sub-pages are one row
// of tabs on top, the lens takes a whole row, tables become cards, a detail replaces its list and the back button
// returns to it; each 「去设置 ›」 opens 设置 on its page, as on a desktop.
import { expect, test } from '@playwright/test';
import type { Locator, Page, TestInfo } from '@playwright/test';
import { dashState, routeDashboard, stepRows } from './aihub-dashboard-fixture.ts';
import type { DashState } from './aihub-dashboard-fixture.ts';

declare global {
  interface Window { __pfBack?: () => boolean }
}

const dash = (page: Page) => page.getByRole('main', { name: 'AIHub', exact: true });
const tabs = (page: Page) => dash(page).getByRole('navigation', { name: 'AIHub 子页' });
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const settingsCell = (id: string) => ({ id, name: id, state: 'serving', server: `https://${id}.example.test/`, limit: 0, effectiveLimit: 8,
  stepTimeout: null, stallWindow: null, workspaces: [] });
const reset = { settings: { cells: [settingsCell('default')], canAddCells: true, canWriteCells: true },
  workspaces: { cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }] } };
/* A card's row is named with its columns' names (the cards' labels): 「项目 web 运行 37 …」. */
/** One press of the app's back button; true when the page handled it. */
const back = (page: Page) => page.evaluate(() => window.__pfBack!());

async function fakeBridge(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({
      platform: 'android', version: '0.1.0-test',
      onBack(listener: () => boolean) {
        window.__pfBack = listener;
        return () => { if (window.__pfBack === listener) window.__pfBack = undefined; };
      },
    }) });
  });
}

/** Nothing reaches past the window's right edge: not the document, not the page's own scroller, not the tab row. */
async function noOverflow(page: Page) {
  const widths = await page.evaluate(() => {
    const scroller = document.querySelector('.dash')!;
    const row = document.querySelector('.dash-tabs')!;
    return { page: document.documentElement.scrollWidth, window: innerWidth, dash: scroller.scrollWidth - scroller.clientWidth,
      tabs: row.scrollWidth - row.clientWidth };
  });
  expect(widths.page).toBeLessThanOrEqual(widths.window);
  expect(widths.dash).toBeLessThanOrEqual(0);
  expect(widths.tabs).toBeLessThanOrEqual(0);
}

/** The drawer's 「AIHub」: the page shows, the drawer closes, and the entry is the current page as on the desktop's rail. */
async function openFromDrawer(page: Page, state: DashState = dashState()) {
  await routeDashboard(page, state);
  await page.goto('/');
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  const entry = rail(page).getByRole('button', { name: 'AIHub', exact: true });
  await expect(entry).not.toHaveAttribute('aria-current', 'page');
  await entry.click();
  await expect(dash(page).getByRole('region', { name: '运行中', exact: true })).toBeVisible();
  // The drawer closed (it leaves the accessibility tree), its entry now the one current page, as on the desktop's rail.
  const drawer = page.locator('#session-navigation');
  await expect(drawer).not.toHaveClass(/is-open/);
  await expect(drawer.locator('.shell-rail-links [aria-current="page"]')).toHaveText(['AIHub']);
  // The page itself, in this window: not the old page's address, not a link out.
  expect(new URL(page.url()).pathname).toBe('/');
  await expect(rail(page).getByRole('link', { name: /aihub/i })).toHaveCount(0);
}

async function openInApp(page: Page, state?: DashState) {
  await fakeBridge(page);
  expect((await page.request.post('/__fixture/reset', { data: reset })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await openFromDrawer(page, state);
}

/** 设置 shows one page on the whole screen: its title, and the path it sits under. */
async function settingsAt(page: Page, title: string, path: string) {
  const head = settings(page).locator('.pf-settings-head');
  await expect(head.getByRole('heading', { level: 2 })).toHaveText(title);
  await expect(head.locator('small')).toHaveText(path);
  const { width, height } = page.viewportSize()!;
  expect(await settings(page).boundingBox()).toEqual({ x: 0, y: 0, width, height });
}

/** B9: four tabs on one row, the lens a row of its own in two halves, tables as cards, a detail instead of its list. */
async function phoneLayout(page: Page, info: TestInfo) {
  const width = page.viewportSize()!.width;
  // The five tabs (dev.31 adds 模型与 harness) share one row.
  const tops = await tabs(page).getByRole('button').evaluateAll(buttons => buttons.map(button => Math.round(button.getBoundingClientRect().top)));
  expect(tops).toHaveLength(5);
  expect(new Set(tops).size).toBe(1);
  // The lens: a row of its own, two equal halves.
  const lens = dash(page).getByRole('group', { name: '视角' });
  const [ops, mine] = await lens.getByRole('button').evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect()));
  expect(Math.abs(ops.width - mine.width)).toBeLessThanOrEqual(1);
  expect(Math.round(ops.top)).toBe(Math.round(mine.top));
  const bar = await dash(page).locator('.dash-bar').evaluate(element => {
    const style = getComputedStyle(element);
    return element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  });
  expect(Math.abs((await lens.evaluate(element => element.getBoundingClientRect().width)) - bar)).toBeLessThanOrEqual(1);
  // A phone has 设置: each jump is the desktop's button, never a sentence sending the reader to a computer.
  await expect(dash(page).getByRole('button', { name: '管理 AIHub 连接 ›', exact: true })).toBeVisible();
  await expect(dash(page).getByRole('button', { name: '去设置 › 工作空间', exact: true }).first()).toBeVisible();
  await expect(dash(page)).not.toContainText('请在电脑上打开');
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath(`aihub-phone-${width}.png`), fullPage: true });
  // 执行: cards, each value under its column's name.
  await tabs(page).getByRole('button', { name: '执行', exact: true }).click();
  const table = dash(page).getByRole('table', { name: '执行列表' });
  await expect(table.locator('tbody tr')).toHaveCount(25);
  await expect(table.locator('thead')).toBeHidden();
  expect(await table.locator('tbody td[data-label="机器"]').first().evaluate(cell => getComputedStyle(cell, '::before').content)).toBe('"机器"');
  await noOverflow(page);
  // dev.31: running's cards carry the live view's step and model, each under its name
  expect(await table.locator('tbody td[data-label="harness · 模型"]').first().evaluate(cell => getComputedStyle(cell, '::before').content)).toBe('"harness · 模型"');
  await expect(table.locator('tbody td[data-label="步骤"]').filter({ hasText: /构建|验证|审查|该机器版本不上报/ }).first()).toBeVisible();
  // A detail replaces the list; the back button returns to it.
  await dash(page).getByRole('combobox', { name: '机器' }).selectOption('本机');
  await table.getByRole('row', { name: /#286/ }).getByRole('button').click();
  const detail = dash(page).getByRole('region', { name: '工单详情' });
  await expect(detail.getByRole('button', { name: '返回列表' })).toBeVisible();
  await expect(table).toBeHidden();
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath(`aihub-phone-detail-${width}.png`), fullPage: true });
  expect(await back(page)).toBe(true);
  await expect(table).toBeVisible();
  await expect(detail).toHaveCount(0);
  await tabs(page).getByRole('button', { name: '执行池', exact: true }).click();
  await expect(dash(page).getByRole('table', { name: '机器' })).toBeVisible();
  await expect(dash(page).getByRole('button', { name: '去设置 › 用户', exact: true })).toBeVisible();
  await noOverflow(page);
  await tabs(page).getByRole('button', { name: '项目', exact: true }).click();
  await dash(page).getByRole('navigation', { name: '项目列表' }).getByRole('button', { name: /^polyforge/ }).click();
  await expect(dash(page).getByRole('region', { name: '项目详情' }).getByRole('button', { name: '去设置 › 项目', exact: true })).toBeVisible();
  await expect(dash(page)).not.toContainText('请在电脑上打开');
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath(`aihub-phone-project-${width}.png`), fullPage: true });
  expect(await back(page)).toBe(true);
  await expect(dash(page).getByRole('navigation', { name: '项目列表' })).toBeVisible();
}

test('the drawer\'s AIHub opens the page: one row of five tabs, the lens a whole row, cards, a detail instead of its list (B9, A8)', async ({ page }, info) => {
  test.setTimeout(60_000);
  await openInApp(page);
  await phoneLayout(page, info);
});

test('只看我的 on a phone: my queue counted and listed as cards; a step past 60 minutes marks its card\'s 已运行, exactly 60 does not (v2 §18-Q2, Q4)', async ({ page }, info) => {
  test.setTimeout(60_000);
  const at = Date.parse('2026-12-05T12:00:00Z');
  await page.clock.setFixedTime(at);
  const state = dashState();
  state.rows.running = [...stepRows(at), ...state.rows.running.slice(1)];
  await openInApp(page, state);
  await dash(page).getByRole('group', { name: '视角' }).getByRole('button', { name: '只看我的' }).click();
  await expect(dash(page).getByRole('region', { name: '我的排队', exact: true }).locator('.dash-metric-value')).toHaveText('8');
  await dash(page).getByRole('region', { name: '我的排队', exact: true }).locator('.dash-metric-value').click();
  const table = dash(page).getByRole('table', { name: '执行列表' });
  await expect(table.locator('tbody tr')).toHaveCount(8);
  await noOverflow(page);
  await dash(page).getByRole('group', { name: '状态' }).getByRole('button', { name: /^运行中/ }).click();
  const ran = (name: RegExp) => table.getByRole('row', { name }).locator('td[data-label="已运行"]');
  await expect(ran(/#901/)).toHaveAttribute('data-tone', 'amber');
  await expect(ran(/#901/)).toContainText('本步已超过 60 分钟');
  await expect(ran(/#901/)).toBeVisible();
  await expect(ran(/#902/)).not.toHaveAttribute('data-tone', /./);
  await expect(ran(/#902/)).not.toContainText('本步已超过');
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath(`aihub-phone-mine-${page.viewportSize()!.width}.png`), fullPage: true });
});

test.describe('at 375×812', () => {
  test.use({ viewport: { width: 375, height: 812 } });
  test('the same layout (B9)', async ({ page }, info) => {
    test.setTimeout(60_000);
    // One more width, not one more per project.
    test.skip(info.project.name !== 'phone-390', 'runs once');
    await openInApp(page);
    expect(page.viewportSize()).toEqual({ width: 375, height: 812 });
    await phoneLayout(page, info);
  });
});

test('in the app each 「去设置 ›」 opens 设置 on its page, and the back button returns to the AIHub page', async ({ page }, info) => {
  test.setTimeout(90_000);
  await openInApp(page);
  /**
   * Back from a page 设置 opened on: up to 设置's list, then out to the AIHub page as it was left. Opened at an object (an
   * AIHub, a project) a phone shows it a level deeper (dev.31 PHONESET): one more back, to its page's list, first.
   */
  async function backToDash(deeper = false) {
    if (deeper) expect(await back(page)).toBe(true);
    expect(await back(page)).toBe(true);
    expect(await back(page)).toBe(true);
    await expect(settings(page)).toHaveCount(0);
    await expect(dash(page)).toBeVisible();
  }
  await dash(page).getByRole('button', { name: '管理 AIHub 连接 ›', exact: true }).click();
  await settingsAt(page, 'AIHub default', '设置 › AIHub › 连接');
  await expect(settings(page).getByRole('region', { name: 'AIHub 详情', exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath(`aihub-phone-settings-${page.viewportSize()!.width}.png`) });
  await backToDash(true);
  await dash(page).getByRole('region', { name: '项目分布' }).getByRole('row', { name: /^项目 web / }).getByRole('button', { name: '去设置 › 工作空间', exact: true }).click();
  await settingsAt(page, '工作空间', '设置');
  await backToDash();
  await tabs(page).getByRole('button', { name: '项目', exact: true }).click();
  await dash(page).getByRole('navigation', { name: '项目列表' }).getByRole('button', { name: /^polyforge/ }).click();
  await dash(page).getByRole('region', { name: '项目详情' }).getByRole('button', { name: '去设置 › 项目', exact: true }).click();
  await settingsAt(page, 'polyforge', '设置 › AIHub › 项目');
  await backToDash(true);
  // The project shown before the jump is still the one shown.
  await expect(dash(page).getByRole('region', { name: '项目详情' })).toBeVisible();
  await tabs(page).getByRole('button', { name: '执行池', exact: true }).click();
  await dash(page).getByRole('button', { name: '去设置 › 用户', exact: true }).click();
  // 设置 › AIHub › 用户 is listed only while the key is an AIHub admin's; this fixture's key is not, so it opens on 连接, at
  // that AIHub.
  await settingsAt(page, 'AIHub default', '设置 › AIHub › 连接');
  await backToDash(true);
  await expect(tabs(page).getByRole('button', { name: '执行池', exact: true })).toHaveAttribute('aria-current', 'page');
});

test('a refused key in the app: 「去设置 › AIHub（更换密钥）」 opens 连接 at the key', async ({ page }) => {
  await fakeBridge(page);
  expect((await page.request.post('/__fixture/reset', { data: reset })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await routeDashboard(page, dashState({ issue: { reason: 'keyRejected', error: 'AIHub 拒绝了密钥', code: 'AUTH-401' } }));
  await page.goto('/');
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await rail(page).getByRole('button', { name: 'AIHub', exact: true }).click();
  await expect(dash(page).getByText('AIHub 拒绝了此主机保存的密钥。')).toBeVisible();
  await dash(page).getByRole('button', { name: '去设置 › AIHub（更换密钥）', exact: true }).click();
  await settingsAt(page, 'AIHub default', '设置 › AIHub › 连接');
  await expect(settings(page).locator('[data-settings-target="key"] input')).toBeVisible();
});

// A phone's browser (a touch screen up to 700 px wide, no app around the page): the same drawer entry, the same jumps.
test('in a phone\'s browser the drawer\'s AIHub opens the page, and 「去设置 ›」 opens 设置 on its page', async ({ page }) => {
  test.setTimeout(60_000);
  expect((await page.request.post('/__fixture/reset', { data: reset })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await openFromDrawer(page);
  expect(await page.evaluate(() => 'polyforgeClient' in window)).toBe(false);
  await expect(dash(page)).not.toContainText('请在电脑上打开');
  await noOverflow(page);
  await dash(page).getByRole('region', { name: '项目分布' }).getByRole('row', { name: /^项目 web / }).getByRole('button', { name: '去设置 › 工作空间', exact: true }).click();
  await settingsAt(page, '工作空间', '设置');
  // ← goes up to 设置's list, then closes 设置: the AIHub page again.
  await settings(page).getByRole('button', { name: '返回设置列表', exact: true }).click();
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  await expect(settings(page)).toHaveCount(0);
  await expect(dash(page).getByRole('region', { name: '运行中', exact: true })).toBeVisible();
});

test('dev.31 on a phone: running from the live view, filtered by model as cards, no per-row relay; an AIHub before the view reads — with why', async ({ page }, info) => {
  test.setTimeout(60_000);
  await openInApp(page);
  await tabs(page).getByRole('button', { name: '执行', exact: true }).click();
  const table = dash(page).getByRole('table', { name: '执行列表' });
  await dash(page).getByRole('combobox', { name: '模型' }).selectOption('Claude Code · claude-opus-5-5');
  await expect(dash(page).locator('.dash-pager span')).toHaveText('第 1–25 条，共 28 条');
  await expect(table.locator('td[data-label="harness · 模型"]').filter({ hasNotText: 'Claude Code · claude-opus-5-5' })).toHaveCount(0);
  await expect(table).not.toContainText('点开读取');
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath(`aihub-phone-live-${page.viewportSize()!.width}.png`), fullPage: true });
  await tabs(page).getByRole('button', { name: '模型与 harness', exact: true }).click();
  await expect(dash(page).getByRole('region', { name: '现在在跑' }).locator('tbody tr')).toHaveCount(2);
  await noOverflow(page);
  // The tab is saved to the host's client state a moment later (client-state.ts saveDelayMs): wait for it, so it does not
  // land after the reset below and open the next page on 模型与 harness.
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.dashboardTab).toBe('models');

  const old = await page.context().newPage();
  await openInApp(old, dashState({ oldHub: true }));
  await tabs(old).getByRole('button', { name: '执行', exact: true }).click();
  await expect(dash(old).locator('.dash-banner')).toContainText('此 AIHub 版本不提供实时数据');
  await expect(dash(old).getByRole('table', { name: '执行列表' }).locator('td[data-label="harness · 模型"]').first()).toHaveText(/—$/);
  await noOverflow(old);
});

// Less stacked on a phone (owner 12-05, feedback 5): 执行's statuses a row of their own and its six selects two to a row; a
// card's field one line — its column's name at the left, the value and its note beside it —, a work item's name heading
// its card, an empty 标记 left out; 项目分布's numbers on one line under the project; 返回列表 beside the detail's title.
test('less stacked on a phone: filters two to a row, a card\'s field one line, a small table\'s numbers on one line (owner 12-05)', async ({ page }, info) => {
  test.setTimeout(60_000);
  await openInApp(page);
  const box = (locator: Locator) => locator.evaluate(element => {
    const { top, bottom } = element.getBoundingClientRect();
    return { top, bottom, middle: Math.round((top + bottom) / 2) };
  });
  const lines = (locator: Locator) => locator.evaluate(element => {
    const style = getComputedStyle(element);
    const height = element.getBoundingClientRect().height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    return Math.round(height / parseFloat(style.lineHeight));
  });
  // 项目分布: a project's 运行, 排队 and 受阻 on one line under its name.
  const web = dash(page).getByRole('region', { name: '项目分布' }).getByRole('row', { name: /^项目 web / });
  const [name, ...numbers] = await Promise.all(['项目', '运行', '排队', '受阻'].map(label => box(web.locator(`[data-label="${label}"]`))));
  expect(new Set(numbers.map(number => number.middle)).size).toBe(1);
  expect(numbers[0].top).toBeGreaterThanOrEqual(name.bottom);
  // 执行, running: the statuses a row of their own above the six selects, two to a row.
  await tabs(page).getByRole('button', { name: '执行', exact: true }).click();
  const table = dash(page).getByRole('table', { name: '执行列表' });
  await expect(table.locator('tbody tr')).toHaveCount(25);
  const selects = await Promise.all(['工作流', '步骤', 'harness', '模型', '机器', '分组'].map(label =>
    box(dash(page).getByRole('combobox', { name: label, exact: true }))));
  const rows = selects.map(select => select.middle);
  expect([rows[0], rows[2], rows[4]]).toEqual([rows[1], rows[3], rows[5]]);
  expect(new Set(rows).size).toBe(3);
  expect((await box(dash(page).getByRole('group', { name: '状态' }))).bottom).toBeLessThanOrEqual(selects[0].top);
  // A card: the work item's name heads it with no column name; each field one line; no empty 标记.
  const card = table.locator('tbody tr').first();
  expect(await card.locator('td[data-label="工单"]').evaluate(cell => getComputedStyle(cell, '::before').content)).toBe('none');
  for (const label of ['项目 · 工作流', '机器', '已运行', '步骤', 'harness · 模型']) {
    expect(await lines(card.locator(`td[data-label="${label}"]`)), label).toBe(1);
  }
  await expect(card.locator('td[data-label="标记"]')).toBeHidden();
  await expect(table.locator('tbody tr').filter({ has: page.locator('.dash-tag') }).first().locator('td[data-label="标记"]')).toBeVisible();
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath(`aihub-phone-dense-${page.viewportSize()!.width}.png`), fullPage: true });
  // A detail: 「返回列表」 on its title's row.
  await card.getByRole('button').first().click();
  const detail = dash(page).getByRole('region', { name: '工单详情' });
  const [link, title] = await Promise.all([detail.getByRole('button', { name: '返回列表' }), detail.getByRole('heading', { level: 3 })].map(box));
  expect(link.top).toBeGreaterThanOrEqual(title.top - 2);
  expect(link.bottom).toBeLessThanOrEqual(title.bottom + 2);
  await noOverflow(page);
});
