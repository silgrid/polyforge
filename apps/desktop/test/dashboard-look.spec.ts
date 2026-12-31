// carries: packages/ui/src/workitem/dashboard/charts/*, packages/ui/src/workitem/dashboard/graph/*, packages/ui/src/workitem/dashboard/dashboard.css, packages/ui/src/workitem/dashboard/pages/*.css, apps/desktop/src/renderer/tokens.css
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { contrasts } from './contrast.ts';
import { buildDashboardFixture, routeDashboardFixture } from './dashboard-fixture.ts';
import { lookThemes } from './look-fixture.ts';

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

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const board = (page: Page) => page.getByRole('main', { name: '大盘', exact: true });
const nav = (page: Page) => board(page).getByRole('navigation', { name: '大盘', exact: true });
const card = (page: Page, name: string) => board(page).locator(`section.tile[aria-label="${name}"]`);

async function openThemedDashboard(page: Page, theme: string) {
  await page.clock.setFixedTime(FIXED_NOW);
  const fixture = buildDashboardFixture({ now: FIXED_NOW });
  fixture.since = new Date(2026, 11, 29, 0, 0, 0, 0).getTime();
  fixture.work.push({ hub: 'team', wi: 'wi_506', rounds: 2, returned: 1, sessions: [] });
  expect((await page.request.post('/__fixture/reset', {
    data: {
      workspaces: { cells, list: workspaces },
      clientState: { theme, dashboardTab: 'overview', dashboardRange: '7d', dashboardAihub: 'team' },
    },
  })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await routeDashboardFixture(page, fixture);
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();
  await expect(board(page)).toBeVisible();
}

async function expectReadable(surface: Locator, name: string, least: number) {
  await expect(surface).toBeVisible();
  await surface.scrollIntoViewIfNeeded();
  const found = await contrasts(surface);
  expect(found.length, `${name}: measured texts`).toBeGreaterThanOrEqual(least);
  expect(found.filter(({ ratio }) => ratio < 4.5), `${name}: contrast >= 4.5`).toEqual([]);
}

test.use({ viewport: { width: 1440, height: 900 } });
test.setTimeout(120_000);

for (const [theme, label] of lookThemes) {
  test(`chart, bar, graph and heatmap text meets 4.5 contrast in ${label}`, async ({ page }) => {
    await openThemedDashboard(page, theme);

    await expectReadable(card(page, '谁在和谁配合').locator('svg.graph-plot'), `${label} 总览关系图`, 4);
    await expectReadable(card(page, '每天完成').locator('svg.dash-plot'), `${label} 总览每天完成`, 4);
    await expectReadable(card(page, '今天同时在跑几个').locator('svg.dash-plot'), `${label} 总览同时在跑`, 3);

    await nav(page).getByRole('button', { name: /^工单/ }).click();
    await expectReadable(card(page, '工单都在哪一步').locator('.dash-share'), `${label} 工单状态柱`, 6);
    await expectReadable(card(page, '每天新建和完成').locator('svg.dash-plot'), `${label} 工单新建完成`, 4);
    await expectReadable(card(page, '从开工到完成要多久').locator('svg.dash-plot'), `${label} 工单用时柱`, 4);

    await nav(page).getByRole('button', { name: /^任务/ }).click();
    await expectReadable(card(page, '每天跑了几次').locator('svg.dash-plot'), `${label} 任务柱图`, 4);

    await nav(page).getByRole('button', { name: /^智能体/ }).click();
    await expectReadable(card(page, '今天').locator('svg.dash-plot'), `${label} 智能体时间轴`, 4);

    await nav(page).getByRole('button', { name: /^协作/ }).click();
    await expectReadable(card(page, '谁和谁配合').locator('svg.graph-plot'), `${label} 协作关系图`, 6);
    await expectReadable(card(page, '写代码和审查来回几轮').locator('svg.dash-plot'), `${label} 协作轮数柱`, 3);

    await nav(page).getByRole('button', { name: /^团队/ }).click();
    await expectReadable(card(page, '谁哪天在忙').locator('svg.dash-plot'), `${label} 团队热力图`, 6);

    await nav(page).getByRole('button', { name: /^用量/ }).click();
    await expectReadable(card(page, '每天用了多少').locator('svg.dash-plot'), `${label} 用量柱图`, 4);
  });
}
