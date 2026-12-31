// carries: packages/ui/src/workitem/dashboard/pages/Overview.tsx, packages/ui/src/workitem/dashboard/pages/overview-data.ts, packages/ui/src/workitem/dashboard/pages/overview.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { buildDashboardFixture, routeDashboardFixture } from './dashboard-fixture.ts';
import type { DashboardFixture, DashboardFixtureOptions } from './dashboard-fixture.ts';

const FIXED_NOW = Date.UTC(2026, 11, 31, 6, 6, 0);
const MIN = 60_000;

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
const filters = (page: Page) => board(page).getByRole('group', { name: '筛选', exact: true });
const rangeGroup = (page: Page) => filters(page).getByRole('group', { name: '看多久', exact: true });
const projectSelect = (page: Page) => filters(page).getByRole('combobox', { name: '项目', exact: true });
const figures = (page: Page) => board(page).getByRole('region', { name: '关键数字', exact: true });

function expectedCounts(
  fixture: DashboardFixture,
  range: 'today' | '7d' | '30d',
  projectFilter: string,
) {
  const days = range === 'today' ? 1 : range === '30d' ? 30 : 7;
  const d = new Date(fixture.now);
  const from = new Date(d.getFullYear(), d.getMonth(), d.getDate() - (days - 1), 0, 0, 0, 0).getTime();
  const to = fixture.now;
  const matchProject = (key: string | undefined) => {
    if (!projectFilter) return true;
    if (!key) return false;
    if (projectFilter.startsWith('hub:')) return key.startsWith(`${projectFilter.slice(4)}/`);
    return key === projectFilter;
  };
  let done = 0;
  let active = 0;
  for (const hub of fixture.hubs) {
    if (hub.issue) continue;
    for (const ticket of hub.tickets) {
      if (ticket.reporter !== 'me' && ticket.owner !== 'me') continue;
      if (!matchProject(`${hub.id}/${ticket.project}`)) continue;
      if (ticket.at === 'done' && ticket.closed !== undefined && ticket.closed >= from && ticket.closed <= to) done++;
      if (ticket.at === 'doing' || ticket.at === 'waiting') active++;
    }
  }
  const runs = fixture.runs.filter(run => run.at >= from && run.at <= to && matchProject(run.project)).length;
  return { done, active, runs };
}

async function openOverview(
  page: Page,
  options: {
    fixture?: DashboardFixtureOptions;
    quotaUsedPercent?: number;
    failingTimerCount?: number;
    butlerPending?: { id: string; cell: string; project: string; slug: string; title: string; body: string; options: { id: string; label: string; recommended?: boolean }[] }[];
  } = {},
) {
  const fixture = buildDashboardFixture({ now: FIXED_NOW, ...options.fixture });
  if (options.quotaUsedPercent !== undefined) {
    const meter = fixture.accounts[0]!.quota!.meters[0]!;
    if (meter.type === 'limit') meter.usedPercent = options.quotaUsedPercent;
  }
  if (options.failingTimerCount !== undefined) {
    const duty = fixture.tasks.filter(task => task.def === 'duty');
    duty.forEach((task, index) => {
      const failed = index < options.failingTimerCount!;
      task.state = failed ? 'failed' : 'done';
      if (failed) task.why = 'signin';
      else delete task.why;
    });
  }
  const butlerRows = options.butlerPending
    ? [{
      cell: options.butlerPending[0]!.cell,
      project: options.butlerPending[0]!.project,
      pending: options.butlerPending.map(item => ({
        id: item.id,
        at: new Date(FIXED_NOW - 12 * MIN).toISOString(),
        slug: item.slug,
        step: 'build',
        title: item.title,
        body: item.body,
        options: item.options,
      })),
    }]
    : [];

  await page.clock.setFixedTime(FIXED_NOW);
  expect((await page.request.post('/__fixture/reset', {
    data: {
      workspaces: { cells, list: workspaces },
      butler: { rows: butlerRows, cards: [], analyses: [] },
    },
  })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await routeDashboardFixture(page, fixture);
  await page.goto('/');
  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();
  await expect(board(page)).toBeVisible();
  await expect(figures(page)).toBeVisible();
  return fixture;
}

test.use({ viewport: { width: 1440, height: 900 } });

test('shows headline counts matching independent fixture math, counts 2 doing + 1 waiting as 3 手上的票, and answers waiting asks', async ({ page }) => {
  const ackBodies: unknown[] = [];
  await page.route('/api/inbox/ack', async route => {
    ackBodies.push(route.request().postDataJSON());
    await route.continue();
  });

  const fixture = await openOverview(page, {
    butlerPending: [{
      id: 'q-coupon',
      cell: 'team',
      project: '商城前端',
      slug: '商城前端#501',
      title: '优惠券和满减同时命中时，先算哪个？',
      body: '结算页需要确定叠加顺序。',
      options: [
        { id: 'discount-first', label: '先算满减，再用券', recommended: true },
        { id: 'one-only', label: '两个只能选一个' },
      ],
    }],
  });

  const all7d = expectedCounts(fixture, '7d', '');
  await expect(figures(page).locator('.ov-figure').nth(0)).toContainText(`${all7d.done}张票`);
  await expect(figures(page).locator('.ov-figure').nth(1)).toContainText(`${all7d.active}张`);
  await expect(figures(page).locator('.ov-figure').nth(2)).toContainText(`${all7d.runs}次`);
  await expect(figures(page).locator('.ov-figure').nth(3)).toContainText('1件');

  await projectSelect(page).selectOption('hub:team');
  const team7d = expectedCounts(fixture, '7d', 'hub:team');
  expect(team7d.active).toBe(3);
  await expect(figures(page).locator('.ov-figure').nth(0)).toContainText(`${team7d.done}张票`);
  await expect(figures(page).locator('.ov-figure').nth(1)).toContainText('3张');
  await expect(figures(page).locator('.ov-figure').nth(2)).toContainText(`${team7d.runs}次`);
  await expect(figures(page).locator('.ov-figure').nth(3)).toContainText('1件');

  const asksTile = board(page).locator('section[aria-label="等你的"]');
  await expect(asksTile).toContainText('优惠券和满减同时命中时，先算哪个？');
  const acked = page.waitForResponse(res => new URL(res.url()).pathname === '/api/inbox/ack');
  await asksTile.getByRole('button', { name: '两个只能选一个' }).click();
  await acked;
  expect(ackBodies).toEqual([{ id: 'q-coupon', reply: '两个只能选一个' }]);
  await expect(asksTile).not.toContainText('优惠券和满减同时命中时，先算哪个？');
  await expect(figures(page).locator('.ov-figure').nth(3)).toContainText('0件');
});

test('no quota alert at 11% left; at 9% left it shows and opens 用量', async ({ page }) => {
  await openOverview(page, { quotaUsedPercent: 89 });
  await expect(board(page).getByRole('list', { name: '要留意的' })).toHaveCount(0);

  await openOverview(page, { quotaUsedPercent: 91 });
  const alerts = board(page).getByRole('list', { name: '要留意的' });
  await expect(alerts).toBeVisible();
  await expect(alerts).toContainText('Claude 工作号快用完了');
  await expect(alerts).toContainText('还剩 9%');
  await alerts.getByRole('button', { name: /Claude 工作号快用完了/ }).click();
  await expect(page.getByRole('navigation', { name: '大盘' }).getByRole('button', { name: /^用量/ })).toHaveAttribute('aria-current', 'page');
});

test('shows timer alert after 3 consecutive failures and hides it after 2', async ({ page }) => {
  await openOverview(page, { failingTimerCount: 3 });
  const alerts = board(page).getByRole('list', { name: '要留意的' });
  await expect(alerts).toBeVisible();
  await expect(alerts).toContainText('值班汇总连着 3 次没做成');

  await openOverview(page, { failingTimerCount: 2 });
  await expect(board(page).getByRole('list', { name: '要留意的' })).toHaveCount(0);
});

test('updates all overview counts when switching range, AIHub, and single project, and toggles done chart table with 没记', async ({ page }) => {
  const fixture = await openOverview(page);

  for (const [label, range] of [['今天', 'today'], ['30 天', '30d'], ['7 天', '7d']] as const) {
    await rangeGroup(page).getByRole('button', { name: label, exact: true }).click();
    const expected = expectedCounts(fixture, range, '');
    await expect(figures(page).locator('.ov-figure').nth(0)).toContainText(`${expected.done}张票`);
    await expect(figures(page).locator('.ov-figure').nth(1)).toContainText(`${expected.active}张`);
    await expect(figures(page).locator('.ov-figure').nth(2)).toContainText(`${expected.runs}次`);
  }

  await rangeGroup(page).getByRole('button', { name: '30 天', exact: true }).click();
  const doneTile = board(page).locator('section[aria-label="每天完成"]');
  await doneTile.getByRole('button', { name: '看表格' }).click();
  await expect(doneTile.locator('table')).toContainText('没记');
  await doneTile.getByRole('button', { name: '看图' }).click();

  for (const filterValue of ['hub:team', 'team/商城前端', 'out/会员小程序', '']) {
    await projectSelect(page).selectOption(filterValue);
    const expected = expectedCounts(fixture, '30d', filterValue);
    await expect(figures(page).locator('.ov-figure').nth(0)).toContainText(`${expected.done}张票`);
    await expect(figures(page).locator('.ov-figure').nth(1)).toContainText(`${expected.active}张`);
    await expect(figures(page).locator('.ov-figure').nth(2)).toContainText(`${expected.runs}次`);
  }
});

test('outgoing links follow navigation conventions: timer alert clears project to tasks, done and active go to mine tickets, graph node goes to mine links', async ({ page }) => {
  await openOverview(page, { failingTimerCount: 3 });
  const nav = board(page).getByRole('navigation', { name: '大盘', exact: true });
  const scopeGroup = filters(page).getByRole('group', { name: '看谁的', exact: true });

  await projectSelect(page).selectOption('team/商城前端');
  await expect(projectSelect(page)).toHaveValue('team/商城前端');
  await board(page).getByRole('list', { name: '要留意的' }).getByRole('button', { name: /值班汇总连着 3 次没做成/ }).click();
  await expect(nav.getByRole('button', { name: /^任务/ })).toHaveAttribute('aria-current', 'page');
  await expect(projectSelect(page)).toHaveValue('');

  await nav.getByRole('button', { name: /^总览/ }).click();
  await figures(page).locator('.ov-figure').nth(0).click();
  await expect(nav.getByRole('button', { name: /^工单/ })).toHaveAttribute('aria-current', 'page');
  await expect(scopeGroup.getByRole('button', { name: '我的', exact: true })).toHaveAttribute('aria-pressed', 'true');

  await nav.getByRole('button', { name: /^总览/ }).click();
  await board(page).locator('section[aria-label="手上的票"]').getByRole('button', { name: '全部' }).click();
  await expect(nav.getByRole('button', { name: /^工单/ })).toHaveAttribute('aria-current', 'page');
  await expect(scopeGroup.getByRole('button', { name: '我的', exact: true })).toHaveAttribute('aria-pressed', 'true');

  await nav.getByRole('button', { name: /^总览/ }).click();
  await board(page).locator('section[aria-label="谁在和谁配合"] .graph-node').first().click();
  await expect(nav.getByRole('button', { name: /^协作/ })).toHaveAttribute('aria-current', 'page');
  await expect(scopeGroup.getByRole('button', { name: '我的', exact: true })).toHaveAttribute('aria-pressed', 'true');
});
