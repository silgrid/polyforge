// carries: packages/ui/src/workitem/dashboard/pages/Links.tsx, packages/ui/src/workitem/dashboard/pages/links-data.ts, packages/ui/src/workitem/dashboard/pages/links.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { TeamReply, WorkReply } from '@polyforge/contract';
import { buildDashboardFixture, routeDashboardFixture } from './dashboard-fixture.ts';
import { fakeAndroidApp } from './fake-bridges.ts';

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
const card = (page: Page, name: string) => board(page).getByRole('region', { name, exact: true });

function windowBounds(range: 'today' | '7d' | '30d', now: number) {
  const days = range === 'today' ? 1 : range === '30d' ? 30 : 7;
  const d = new Date(now);
  const from = new Date(d.getFullYear(), d.getMonth(), d.getDate() - (days - 1), 0, 0, 0, 0).getTime();
  return { from, to: now };
}

function projectMatches(key: string | undefined, filter: string): boolean {
  if (!filter) return true;
  if (!key) return false;
  if (filter.startsWith('hub:')) return key.startsWith(`${filter.slice(4)}/`);
  return key === filter;
}

async function openLinks(
  page: Page,
  options: {
    now?: number;
    scope?: 'mine' | 'team';
    range?: 'today' | '7d' | '30d';
    teamOverride?: (profile: string, from: number, to: number) => TeamReply;
    workOverride?: (fixture: ReturnType<typeof buildDashboardFixture>) => WorkReply;
  } = {},
) {
  const now = options.now ?? Date.now();
  const fixture = buildDashboardFixture({ now });
  expect((await page.request.post('/__fixture/reset', {
    data: {
      workspaces: { cells, list: workspaces },
      clientState: {
        dashboardTab: 'links',
        dashboardScope: options.scope ?? 'mine',
        dashboardRange: options.range ?? '7d',
        dashboardAihub: 'team',
      },
    },
  })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await routeDashboardFixture(page, fixture);
  if (options.teamOverride) {
    await page.route(/\/api\/dashboard\/team(\?.*)?$/, route => {
      const url = new URL(route.request().url());
      const profile = url.searchParams.get('profile') ?? 'team';
      const from = Number(url.searchParams.get('from') ?? now - 7 * 86_400_000);
      const to = Number(url.searchParams.get('to') ?? now);
      return route.fulfill({ json: options.teamOverride!(profile, from, to) });
    });
  }
  if (options.workOverride) {
    await page.route(/\/api\/dashboard\/work(\?.*)?$/, route => route.fulfill({
      json: options.workOverride!(fixture),
    }));
  }
  await page.route(/\/api\/dashboard\/agents(\?.*)?$/, route => route.fulfill({
    json: { profile: 'team', readAt: new Date(now).toISOString(), me: 'me', agents: [] },
  }));
  await page.goto('/');
  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();
  await expect(board(page)).toBeVisible();
  return fixture;
}

test.use({ viewport: { width: 1440, height: 900 } });

test('mine view counts match independently calculated fixture totals across time ranges, project filters, and reload', async ({ page }) => {
  const fixture = await openLinks(page);
  const graphCard = card(page, '谁和谁配合');

  for (const [range, label] of [['7d', '7 天'], ['30d', '30 天'], ['today', '今天']] as const) {
    await rangeGroup(page).getByRole('button', { name: label, exact: true }).click();
    const { from, to } = windowBounds(range, fixture.now);
    const expectedStarts = fixture.starts.filter(item => item.at >= from && item.at <= to).length;
    const expectedLetters = fixture.letters.filter(item => item.at >= from && item.at <= to).length;
    await expect(graphCard.locator('header small')).toContainText(`派活 ${expectedStarts} 次，写信 ${expectedLetters} 封`);
  }

  const savedRange = page.waitForResponse(res => new URL(res.url()).pathname === '/api/client-state' && res.request().method() === 'PATCH');
  await rangeGroup(page).getByRole('button', { name: '30 天', exact: true }).click();
  await savedRange;
  await page.reload();
  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();
  await expect(nav(page).getByRole('button', { name: /^协作/ })).toHaveAttribute('aria-current', 'page');
  await expect(rangeGroup(page).getByRole('button', { name: '30 天', exact: true })).toHaveAttribute('aria-pressed', 'true');

  await rangeGroup(page).getByRole('button', { name: '7 天', exact: true }).click();
  const week = windowBounds('7d', fixture.now);
  const weekStarts = fixture.starts.filter(item => item.at >= week.from && item.at <= week.to);
  const weekLetters = fixture.letters.filter(item => item.at >= week.from && item.at <= week.to);

  for (const filterValue of ['hub:team', 'team/商城前端', 'team/订单服务']) {
    await projectSelect(page).selectOption(filterValue);
    const expectedStarts = weekStarts.filter(item => projectMatches(item.project, filterValue)).length;
    const expectedLetters = weekLetters.filter(item => projectMatches(item.project, filterValue)).length;
    const expectedUnscoped = weekStarts.filter(item => !item.project).length;
    await expect(graphCard.locator('header small')).toContainText(`派活 ${expectedStarts} 次，写信 ${expectedLetters} 封`);
    if (expectedUnscoped > 0) {
      await expect(graphCard.locator('header small')).toContainText(`另有 ${expectedUnscoped} 次没有项目`);
    }
  }

  await projectSelect(page).selectOption('');
  await expect(card(page, '写代码和审查来回几轮').locator('header small')).toHaveText('没记');

  const backCard = card(page, '来回最多的票');
  const expectedBackIds = fixture.work
    .filter(item => item.rounds > 1)
    .sort((a, b) => b.rounds - a.rounds)
    .map(item => item.wi);
  await expect(backCard.locator('.links-doing li')).toHaveCount(expectedBackIds.length);
  await expect(backCard.locator('.links-doing li').first()).toContainText('订单导出改成后台生成');
  await expect(backCard.locator('.links-doing li').first()).toContainText('来回 3 轮');

  await backCard.getByRole('button', { name: /结算页支持叠加优惠券/ }).click();
  const dialog = page.getByRole('dialog', { name: '结算页支持叠加优惠券', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.trail')).toContainText('边界条件缺测试');
  await page.keyboard.press('Escape');
});

test('recorded done-ticket rounds render distribution, average, and open matching tickets in drawer', async ({ page }) => {
  await openLinks(page, {
    workOverride: fixture => ({
      since: fixture.since,
      work: [
        ...fixture.work,
        { hub: 'team', wi: 'wi_506', rounds: 2, returned: 1, moved: fixture.now - 2 * 86_400_000, sessions: [] },
      ],
    }),
  });
  const roundsCard = card(page, '写代码和审查来回几轮');
  await expect(roundsCard.locator('header small')).toContainText('平均 2 轮');
  await roundsCard.locator('.zone[data-clickable="true"]').first().click();
  const dialog = page.getByRole('dialog', { name: '来回 2 轮的票', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('收货地址改成分批加载');
  await page.keyboard.press('Escape');
});

test('picking a node highlights only its connected lines and lists neighbors; picking an edge lists dispatches and letters', async ({ page }) => {
  await openLinks(page);
  const graphCard = card(page, '谁和谁配合');
  const side = graphCard.locator('.graph-side');

  await expect(side).toContainText('正在配合');

  await graphCard.locator('svg[data-graph] .graph-node').filter({ hasText: '商城改版' }).click();
  await expect(side).toContainText('商城改版');
  await expect(side).toContainText('派给了');
  await expect(side).toContainText('和谁写信');
  await expect(side).toContainText('订单提速');

  const litEdges = graphCard.locator('svg[data-graph] .graph-edge[data-lit="true"]');
  const dimEdges = graphCard.locator('svg[data-graph] .graph-edge[data-lit="false"]');
  expect(await litEdges.count()).toBeGreaterThan(0);
  expect(await dimEdges.count()).toBeGreaterThan(0);

  await side.getByRole('button', { name: /订单提速/ }).click();
  await expect(side).toContainText('写信');
  await expect(side).toContainText('商城改版 → 订单提速');
  await expect(side).toContainText('wi_501');

  await card(page, '配合最多的').locator('.dash-rank-row').first().click();
  await expect(side).toContainText('派活');
  await expect(side.locator('.lines button.line').first()).toBeVisible();

  await card(page, '每天派活和写信').getByRole('button', { name: '看表格', exact: true }).click();
  await expect(card(page, '每天派活和写信').getByRole('table')).toBeVisible();
});

test('team view prefixes counts with 从 12 月 31 日起, hides private names and letter bodies, and handles old or down hubs', async ({ page }) => {
  const dec31 = new Date(2026, 11, 31, 12, 0, 0, 0).getTime();
  const teamData: TeamReply = {
    people: [
      { id: 'me', name: '你', since: dec31, busy: 2 },
      { id: 'lin', name: '林川', since: dec31, busy: 1 },
      { id: 'qiao', name: '南乔', since: dec31, busy: 0 },
      { id: 'yuan', name: '阿远' },
    ],
    nodes: [
      { id: 'p:me', kind: 'person', name: '你' },
      { id: 'p:lin', kind: 'person', name: '林川' },
      { id: 'p:qiao', kind: 'person', name: '南乔' },
      { id: 's:pub-shop', kind: 'session', name: '商城改版', harness: 'claude' },
      { id: 's:priv-lin', kind: 'session', name: '没公开的会话' },
      { id: 'a:code', kind: 'agent', name: '写代码', harness: 'claude' },
    ],
    starts: [
      { at: dec31 + 30 * 60_000, person: 'me', from: 's:pub-shop', to: 'a:code', project: '商城前端', count: 4 },
      { at: dec31 + 45 * 60_000, person: 'lin', from: 's:priv-lin', to: 'a:code', project: '移动端', count: 2 },
    ],
    letters: [
      { at: dec31 + 60 * 60_000, a: 'me', b: 'qiao', count: 3 },
      { at: dec31 + 75 * 60_000, a: 'lin', b: 'qiao', count: 2 },
    ],
  };

  await openLinks(page, {
    scope: 'team',
    teamOverride: profile => profile === 'out'
      ? { people: [], nodes: [], starts: [], letters: [], issue: { reason: 'old' } }
      : teamData,
  });

  const graphCard = card(page, '谁和谁配合');
  await expect(scopeGroup(page).getByRole('button', { name: '全队', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(graphCard.locator('header small')).toContainText('从 12 月 31 日起');
  await expect(graphCard.locator('header small')).toContainText('派活 6 次，写信 5 封');
  await expect(graphCard).toContainText('没公开的会话');

  const side = graphCard.locator('.graph-side');
  await graphCard.locator('svg[data-graph] .graph-node').filter({ hasText: '林川' }).click();
  await expect(side).toContainText('林川');
  await expect(side).toContainText('从 12 月 31 日起');
  await expect(side).toContainText('没公开的会话');
  await expect(side).toContainText('南乔');

  await side.getByRole('button', { name: /南乔/ }).click();
  await expect(side).toContainText('写信');
  await expect(side).toContainText('2 封');
  await expect(side).toContainText('只记次数，看不到内容');
  await expect(side.locator('button.line')).toHaveCount(0);

  await card(page, '每天派活和写信').getByRole('button', { name: '看表格', exact: true }).click();
  await expect(card(page, '每天派活和写信').getByRole('table')).toContainText('没记');

  await projectSelect(page).selectOption('team/商城前端');
  await expect(graphCard.locator('header small')).toContainText('派活 4 次，写信 5 封');
  await expect(graphCard.locator('header small')).toContainText('写信不分项目');

  await filters(page).getByRole('combobox', { name: 'AIHub', exact: true }).selectOption('out');
  await expect(graphCard).toContainText('还没升级');
});

test('phone layout shows sticky pick bar with no horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fakeAndroidApp(page);
  const now = Date.now();
  const fixture = buildDashboardFixture({ now });
  expect((await page.request.post('/__fixture/reset', {
    data: {
      workspaces: { cells, list: workspaces },
      clientState: { dashboardTab: 'links', dashboardScope: 'mine', dashboardRange: '7d' },
    },
  })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await routeDashboardFixture(page, fixture);
  await page.goto('/');
  await page.getByRole('button', { name: /^会话导航/ }).click();
  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();

  const graphCard = card(page, '谁和谁配合');
  await expect(graphCard.locator('.pick-bar')).toContainText('点一个点或一条线，看它的明细');
  await graphCard.locator('svg[data-graph] .graph-node').filter({ hasText: '商城改版' }).click();
  await expect(graphCard.locator('.pick-bar')).toContainText('商城改版');
  await expect(graphCard.locator('.pick-bar').getByRole('button', { name: '明细', exact: true })).toBeVisible();

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBe(0);
});
