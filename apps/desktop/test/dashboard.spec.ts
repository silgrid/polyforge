// carries: packages/ui/src/workitem/dashboard/*, packages/ui/src/workitem/dashboard/pages/*, packages/ui/src/kit/client-state.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { buildDashboardFixture, routeDashboardFixture } from './dashboard-fixture.ts';
import { fakeAndroidApp, pressBack } from './fake-bridges.ts';
import { hide, outage } from './page-requests.ts';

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
  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();
  await expect(board(page)).toBeVisible();
  return { fixture, requests };
}

test.use({ viewport: { width: 1440, height: 900 } });

async function saved(page: Page, act: () => Promise<unknown>) {
  const stored = page.waitForResponse(res => new URL(res.url()).pathname === '/api/client-state' && res.request().method() === 'PATCH');
  await act();
  await stored;
}

test('opens on 总览 with the seven pages in order, switches pages and filters, and restores page and range after reload', async ({ page }) => {
  const { requests } = await openDashboard(page);
  await expect(nav(page).getByRole('button')).toHaveCount(7);
  await expect(nav(page).locator('button > span')).toHaveText(['总览', '工单', '任务', '智能体', '协作', '团队', '用量']);
  await expect(nav(page).getByRole('button', { name: /^总览/ })).toHaveAttribute('aria-current', 'page');
  await expect(rangeGroup(page).getByRole('button', { name: '7 天', exact: true })).toHaveAttribute('aria-pressed', 'true');

  await saved(page, () => rangeGroup(page).getByRole('button', { name: '30 天', exact: true }).click());
  await expect(rangeGroup(page).getByRole('button', { name: '30 天', exact: true })).toHaveAttribute('aria-pressed', 'true');

  await projectSelect(page).selectOption('hub:team');
  await expect(projectSelect(page)).toHaveValue('hub:team');
  await projectSelect(page).selectOption('team/商城前端');
  await expect(projectSelect(page)).toHaveValue('team/商城前端');

  await saved(page, () => nav(page).getByRole('button', { name: /^任务/ }).click());
  await expect(nav(page).getByRole('button', { name: /^任务/ })).toHaveAttribute('aria-current', 'page');
  await expect.poll(() => requests.some(req => req.path === '/api/dashboard/tasks')).toBe(true);

  await page.reload();
  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();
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

  await saved(page, () => scopeGroup(page).getByRole('button', { name: '全队', exact: true }).click());
  await expect(hubSelect(page)).toBeVisible();
  await expect(hubSelect(page).locator('option')).toHaveText(['team', 'out']);

  await saved(page, () => hubSelect(page).selectOption('out'));
  await expect(hubSelect(page)).toHaveValue('out');

  await saved(page, () => nav(page).getByRole('button', { name: /^总览/ }).click());
  await expect(scopeGroup(page)).toHaveCount(0);
  await saved(page, () => nav(page).getByRole('button', { name: /^协作/ }).click());
  await expect(scopeGroup(page)).toBeVisible();
  await expect(scopeGroup(page).getByRole('button', { name: '全队', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(hubSelect(page)).toHaveValue('out');

  await page.reload();
  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();
  await expect(nav(page).getByRole('button', { name: /^协作/ })).toHaveAttribute('aria-current', 'page');
  await expect(scopeGroup(page).getByRole('button', { name: '全队', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(hubSelect(page)).toHaveValue('out');
});

test('团队 picks an external AIHub and follows projects; 用量 marks 这台主机 and renders QuotaMeters', async ({ page }) => {
  const { requests } = await openDashboard(page);

  await projectSelect(page).selectOption('out/会员小程序');
  await saved(page, () => nav(page).getByRole('button', { name: /^团队/ }).click());
  await expect(scopeGroup(page)).toHaveCount(0);
  await expect(filters(page).getByRole('button', { name: /个智能体运行中/ })).toHaveCount(0);
  await expect(hubSelect(page)).toBeVisible();
  await expect(hubSelect(page).locator('option')).toHaveText(['team', 'out']);
  await expect(hubSelect(page)).toHaveValue('out');
  await expect(projectSelect(page)).toHaveValue('out/会员小程序');
  await expect(projectSelect(page).locator('option')).toHaveText(['全部项目', '会员小程序', '活动页']);
  await expect(board(page).getByRole('region', { name: '成员进行中的工单', exact: true }).getByRole('article')).toHaveCount(3);
  await expect.poll(() => requests.some(req => req.path === '/api/dashboard/team' && req.params.profile === 'out')).toBe(true);
  await expect.poll(() => requests.some(req => req.path === '/api/dashboard/tickets' && req.params.profile === 'out' && req.params.scope === 'team')).toBe(true);

  await saved(page, () => hubSelect(page).selectOption('team'));
  await expect(projectSelect(page)).toHaveValue('');
  await expect(board(page).getByRole('region', { name: '成员进行中的工单', exact: true }).getByRole('article')).toHaveCount(5);

  await nav(page).getByRole('button', { name: /^总览/ }).click();
  await projectSelect(page).selectOption('own/个人笔记');
  await nav(page).getByRole('button', { name: /^团队/ }).click();
  await expect(projectSelect(page)).toHaveValue('');

  await saved(page, () => nav(page).getByRole('button', { name: /^用量/ }).click());
  await expect(filters(page).getByRole('heading', { level: 2 })).toHaveText('用量此主机');
  await expect(scopeGroup(page)).toHaveCount(0);
  await expect(hubSelect(page)).toHaveCount(0);
  await expect(filters(page).getByRole('button', { name: /个智能体运行中/ })).toBeVisible();
  await expect.poll(() => requests.some(req => req.path === '/api/dashboard/usage')).toBe(true);
  await expect.poll(() => requests.some(req => req.path === '/api/dashboard/quota')).toBe(true);
  await expect(board(page).getByRole('region', { name: '每天用了多少', exact: true })).toContainText('Token');
  const quotaRegion = board(page).getByRole('region', { name: '账号额度', exact: true });
  await expect(quotaRegion).toContainText('Codex 工作号');
  await expect(quotaRegion.getByRole('meter', { name: '每周', exact: true }).nth(1)).toHaveAttribute('aria-valuetext', '已用 37%');
  await expect(quotaRegion).toContainText('110.00 CNY');

  await page.reload();
  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();
  await expect(nav(page).getByRole('button', { name: /^用量/ })).toHaveAttribute('aria-current', 'page');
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

  await dialog.getByRole('button', { name: '看工单内容', exact: true }).click();
  await expect(dialog.getByText('这是工单 #501 的正文内容。')).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('drawer scrim stays transparent while hovering inside and outside the drawer, and closes on scrim click or Escape', async ({ page }) => {
  await openDashboard(page);
  await nav(page).getByRole('button', { name: /^用量/ }).click();
  const bar = board(page).locator('section.tile[aria-label="每天用了多少"] g.zone [data-series="Claude Code"]').last();
  await bar.click();

  const dialog = page.getByRole('dialog');
  const scrim = page.getByRole('button', { name: '关闭小窗', exact: true });
  await expect(dialog).toBeVisible();
  await expect(scrim).toBeVisible();
  await expect(scrim).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');

  await scrim.hover({ position: { x: 200, y: 300 } });
  await expect(scrim).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');

  const dialogBox = (await dialog.boundingBox())!;
  await page.mouse.move(dialogBox.x + 40, dialogBox.y + 80);
  await scrim.hover({ position: { x: 200, y: 300 } });
  await expect(scrim).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');

  await scrim.click({ position: { x: 200, y: 300 } });
  await expect(dialog).toHaveCount(0);

  await bar.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('stops polling while hidden and reads immediately when visible again', async ({ page }) => {
  await page.clock.install();
  const { requests } = await openDashboard(page);
  await expect.poll(() => requests.some(req => req.path === '/api/dashboard/runs')).toBe(true);
  const countRuns = () => requests.filter(req => req.path === '/api/dashboard/runs').length;

  await hide(page, true);
  const whileHidden = countRuns();
  await page.clock.fastForward('02:00');
  await page.waitForTimeout(200);
  expect(countRuns()).toBe(whileHidden);

  await hide(page, false);
  await expect.poll(() => countRuns()).toBeGreaterThan(whileHidden);
});

test('an unavailable AIHub does not block the other hubs and shows its problem label', async ({ page }) => {
  const fixture = buildDashboardFixture();
  const badCells = [
    { profile: 'own', state: 'invalid', configHash: 'sha-0', builtin: 'unknown' },
    { profile: 'team', state: 'serving', configHash: 'sha-1' },
    { profile: 'out', state: 'serving', configHash: 'sha-2' },
  ];
  expect((await page.request.post('/__fixture/reset', {
    data: { workspaces: { cells: badCells, list: workspaces } },
  })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  const requests = await routeDashboardFixture(page, fixture);
  await page.route(/\/api\/dashboard\/tickets\?.*profile=out/, route => route.fulfill({ status: 503, json: { error: 'AIHub 不可用' } }));
  await page.goto('/');
  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();
  await nav(page).getByRole('button', { name: /^工单/ }).click();

  await expect(board(page).getByRole('button', { name: /结算页支持叠加优惠券/ })).toBeVisible();
  expect(requests.some(req => req.path === '/api/dashboard/tickets' && req.params.profile === 'own')).toBe(false);
  await expect(projectSelect(page).locator('optgroup[label*="配置无效"]')).toHaveCount(1);
});

test('ticket drawer keeps waiting through an outage and loads automatically once the connection recovers', async ({ page }) => {
  const fixture = buildDashboardFixture();
  expect((await page.request.post('/__fixture/reset', {
    data: { workspaces: { cells, list: workspaces } },
  })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await routeDashboardFixture(page, fixture);
  const link = await outage(page, url => url.pathname === '/api/dashboard/ticket');

  await page.goto('/');
  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();
  await nav(page).getByRole('button', { name: /^工单/ }).click();

  await link.during(async () => {
    await board(page).getByRole('button', { name: /结算页支持叠加优惠券/ }).click();
  });
  const dialog = page.getByRole('dialog', { name: '结算页支持叠加优惠券', exact: true });
  await expect(dialog.getByRole('status')).toContainText('正在读取执行先后');
  await expect(dialog.getByRole('alert')).toHaveCount(0);

  link.restore();
  await expect(dialog.locator('.trail')).toContainText('边界条件缺测试', { timeout: 20_000 });
});

test('entering from an agent popover opens 智能体 with that agent and still allows switching to other pages', async ({ page }) => {
  const fixture = buildDashboardFixture();
  const now = Date.now();
  const sessions = Array.from({ length: 10 }, (_, index) => ({
    id: `watch-${index}`,
    harness: 'pi',
    name: `巡检 ${index + 1}`,
    cwd: '/fixture/shop',
    agent: { id: 'watch', name: '巡检员' },
  }));
  const lastMessageAt = Object.fromEntries(sessions.map((row, index) => [row.id, now - (index + 1) * 60_000]));
  expect((await page.request.post('/__fixture/reset', {
    data: {
      empty: true,
      backgrounds: [],
      agents: [{ id: 'watch', name: '巡检员', builtin: true }],
      workspaces: { cells, list: workspaces },
      sessions,
      lastMessageAt,
    },
  })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await routeDashboardFixture(page, fixture);
  await page.goto('/');

  await rail(page).locator('[data-rail-agent="watch"]').click();
  await page.getByRole('dialog', { name: '巡检员的会话' }).getByRole('button', { name: /更多/ }).click();
  await expect(board(page)).toHaveAttribute('data-agent', 'watch');
  await expect(nav(page).getByRole('button', { name: /^智能体/ })).toHaveAttribute('aria-current', 'page');

  await nav(page).getByRole('button', { name: /^总览/ }).click();
  await expect(nav(page).getByRole('button', { name: /^总览/ })).toHaveAttribute('aria-current', 'page');
  await page.waitForTimeout(200);
  await expect(nav(page).getByRole('button', { name: /^总览/ })).toHaveAttribute('aria-current', 'page');
});

test('phone back button steps back one layer in the drawer and closes it on the next press', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fakeAndroidApp(page);
  const fixture = buildDashboardFixture();
  expect((await page.request.post('/__fixture/reset', {
    data: { workspaces: { cells, list: workspaces } },
  })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await routeDashboardFixture(page, fixture);
  await page.goto('/');
  await page.getByRole('button', { name: /^会话导航/ }).click();
  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();
  await expect(board(page)).toBeVisible();

  const trigger = board(page).getByRole('button', { name: /手上的工单/ });
  await trigger.click();
  const listDialog = page.getByRole('dialog', { name: '手上的工单', exact: true });
  await expect(listDialog).toBeVisible();
  await expect(listDialog).toHaveAttribute('popover', 'manual');

  await listDialog.getByRole('button', { name: /结算页支持叠加优惠券/ }).click();
  const ticketDialog = page.getByRole('dialog', { name: '结算页支持叠加优惠券', exact: true });
  await expect(ticketDialog).toBeVisible();

  expect(await pressBack(page)).toBe(true);
  await expect(listDialog).toBeVisible();
  expect(await pressBack(page)).toBe(true);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(trigger).toBeFocused();
});
