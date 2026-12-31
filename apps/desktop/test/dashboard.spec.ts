// carries: packages/ui/src/workitem/dashboard/*, packages/ui/src/workitem/dashboard/pages/*, packages/ui/src/kit/client-state.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { buildDashboardFixture, routeDashboardFixture } from './dashboard-fixture.ts';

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
const filters = (page: Page) => board(page).getByRole('group', { name: '筛选', exact: true });
const rangeGroup = (page: Page) => filters(page).getByRole('group', { name: '看多久', exact: true });
const scopeGroup = (page: Page) => filters(page).getByRole('group', { name: '看谁的', exact: true });
const projectSelect = (page: Page) => filters(page).getByRole('combobox', { name: '项目', exact: true });
const hubSelect = (page: Page) => filters(page).getByRole('combobox', { name: 'AIHub', exact: true });

async function openDashboard(page: Page, clientState: Record<string, unknown> = {}) {
  const fixture = buildDashboardFixture();
  expect((await page.request.post('/__fixture/reset', {
    data: { workspaces: { cells, list: workspaces }, clientState },
  })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  const requests = await routeDashboardFixture(page, fixture);
  await page.route(/\/api\/dashboard\/agents(\?.*)?$/, route => route.fulfill({
    json: { profile: 'team', readAt: new Date(fixture.now).toISOString(), me: 'me', agents: [] },
  }));
  await page.route(/\/api\/dashboard\/item(\?.*)?$/, route => route.fulfill({
    json: {
      profile: 'team',
      readAt: new Date(fixture.now).toISOString(),
      item: { id: 'wi_501', slug: '商城前端#501', project: '商城前端', goal: '结算页支持叠加优惠券', status: 'needs_owner', content: '这是工单 #501 的正文内容。' },
    },
  }));
  await page.goto('/');
  await rail(page).getByRole('button', { name: 'AIHub', exact: true }).click();
  await expect(board(page)).toBeVisible();
  return { fixture, requests };
}

test.use({ viewport: { width: 1440, height: 900 } });

test('opens on 总览 with the five pages, switches pages and filters, and restores page and range after reload', async ({ page }) => {
  const { requests } = await openDashboard(page);
  await expect(nav(page).getByRole('button')).toHaveCount(5);
  for (const label of ['总览', '工单', '任务', '智能体', '协作']) {
    await expect(nav(page).getByRole('button', { name: new RegExp(`^${label}`) })).toBeVisible();
  }
  await expect(nav(page).getByRole('button', { name: /^总览/ })).toHaveAttribute('aria-current', 'page');
  await expect(rangeGroup(page).getByRole('button', { name: '7 天', exact: true })).toHaveAttribute('aria-pressed', 'true');

  const savedRange = page.waitForResponse(res => new URL(res.url()).pathname === '/api/client-state' && res.request().method() === 'PATCH');
  await rangeGroup(page).getByRole('button', { name: '30 天', exact: true }).click();
  await savedRange;
  await expect(rangeGroup(page).getByRole('button', { name: '30 天', exact: true })).toHaveAttribute('aria-pressed', 'true');

  await projectSelect(page).selectOption('hub:team');
  await expect(projectSelect(page)).toHaveValue('hub:team');
  await projectSelect(page).selectOption('team/商城前端');
  await expect(projectSelect(page)).toHaveValue('team/商城前端');

  const savedPage = page.waitForResponse(res => new URL(res.url()).pathname === '/api/client-state' && res.request().method() === 'PATCH');
  await nav(page).getByRole('button', { name: /^任务/ }).click();
  await savedPage;
  await expect(nav(page).getByRole('button', { name: /^任务/ })).toHaveAttribute('aria-current', 'page');
  await expect.poll(() => requests.some(req => req.path === '/api/dashboard/tasks')).toBe(true);

  await page.reload();
  await rail(page).getByRole('button', { name: 'AIHub', exact: true }).click();
  await expect(nav(page).getByRole('button', { name: /^任务/ })).toHaveAttribute('aria-current', 'page');
  await expect(rangeGroup(page).getByRole('button', { name: '30 天', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

test('mine/team toggle appears only on 工单 and 协作; team AIHub picker excludes built-in and remembers the choice', async ({ page }) => {
  await openDashboard(page);
  await expect(scopeGroup(page)).toHaveCount(0);

  await nav(page).getByRole('button', { name: /^任务/ }).click();
  await expect(scopeGroup(page)).toHaveCount(0);
  await nav(page).getByRole('button', { name: /^智能体/ }).click();
  await expect(scopeGroup(page)).toHaveCount(0);

  await nav(page).getByRole('button', { name: /^工单/ }).click();
  await expect(scopeGroup(page)).toBeVisible();
  await expect(scopeGroup(page).getByRole('button', { name: '我的', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(hubSelect(page)).toHaveCount(0);

  const savedScope = page.waitForResponse(res => new URL(res.url()).pathname === '/api/client-state' && res.request().method() === 'PATCH');
  await scopeGroup(page).getByRole('button', { name: '全队', exact: true }).click();
  await savedScope;
  await expect(hubSelect(page)).toBeVisible();
  await expect(hubSelect(page).locator('option')).toHaveText(['team', 'out']);

  const savedHub = page.waitForResponse(res => new URL(res.url()).pathname === '/api/client-state' && res.request().method() === 'PATCH');
  await hubSelect(page).selectOption('out');
  await savedHub;
  await expect(hubSelect(page)).toHaveValue('out');

  await nav(page).getByRole('button', { name: /^总览/ }).click();
  await expect(scopeGroup(page)).toHaveCount(0);
  await nav(page).getByRole('button', { name: /^协作/ }).click();
  await expect(scopeGroup(page)).toBeVisible();
  await expect(scopeGroup(page).getByRole('button', { name: '全队', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(hubSelect(page)).toHaveValue('out');

  await page.reload();
  await rail(page).getByRole('button', { name: 'AIHub', exact: true }).click();
  await expect(nav(page).getByRole('button', { name: /^协作/ })).toHaveAttribute('aria-current', 'page');
  await expect(scopeGroup(page).getByRole('button', { name: '全队', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(hubSelect(page)).toHaveValue('out');
});

test('ticket drawer shows steps, switches between trail and duration, loads body on demand, and closes on Escape', async ({ page }) => {
  const { requests } = await openDashboard(page);
  await nav(page).getByRole('button', { name: /^工单/ }).click();
  await board(page).getByRole('button', { name: /结算页支持叠加优惠券/ }).click();

  const dialog = page.getByRole('dialog', { name: '结算页支持叠加优惠券', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.big-steps li')).toHaveCount(4);
  await expect(dialog.locator('.trail')).toContainText('边界条件缺测试');
  await expect.poll(() => requests.some(req => req.path === '/api/dashboard/ticket' && req.params.wi === 'wi_501')).toBe(true);

  await dialog.getByRole('group', { name: '怎么列', exact: true }).getByRole('button', { name: '看用时', exact: true }).click();
  await expect(dialog.locator('.story li')).toHaveCount(2);

  await dialog.getByRole('button', { name: '看票的内容', exact: true }).click();
  await expect(dialog.getByText('这是工单 #501 的正文内容。')).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});
