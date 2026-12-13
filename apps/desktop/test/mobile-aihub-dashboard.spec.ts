// carries: apps/desktop/src/renderer/dashboard/*, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/SettingsView.tsx, apps/desktop/src/renderer/settings/nav.tsx, packages/ui/src/kit/mobile-shell.ts
// The AIHub page on a phone (polyforge#318, owner 12-06; design v2 §11), once per phone width (playwright.config.ts
// phone-*) and once at 375×812: the drawer's 「AIHub」 opens it, in the phone app and in a phone's browser. A phone keeps
// 运行态势 and 我的工单, only mine, a visit's own choice that the host's client state never saves; one head row (the
// sub-pages, the AIHub, 「⋯」 with 刷新, 管理 AIHub 连接, who reads and when); 我的工单 is the statuses' row over cards
// of two lines; a detail replaces its list, 「←」 beside its title, and the back button returns to it. No ops view, no
// filters, no 「去设置 ›」 but the AIHub's own key; an AIHub before 只看我的 says to look on a computer or a tablet.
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
const more = (page: Page) => dash(page).locator('summary[aria-label="更多"]');
const cards = (page: Page) => dash(page).getByRole('list', { name: '执行列表' }).getByRole('listitem');
const settingsCell = (id: string) => ({ id, name: id, state: 'serving', server: `https://${id}.example.test/`, limit: 0, effectiveLimit: 8,
  stepTimeout: null, stallWindow: null, workspaces: [] });
const reset = { settings: { cells: [settingsCell('default')], canAddCells: true, canWriteCells: true },
  workspaces: { cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }] } };
/** One press of the app's back button; true when the page handled it. */
const back = (page: Page) => page.evaluate(() => window.__pfBack!());
const box = async (locator: Locator) => (await locator.boundingBox())!;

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

/** Nothing reaches past the window's right edge: not the document, not the page's own scroller. */
async function noOverflow(page: Page) {
  const widths = await page.evaluate(() => {
    const scroller = document.querySelector('.dash')!;
    return { page: document.documentElement.scrollWidth, window: innerWidth, dash: scroller.scrollWidth - scroller.clientWidth };
  });
  expect(widths.page).toBeLessThanOrEqual(widths.window);
  expect(widths.dash).toBeLessThanOrEqual(0);
}

/** The drawer's 「AIHub」: the page shows at 只看我的's 运行态势, the drawer closes, and the entry is the current page. */
async function openFromDrawer(page: Page, state: DashState = dashState()) {
  await routeDashboard(page, state);
  await page.goto('/');
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  const entry = rail(page).getByRole('button', { name: 'AIHub', exact: true });
  await expect(entry).not.toHaveAttribute('aria-current', 'page');
  await entry.click();
  if (!state.issue) await expect(dash(page).getByRole('region', { name: '我的运行中', exact: true })).toBeVisible();
  const drawer = page.locator('#session-navigation');
  await expect(drawer).not.toHaveClass(/is-open/);
  await expect(drawer.locator('.shell-rail-links [aria-current="page"]')).toHaveText(['AIHub']);
  expect(new URL(page.url()).pathname).toBe('/');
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

/** One head row, only mine, cards of two lines, a detail in its list's place. */
async function phoneLayout(page: Page, info: TestInfo) {
  const width = page.viewportSize()!.width;
  // The head: the two sub-pages, the AIHub and 「⋯」 on one row; the title is read aloud only.
  await expect(tabs(page).getByRole('button')).toHaveText(['运行态势', '我的工单']);
  const middles = await Promise.all([...await tabs(page).getByRole('button').all(), dash(page).locator('.dash-hub'), more(page)]
    .map(async item => { const { y, height } = await box(item); return Math.round(y + height / 2); }));
  for (const middle of middles) expect(Math.abs(middle - middles[0])).toBeLessThanOrEqual(2);
  await expect(dash(page).getByRole('heading', { name: 'AIHub', level: 1 })).toBeAttached();
  // No ops view and nothing to filter or manage from here.
  await expect(dash(page).getByRole('group', { name: '视角' })).toHaveCount(0);
  await expect(dash(page).getByRole('region', { name: '项目分布' })).toHaveCount(0);
  await expect(dash(page).getByRole('button', { name: /去设置|^管理 AIHub 连接 ›$/ })).toHaveCount(0);
  await expect(dash(page)).not.toContainText('请在电脑上打开');
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath(`aihub-phone-${width}.png`), fullPage: true });

  // 我的工单: the four statuses one row, then cards of two lines.
  await tabs(page).getByRole('button', { name: '我的工单', exact: true }).click();
  const statuses = await dash(page).getByRole('group', { name: '状态' }).getByRole('button').evaluateAll(buttons =>
    buttons.map(button => Math.round(button.getBoundingClientRect().top)));
  expect(statuses).toHaveLength(4);
  expect(new Set(statuses).size).toBe(1);
  await expect(dash(page).getByRole('combobox')).toHaveCount(0);
  await expect(dash(page).getByRole('table')).toHaveCount(0);
  await expect(cards(page).first()).toBeVisible();
  for (const card of (await cards(page).all()).slice(0, 5)) {
    const lines = await card.getByRole('button').evaluate(button => [...button.children].map(child => Math.round(child.getBoundingClientRect().height)));
    expect(lines, 'a card: its name, then its project, workflow, step and time').toHaveLength(2);
    expect((await box(card)).height).toBeLessThanOrEqual(80);
  }
  await expect(cards(page).getByText(/构建|验证|审查|该机器版本不上报/).first()).toBeVisible();
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath(`aihub-phone-mine-${width}.png`), fullPage: true });

  // A detail replaces the list, 「←」 on its title's row; the back button returns to the list.
  await cards(page).first().getByRole('button').click();
  const detail = dash(page).getByRole('region', { name: '工单详情' });
  const [link, title] = await Promise.all([detail.getByRole('button', { name: '返回列表' }), detail.getByRole('heading', { level: 3 })].map(box));
  expect(Math.abs((link.y + link.height / 2) - (title.y + title.height / 2))).toBeLessThanOrEqual(4);
  await expect(dash(page).getByRole('list', { name: '执行列表' })).toBeHidden();
  await expect(tabs(page)).toBeHidden();
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath(`aihub-phone-detail-${width}.png`), fullPage: true });
  expect(await back(page)).toBe(true);
  await expect(cards(page).first()).toBeVisible();
  await expect(detail).toHaveCount(0);
  // 「←」 does the same.
  await cards(page).first().getByRole('button').click();
  await detail.getByRole('button', { name: '返回列表' }).click();
  await expect(cards(page).first()).toBeVisible();
}

test('the drawer\'s AIHub opens 只看我的: one head row, 我的工单 as cards of two lines, a detail instead of its list', async ({ page }, info) => {
  test.setTimeout(60_000);
  await openInApp(page);
  await phoneLayout(page, info);
});

test('我的工单 counted and listed as cards; a step past 60 minutes marks its card, exactly 60 does not (v2 §18-Q2, Q4)', async ({ page }, info) => {
  test.setTimeout(60_000);
  const at = Date.parse('2026-12-05T12:00:00Z');
  await page.clock.setFixedTime(at);
  const state = dashState();
  state.rows.running = [...stepRows(at), ...state.rows.running.slice(1)];
  await openInApp(page, state);
  await expect(dash(page).getByRole('region', { name: '我的就绪', exact: true }).locator('.dash-metric-value')).toHaveText('8');
  await dash(page).getByRole('region', { name: '我的就绪', exact: true }).locator('.dash-metric-value').click();
  await expect(tabs(page).getByRole('button', { name: '我的工单', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(cards(page)).toHaveCount(8);
  await noOverflow(page);
  await dash(page).getByRole('group', { name: '状态' }).getByRole('button', { name: /^运行中/ }).click();
  const card = (name: RegExp) => cards(page).filter({ hasText: name });
  await expect(card(/#901/).locator('small')).toHaveAttribute('data-tone', 'amber');
  await expect(card(/#901/)).toContainText('超 60 分钟');
  await expect(card(/#901/).getByTitle('本步已超过 60 分钟')).toBeVisible();
  await expect(card(/#902/).locator('small')).not.toHaveAttribute('data-tone', /./);
  await expect(card(/#902/)).not.toContainText('超 60 分钟');
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath(`aihub-phone-overdue-${page.viewportSize()!.width}.png`), fullPage: true });
});

test.describe('at 375×812', () => {
  test.use({ viewport: { width: 375, height: 812 } });
  test('the same layout @phone-390-only', async ({ page }, info) => {
    test.setTimeout(60_000);
    await openInApp(page);
    expect(page.viewportSize()).toEqual({ width: 375, height: 812 });
    await phoneLayout(page, info);
  });
});

test('in the app 「⋯」 refreshes, says who reads, and 「管理 AIHub 连接」 opens 设置 at that AIHub; back returns to the page', async ({ page }, info) => {
  test.setTimeout(90_000);
  await openInApp(page);
  await tabs(page).getByRole('button', { name: '我的工单', exact: true }).click();
  await more(page).click();
  const menu = dash(page).getByRole('menu', { name: 'AIHub 操作' });
  await expect(menu.getByRole('menuitem')).toHaveText(['刷新', '管理 AIHub 连接']);
  await expect(menu).toContainText('以 林 身份');
  await expect(menu).toContainText('更新于');
  const popover = await box(menu);
  expect(popover.x).toBeGreaterThanOrEqual(0);
  expect(popover.x + popover.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await page.screenshot({ path: info.outputPath(`aihub-phone-menu-${page.viewportSize()!.width}.png`) });
  const reads = page.waitForRequest(request => request.url().includes('/api/dashboard'));
  await menu.getByRole('menuitem', { name: '刷新', exact: true }).click();
  await reads;
  await expect(menu).toBeHidden();
  await more(page).click();
  await menu.getByRole('menuitem', { name: '管理 AIHub 连接', exact: true }).click();
  await settingsAt(page, 'AIHub default', '设置 › AIHub › 连接');
  await expect(settings(page).getByRole('region', { name: 'AIHub 详情', exact: true })).toBeVisible();
  // At that AIHub a level deeper: back to 连接's list, 设置's list, then out to the AIHub page as it was left.
  for (let n = 0; n < 3; n++) expect(await back(page)).toBe(true);
  await expect(settings(page)).toHaveCount(0);
  await expect(tabs(page).getByRole('button', { name: '我的工单', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(menu).toBeHidden();
});

test('a refused key in the app: 「去设置 › AIHub（更换密钥）」 opens 连接 at the key @phone-390-only', async ({ page }) => {
  await openInApp(page, dashState({ issue: { reason: 'keyRejected', error: 'AIHub 拒绝了密钥', code: 'AUTH-401' } }));
  await expect(dash(page).getByText('AIHub 拒绝了此主机保存的密钥。')).toBeVisible();
  await dash(page).getByRole('button', { name: '去设置 › AIHub（更换密钥）', exact: true }).click();
  await settingsAt(page, 'AIHub default', '设置 › AIHub › 连接');
  await expect(settings(page).locator('[data-settings-target="key"] input')).toBeVisible();
});

test('an AIHub before 只看我的 says to look on a computer or a tablet, and offers no ops view', async ({ page }) => {
  await openInApp(page, dashState({ issue: { reason: 'mineUnsupported', error: 'old mine' } }));
  await expect(dash(page).getByText('此 AIHub 版本过旧，不支持「只看我的」。请在电脑或平板上用运维视角查看，或联系 AIHub 管理员升级。')).toBeVisible();
  await expect(dash(page).getByRole('button', { name: '切换到运维视角' })).toHaveCount(0);
  await noOverflow(page);
});

// A phone's browser (a touch screen up to 700 px wide, no app around the page): the same drawer entry, the same menu.
test('in a phone\'s browser the drawer\'s AIHub opens 只看我的, and 「⋯ → 管理 AIHub 连接」 opens 设置 at that AIHub', async ({ page }) => {
  test.setTimeout(60_000);
  expect((await page.request.post('/__fixture/reset', { data: reset })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await openFromDrawer(page);
  expect(await page.evaluate(() => 'polyforgeClient' in window)).toBe(false);
  await expect(tabs(page).getByRole('button')).toHaveText(['运行态势', '我的工单']);
  await noOverflow(page);
  await more(page).click();
  await dash(page).getByRole('menuitem', { name: '管理 AIHub 连接', exact: true }).click();
  await settingsAt(page, 'AIHub default', '设置 › AIHub › 连接');
  // ← goes up to 连接's list, then 设置's list, then closes 设置: the AIHub page again.
  await settings(page).getByRole('button', { name: '返回连接', exact: true }).click();
  await settings(page).getByRole('button', { name: '返回设置列表', exact: true }).click();
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  await expect(settings(page)).toHaveCount(0);
  await expect(dash(page).getByRole('region', { name: '我的运行中', exact: true })).toBeVisible();
});

// The host's client state is shared with the computers (polyforge#318 Q26-4): a phone's sub-page and lens are its visit's
// own, never written; a computer's saved choice does not move a phone off 运行态势 or 只看我的.
test('a phone saves neither its sub-page nor its lens, and a computer\'s saved ones do not move it @phone-390-only', async ({ page }) => {
  test.setTimeout(60_000);
  await fakeBridge(page);
  expect((await page.request.post('/__fixture/reset', { data: { ...reset, clientState: { dashboardTab: 'pools', dashboardLens: 'ops' } } })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  const lenses: string[] = [];
  page.on('request', request => {
    const lens = new URL(request.url()).searchParams.get('lens');
    if (request.url().includes('/api/dashboard') && lens) lenses.push(lens);
  });
  await openFromDrawer(page);
  await expect(tabs(page).getByRole('button', { name: '运行态势', exact: true })).toHaveAttribute('aria-current', 'page');
  await tabs(page).getByRole('button', { name: '我的工单', exact: true }).click();
  await expect(cards(page).first()).toBeVisible();
  // Past the client state's save delay (client-state.ts saveDelayMs, 300 ms): nothing was written.
  await page.waitForTimeout(1_000);
  const state = (await (await page.request.get('/api/client-state')).json()).state;
  expect([state.dashboardTab, state.dashboardLens]).toEqual(['pools', 'ops']);
  expect(new Set(lenses)).toEqual(new Set(['mine']));
});

test('dev.31 on a phone: running from the live view as cards; an AIHub before the view reads them — with why', async ({ page }, info) => {
  test.setTimeout(60_000);
  await openInApp(page, dashState({ oldHub: true }));
  await tabs(page).getByRole('button', { name: '我的工单', exact: true }).click();
  await expect(dash(page).locator('.dash-banner')).toContainText('此 AIHub 版本不提供实时数据');
  await expect(cards(page).first()).toBeVisible();
  await noOverflow(page);
  await page.screenshot({ path: info.outputPath(`aihub-phone-old-${page.viewportSize()!.width}.png`), fullPage: true });
});
