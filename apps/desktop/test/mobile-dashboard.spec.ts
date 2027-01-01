// carries: packages/ui/src/workitem/dashboard/*, packages/ui/src/workitem/dashboard/pages/*, packages/ui/src/workitem/dashboard/parts/*, packages/ui/src/workitem/dashboard/charts/*, packages/ui/src/workitem/dashboard/graph/*
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { buildDashboardFixture, routeDashboardFixture } from './dashboard-fixture.ts';
import { fakeAndroidApp, pressBack } from './fake-bridges.ts';
import { missed } from './finger-target.ts';
import { fromDrawer, realHeight } from './phone-fixture.ts';

const FIXED_NOW = new Date(2026, 11, 31, 14, 6, 0, 0).getTime();

const cells = [
  { profile: 'own', state: 'serving', configHash: 'sha-0', builtin: 'unknown' },
  { profile: 'team', state: 'serving', configHash: 'sha-1' },
  { profile: 'out', state: 'serving', configHash: 'sha-2' },
];
const workspaces = [
  { path: '/fixture/shop', name: 'shop-web', bindings: [{ profile: 'team', projects: ['商城前端', '订单服务', '移动端', '运维脚本'] }] },
  { path: '/fixture/out', name: 'member-mini', bindings: [{ profile: 'out', projects: ['会员小程序', '活动页'] }] },
  { path: '/fixture/own', name: 'notes', bindings: [{ profile: 'own', projects: ['个人笔记'] }] },
];

const ALL_PAGES = [
  { id: 'overview', label: '总览', ready: '谁在和谁配合' },
  { id: 'tickets', label: '工单', ready: '工单都在哪一步' },
  { id: 'tasks', label: '任务', ready: '工作流和定时器' },
  { id: 'agents', label: '智能体', ready: '今天' },
  { id: 'links', label: '协作', ready: '协作关系' },
  { id: 'team', label: '团队', ready: '成员进行中的工单' },
  { id: 'usage', label: '用量', ready: '账号额度' },
] as const;

const board = (page: Page) => page.getByRole('main', { name: '大盘', exact: true });
const nav = (page: Page) => board(page).getByRole('navigation', { name: '大盘', exact: true });
const filters = (page: Page) => board(page).getByRole('group', { name: '筛选', exact: true });
const card = (page: Page, name: string) => board(page).locator(`section.tile[aria-label="${name}"]`);

async function openPhoneDashboard(page: Page, clientState: Record<string, unknown> = {}) {
  await fakeAndroidApp(page);
  await page.clock.setFixedTime(FIXED_NOW);
  const fixture = buildDashboardFixture({ now: FIXED_NOW });
  expect((await page.request.post('/__fixture/reset', {
    data: {
      workspaces: { cells, list: workspaces },
      clientState: { dashboardRange: '7d', dashboardAihub: 'team', ...clientState },
    },
  })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await routeDashboardFixture(page, fixture);
  await page.route(/\/api\/dashboard\/agents(\?.*)?$/, route => route.fulfill({
    json: {
      profile: 'team',
      readAt: new Date(fixture.now).toISOString(),
      me: 'me',
      agents: [{
        address: 'lin/mac/shop-agent',
        user_id: 'lin',
        user_name: '林川',
        machine_id: 'mac-lin',
        machine_name: '林川的电脑',
        session_id: 's-pub-1',
        title: '商城前端改版会话',
        projects: ['商城前端'],
        harness: 'claude',
        model: 'claude-opus-5-5',
        last_active_at: new Date(fixture.now - 10 * 60_000).toISOString(),
      }],
    },
  }));
  await page.goto('/');
  await fromDrawer(page, '大盘');
  await expect(board(page)).toHaveAttribute('data-phone', 'true');
}

async function expectNoHorizontalOverflow(page: Page, where: string) {
  const overflow = await page.evaluate(() => {
    const sc = document.querySelector<HTMLElement>('.board-scroll');
    return {
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      scroll: sc ? sc.scrollWidth - sc.clientWidth : 0,
    };
  });
  expect(overflow.doc, `${where}: document width`).toBeLessThanOrEqual(1);
  expect(overflow.scroll, `${where}: board scroll width`).toBeLessThanOrEqual(1);
}

async function expectActiveTabVisible(page: Page, label: string) {
  const active = nav(page).getByRole('button', { name: new RegExp(`^${label}`) });
  await expect(active).toHaveAttribute('aria-current', 'page');
  await expect.poll(async () => active.evaluate(button => {
    const list = button.parentElement!;
    const a = button.getBoundingClientRect();
    const l = list.getBoundingClientRect();
    return a.left >= l.left - 1 && a.right <= l.right + 1;
  }), { message: `${label} tab scrolled into view` }).toBe(true);
}

async function expectTeamBlankAligned(page: Page) {
  const blank = card(page, '成员进行中的工单').locator('.crew article', { hasText: '手上没有在做的工单。' }).first();
  await expect(blank).toBeVisible();
  const delta = await blank.evaluate(article => {
    const face = article.querySelector<HTMLElement>('.dash-face')!;
    const note = article.querySelector<HTMLElement>('.crew-tickets .blank')!;
    const textLeft = note.getBoundingClientRect().left + parseFloat(getComputedStyle(note).paddingLeft);
    return Math.abs(textLeft - face.getBoundingClientRect().left);
  });
  expect(delta, 'team empty ticket note aligns with teammate header').toBeLessThanOrEqual(1);
}

async function checkAllSevenPages(page: Page, checkTouch: boolean) {
  for (const item of ALL_PAGES) {
    const tab = nav(page).getByRole('button', { name: new RegExp(`^${item.label}`) });
    await tab.click();
    await expect(card(page, item.ready)).toBeVisible();
    await expectActiveTabVisible(page, item.label);
    await expectNoHorizontalOverflow(page, item.label);
    if (checkTouch) {
      expect(await missed(board(page), item.label), `${item.label}: touch targets`).toEqual([]);
    }
  }
  await nav(page).getByRole('button', { name: /^协作/ }).click();
  await filters(page).getByRole('group', { name: '看谁的', exact: true }).getByRole('button', { name: '全队', exact: true }).click();
  await expect(card(page, '队友公开的会话')).toBeVisible();
  await expectNoHorizontalOverflow(page, '协作全队');
  const splitStacked = await card(page, '协作关系').evaluate(tile => {
    const box = tile.querySelector<HTMLElement>('.graph-box')!.getBoundingClientRect();
    const side = tile.querySelector<HTMLElement>('.graph-side')!.getBoundingClientRect();
    return side.top >= box.bottom - 1;
  });
  expect(splitStacked, 'graph detail sits below graph on phone').toBe(true);

  await nav(page).getByRole('button', { name: /^团队/ }).click();
  await expectTeamBlankAligned(page);
  await filters(page).getByRole('group', { name: '看多久', exact: true }).getByRole('button', { name: '30 天', exact: true }).click();
  const heat = card(page, '谁哪天在忙');
  await expect(heat).toBeVisible();
  const heatScroll = await heat.locator('.team-heat-scroll').evaluate(el => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  expect(heatScroll.scrollWidth, '30d heatmap scrolls inside its own card').toBeGreaterThan(heatScroll.clientWidth);
  const cellWidth = await heat.locator('.team-heat-cell rect').first().evaluate(el => el.getBoundingClientRect().width);
  expect(cellWidth).toBeGreaterThanOrEqual(22);
  await expectNoHorizontalOverflow(page, '团队 30 天');
}

test.describe.configure({ timeout: 120_000 });

test('all seven dashboard pages fit both phone width ends, scroll wide cards inside themselves, and keep controls tappable', async ({ page }, info) => {
  await realHeight(page, info);
  await openPhoneDashboard(page);
  await checkAllSevenPages(page, true);
});

test('at 390px opening a later page scrolls the top nav to it without highlighting 总览, and all seven pages fit @phone-390-only', async ({ page }, info) => {
  await realHeight(page, info);
  for (const tab of [
    { id: 'links', label: '协作', ready: '谁和谁配合' },
    { id: 'team', label: '团队', ready: '每个人手上的活' },
    { id: 'usage', label: '用量', ready: '账号额度' },
  ] as const) {
    await openPhoneDashboard(page, { dashboardTab: tab.id });
    await expect(card(page, tab.ready)).toBeVisible();
    await expectActiveTabVisible(page, tab.label);
    const overview = nav(page).getByRole('button', { name: /^总览/ });
    await expect(overview).not.toHaveAttribute('aria-current');
    await overview.hover();
    await expect(overview).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  }
  await checkAllSevenPages(page, false);
});

test('Android back steps back one drawer layer, closes the drawer, then leaves the dashboard @phone-390-only', async ({ page }, info) => {
  await realHeight(page, info);
  await openPhoneDashboard(page, { dashboardTab: 'overview' });
  const trigger = board(page).getByRole('button', { name: /手上的工单/ });
  await trigger.click();

  const listDialog = page.getByRole('dialog', { name: '手上的工单', exact: true });
  await expect(listDialog).toBeVisible();
  const box = (await listDialog.boundingBox())!;
  expect(Math.round(box.width)).toBe(page.viewportSize()!.width);

  await listDialog.getByRole('button', { name: /结算页支持叠加优惠券/ }).click();
  const ticketDialog = page.getByRole('dialog', { name: '结算页支持叠加优惠券', exact: true });
  await expect(ticketDialog).toBeVisible();

  expect(await pressBack(page)).toBe(true);
  await expect(listDialog).toBeVisible();
  await expect(ticketDialog).toHaveCount(0);

  expect(await pressBack(page)).toBe(true);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(board(page)).toBeVisible();

  expect(await pressBack(page)).toBe(true);
  await expect(board(page)).toHaveCount(0);
});

test('drawer scrim stays translucent on hover and closes the drawer when tapped @phone-390-only', async ({ page }, info) => {
  await realHeight(page, info);
  await openPhoneDashboard(page, { dashboardTab: 'overview' });
  await board(page).getByRole('button', { name: /手上的工单/ }).click();

  const dialog = page.getByRole('dialog', { name: '手上的工单', exact: true });
  const scrim = page.getByRole('button', { name: '关闭小窗', exact: true });
  await expect(dialog).toBeVisible();
  await expect(scrim).toHaveCSS('background-color', 'rgba(0, 0, 0, 0.22)');

  await scrim.hover({ position: { x: 100, y: 60 } });
  await expect(scrim).toHaveCSS('background-color', 'rgba(0, 0, 0, 0.22)');

  await scrim.click({ position: { x: 100, y: 60 } });
  await expect(dialog).toHaveCount(0);
});
