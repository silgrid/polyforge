// carries: packages/ui/src/workitem/dashboard/pages/Links.tsx, packages/ui/src/workitem/dashboard/pages/links-data.ts, packages/ui/src/workitem/dashboard/pages/links.css, packages/ui/src/workitem/dashboard/graph/Graph.tsx, packages/ui/src/workitem/dashboard/graph/layout.ts, packages/ui/src/workitem/dashboard/graph/graph.css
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
    tab?: 'overview' | 'links';
    scope?: 'mine' | 'team';
    range?: 'today' | '7d' | '30d';
    mutate?: (fixture: ReturnType<typeof buildDashboardFixture>) => void;
    teamOverride?: (profile: string, from: number, to: number) => TeamReply;
    workOverride?: (fixture: ReturnType<typeof buildDashboardFixture>) => WorkReply;
  } = {},
) {
  const now = options.now ?? Date.now();
  if (options.now !== undefined) await page.clock.setFixedTime(options.now);
  const fixture = buildDashboardFixture({ now });
  options.mutate?.(fixture);
  expect((await page.request.post('/__fixture/reset', {
    data: {
      workspaces: { cells, list: workspaces },
      clientState: {
        dashboardTab: options.tab ?? 'links',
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
  const graphCard = card(page, '协作关系');

  for (const [range, label] of [['7d', '7 天'], ['30d', '30 天'], ['today', '今天']] as const) {
    await rangeGroup(page).getByRole('button', { name: label, exact: true }).click();
    const { from, to } = windowBounds(range, fixture.now);
    const expectedStarts = fixture.starts.filter(item => item.at >= from && item.at <= to).length;
    const expectedLetters = fixture.letters.filter(item => item.at >= from && item.at <= to).length;
    await expect(graphCard.locator('header small')).toContainText(`派发 ${expectedStarts} 次，写信 ${expectedLetters} 封`);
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
    await expect(graphCard.locator('header small')).toContainText(`派发 ${expectedStarts} 次，写信 ${expectedLetters} 封`);
    if (expectedUnscoped > 0) {
      await expect(graphCard.locator('header small')).toContainText(`另有 ${expectedUnscoped} 次没有项目`);
    }
  }

  await projectSelect(page).selectOption('');
  await expect(card(page, '写代码和审查来回几轮').locator('header small')).toHaveText('无记录');

  const workByKey = new Map(fixture.work.map(item => [`${item.hub}/${item.wi}`, item]));
  const expectedBack = fixture.hubs
    .flatMap(hub => hub.tickets.map(ticket => ({ hub: hub.id, ticket, work: workByKey.get(`${hub.id}/${ticket.id}`) })))
    .filter(({ ticket, work }) => {
      const inSet = ticket.at === 'doing' || ticket.at === 'waiting'
        || (ticket.at === 'done' && ticket.closed !== undefined && ticket.closed >= week.from && ticket.closed <= week.to);
      return inSet && (work?.rounds ?? 0) > 1;
    })
    .sort((a, b) => (b.work!.rounds - a.work!.rounds)
      || ((b.ticket.closed ?? Math.max(b.ticket.moved, b.work?.moved ?? 0)) - (a.ticket.closed ?? Math.max(a.ticket.moved, a.work?.moved ?? 0))))
    .slice(0, 5);
  const backCard = card(page, '来回最多的工单');
  await expect(backCard.locator('.links-doing li')).toHaveCount(expectedBack.length);
  for (let i = 0; i < expectedBack.length; i++) {
    await expect(backCard.locator('.links-doing li').nth(i)).toContainText(expectedBack[i]!.ticket.title);
    await expect(backCard.locator('.links-doing li').nth(i)).toContainText(`来回 ${expectedBack[i]!.work!.rounds} 轮`);
  }

  const nodeNames = new Map(fixture.nodes.map(node => [node.id, node.name]));
  const pairCounts = new Map<string, { label: string; count: number; id: string }>();
  for (const start of weekStarts) {
    const id = `start|${start.from}|${start.to}`;
    const entry = pairCounts.get(id) ?? {
      id,
      label: `${nodeNames.get(start.from) ?? start.from} → ${nodeNames.get(start.to) ?? start.to}`,
      count: 0,
    };
    entry.count++;
    pairCounts.set(id, entry);
  }
  const expectedPairs = [...pairCounts.values()].sort((a, b) => b.count - a.count || a.id.localeCompare(b.id)).slice(0, 6);
  const pairsCard = card(page, '配合最多的');
  await expect(pairsCard.locator('.dash-rank-row')).toHaveCount(expectedPairs.length);
  for (let i = 0; i < expectedPairs.length; i++) {
    await expect(pairsCard.locator('.dash-rank-row').nth(i)).toContainText(expectedPairs[i]!.label);
    await expect(pairsCard.locator('.dash-rank-row').nth(i).locator('b')).toHaveText(String(expectedPairs[i]!.count));
  }

  const trafficCard = card(page, '每天派发和写信');
  await trafficCard.getByRole('button', { name: '看表格', exact: true }).click();
  const trafficRows = trafficCard.locator('tbody tr');
  await expect(trafficRows).toHaveCount(7);
  for (let d = 0; d < 7; d++) {
    const dayStart = week.from + d * 86_400_000;
    const dayEnd = dayStart + 86_400_000;
    const dayStarts = weekStarts.filter(item => item.at >= dayStart && item.at < dayEnd).length;
    const dayLetters = weekLetters.filter(item => item.at >= dayStart && item.at < dayEnd).length;
    await expect(trafficRows.nth(d).locator('td').nth(0)).toHaveText(String(dayStarts));
    await expect(trafficRows.nth(d).locator('td').nth(1)).toHaveText(String(dayLetters));
  }
  await trafficCard.getByRole('button', { name: '看图', exact: true }).click();

  await backCard.getByRole('button', { name: /结算页支持叠加优惠券/ }).click();
  const dialog = page.getByRole('dialog', { name: '结算页支持叠加优惠券', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.trail')).toContainText('边界条件缺测试');
  await page.keyboard.press('Escape');
});

test('recorded done-ticket rounds render distribution, average, and open matching tickets in drawer', async ({ page }) => {
  await openLinks(page, {
    mutate: fixture => {
      fixture.hubs.find(hub => hub.id === 'team')!.tickets.push({
        id: 'wi_511',
        slug: '商城前端#511',
        title: '商品列表按销量排序',
        project: '商城前端',
        status: 'done',
        at: 'done',
        created: fixture.now - 2 * 86_400_000,
        started: fixture.now - 2 * 86_400_000,
        closed: fixture.now - 86_400_000,
        moved: fixture.now - 86_400_000,
        reporter: 'me',
        owner: 'me',
        lane: 'develop',
      });
    },
    workOverride: item => ({
      since: item.since,
      work: [
        ...item.work,
        { hub: 'team', wi: 'wi_506', rounds: 2, returned: 1, moved: item.now - 2 * 86_400_000, sessions: [] },
        { hub: 'team', wi: 'wi_511', rounds: 3, returned: 1, moved: item.now - 86_400_000, sessions: [] },
      ],
    }),
  });
  const roundsCard = card(page, '写代码和审查来回几轮');
  await expect(roundsCard.locator('header small')).toContainText('平均 2.5 轮');
  await roundsCard.locator('.zone[data-clickable="true"]').first().click();
  const dialog = page.getByRole('dialog', { name: '来回 2 轮的工单', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('收货地址改成分批加载');
  await page.keyboard.press('Escape');
});

test('picking nodes and edges verifies exact lit counts, own-session dispatches, graph table totals, styles, and traffic drawer', async ({ page }) => {
  const fixture = await openLinks(page, { now: new Date().setHours(15, 0, 0, 0) });
  const week = windowBounds('7d', fixture.now);
  const weekStarts = fixture.starts.filter(item => item.at >= week.from && item.at <= week.to);
  const weekLetters = fixture.letters.filter(item => item.at >= week.from && item.at <= week.to);
  const graphCard = card(page, '协作关系');
  const side = graphCard.locator('.graph-side');

  await expect(side).toContainText('正在配合');
  const sideMetrics = await side.evaluate(el => ({
    h3Weight: getComputedStyle(el.querySelector('h3')!).fontWeight,
    pairsMargin: getComputedStyle(el.querySelector('.pairs')!).marginTop,
  }));
  expect(Number(sideMetrics.h3Weight)).toBeGreaterThanOrEqual(500);
  expect(sideMetrics.pairsMargin).toBe('6px');

  await graphCard.locator('svg[data-graph] .graph-node').filter({ hasText: '你' }).first().click();
  await expect(side.locator('.side-sum')).toHaveText('此主机');
  await expect(side).toContainText('交给了');
  const myOwnStarts = weekStarts.filter(item => !item.from.startsWith('t:'));
  const myLiveStarts = myOwnStarts.filter(item => item.live);
  await expect(side.locator('.side-facts span').nth(0).locator('b')).toHaveText(String(myOwnStarts.length));
  await expect(side.locator('.side-facts span').nth(1).locator('b')).toHaveText(String(myLiveStarts.length));
  const factMargins = await side.evaluate(el => ({
    factsMargin: getComputedStyle(el.querySelector('.side-facts')!).marginTop,
    h4Margin: getComputedStyle(el.querySelector('h4')!).marginTop,
  }));
  expect(factMargins.factsMargin).toBe('12px');
  expect(factMargins.h4Margin).toBe('16px');

  await side.getByRole('button', { name: /商城改版/ }).click();
  const shopStarts = weekStarts.filter(item => item.from === 's:m-shop');
  await expect(side.locator('.lines li')).toHaveCount(shopStarts.length);
  const shopRowTitles = await side.locator('.lines strong').allTextContents();
  expect(shopRowTitles).not.toContain('商城改版');
  expect(shopRowTitles).toContain('写代码');
  expect(shopRowTitles).toContain('代码审查');

  await graphCard.locator('svg[data-graph] .graph-node').filter({ hasText: '商城改版' }).click();
  await expect(side).toContainText('商城改版');
  await expect(side).toContainText('派给了');
  await expect(side).toContainText('和谁写信');
  await expect(side).toContainText('订单提速');

  const allEdgeIds = new Set<string>();
  const litEdgeIds = new Set<string>();
  const recordEdge = (id: string, touches: boolean) => {
    allEdgeIds.add(id);
    if (touches) litEdgeIds.add(id);
  };
  for (const start of weekStarts) {
    recordEdge(`start|${start.from}|${start.to}`, start.from === 's:m-shop' || start.to === 's:m-shop');
    if (start.from.startsWith('s:')) {
      recordEdge(`start|p:me|${start.from}`, start.from === 's:m-shop');
    }
  }
  for (const letter of weekLetters) {
    const pair = letter.from <= letter.to ? [letter.from, letter.to] : [letter.to, letter.from];
    recordEdge(`letter|${pair[0]}|${pair[1]}`, pair[0] === 's:m-shop' || pair[1] === 's:m-shop');
  }
  await expect(graphCard.locator('svg[data-graph] .graph-edge[data-lit="true"]')).toHaveCount(litEdgeIds.size);
  await expect(graphCard.locator('svg[data-graph] .graph-edge[data-lit="false"]')).toHaveCount(allEdgeIds.size - litEdgeIds.size);

  const shopCodeEdge = graphCard.locator('svg[data-graph] .graph-edge[aria-label^="商城改版 → 写代码"]');
  await shopCodeEdge.dispatchEvent('click');
  const shopToCode = weekStarts.filter(item => item.from === 's:m-shop' && item.to === 'a:code');
  await expect(side).toContainText('商城改版 → 写代码');
  await expect(side.locator('.lines li')).toHaveCount(shopToCode.length);

  const shopOrderLetter = graphCard.locator('svg[data-graph] .graph-edge[aria-label^="商城改版 ↔ 订单提速"], svg[data-graph] .graph-edge[aria-label^="订单提速 ↔ 商城改版"]');
  await shopOrderLetter.dispatchEvent('click');
  await expect(side).toContainText('写信');
  await expect(side).toContainText('wi_501');

  await graphCard.getByRole('button', { name: '看表格', exact: true }).click();
  const graphTable = graphCard.getByRole('table');
  await expect(graphTable.locator('thead')).toContainText('运行中');
  const tableRows = await graphTable.locator('tbody tr').evaluateAll(rows => rows.map(row =>
    Array.from(row.querySelectorAll('th, td')).map(cell => cell.textContent?.trim() ?? ''),
  ));
  expect(tableRows.some(cols => cols[0] === '你' && cols[1] === '商城改版')).toBe(false);
  const dispatchSum = tableRows.filter(cols => cols[2] === '派发').reduce((sum, cols) => sum + parseInt(cols[3]!, 10), 0);
  const liveSum = tableRows.filter(cols => cols[2] === '派发' && cols[4] !== '—').reduce((sum, cols) => sum + parseInt(cols[4]!, 10), 0);
  expect(dispatchSum).toBe(weekStarts.length);
  expect(liveSum).toBe(weekStarts.filter(item => item.live).length);
  await graphCard.getByRole('button', { name: '看图', exact: true }).click();

  const trafficCard = card(page, '每天派发和写信');
  await trafficCard.locator('.zone[data-clickable="true"]').last().click();
  const drawer = page.getByRole('dialog');
  await expect(drawer).toBeVisible();
  await expect(drawer.locator('.lines').first()).not.toContainText('无记录');
  await expect(drawer.locator('.lines').first()).toContainText('代码审查');
  await page.keyboard.press('Escape');
});

test('a long unbroken name wraps in the side column and leaves the clear button in view', async ({ page }) => {
  await openLinks(page);
  const graphCard = card(page, '协作关系');
  const side = graphCard.locator('.graph-side');
  await graphCard.locator('svg[data-graph] .graph-node').filter({ hasText: '你' }).first().click();
  await side.locator('h3 > span').evaluate(el => { el.textContent = 'x'.repeat(60); });
  const fits = await side.evaluate(el => {
    const heading = el.querySelector('h3')!;
    const clear = heading.querySelector(':scope > button')!.getBoundingClientRect();
    return { overflow: heading.scrollWidth - heading.clientWidth, past: Math.max(0, clear.right - el.getBoundingClientRect().right) };
  });
  expect(fits).toEqual({ overflow: 0, past: 0 });
});

test('jumping from overview cooperation graph focuses the clicked node on links page', async ({ page }) => {
  await openLinks(page, { tab: 'overview' });
  const miniGraph = card(page, '协作关系');
  await miniGraph.locator('svg[data-graph] .graph-node').filter({ hasText: '商城改版' }).click();
  await expect(nav(page).getByRole('button', { name: /^协作/ })).toHaveAttribute('aria-current', 'page');
  const side = card(page, '协作关系').locator('.graph-side');
  await expect(side.locator('h3')).toContainText('商城改版');
});

test('team view shows busy people, per-person since dates, unrecorded people without 0 次, table without 正在跑, and handles old hubs', async ({ page }) => {
  const dec31 = new Date(2026, 11, 31, 12, 0, 0, 0).getTime();
  const dec26 = new Date(2026, 11, 26, 0, 0, 0, 0).getTime();
  const dec29 = new Date(2026, 11, 29, 0, 0, 0, 0).getTime();
  const teamData: TeamReply = {
    people: [
      { id: 'me', name: '你', since: dec26, busy: 2 },
      { id: 'lin', name: '林川', since: dec29, busy: 1 },
      { id: 'qiao', name: '南乔', since: dec26, busy: 0 },
      { id: 'yuan', name: '阿远' },
    ],
    nodes: [
      { id: 'p:me', kind: 'person', name: '你' },
      { id: 'p:lin', kind: 'person', name: '林川' },
      { id: 'p:qiao', kind: 'person', name: '南乔' },
      { id: 'p:yuan', kind: 'person', name: '阿远' },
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
      { at: dec31 + 80 * 60_000, a: 'me', b: 'yuan', count: 1 },
    ],
  };

  await openLinks(page, {
    now: dec31 + 2 * 3_600_000,
    scope: 'team',
    teamOverride: profile => profile === 'out'
      ? { people: [], nodes: [], starts: [], letters: [], issue: { reason: 'old' } }
      : teamData,
  });

  const graphCard = card(page, '协作关系');
  const side = graphCard.locator('.graph-side');
  await expect(scopeGroup(page).getByRole('button', { name: '全队', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(graphCard.locator('header small')).toContainText('从 12 月 26 日起');
  await expect(graphCard.locator('header small')).toContainText('派发 6 次，写信 6 封');
  await expect(graphCard).toContainText('没公开的会话');

  await expect(side).toContainText('正在配合');
  await expect(side.locator('.pairs li')).toHaveCount(2);
  await expect(side.locator('.pairs')).toContainText('2 个在忙');
  await expect(side.locator('.pairs')).toContainText('1 个在忙');
  await expect(side.locator('.pairs')).not.toContainText('南乔');

  const yuanNode = graphCard.locator('svg[data-graph] .graph-node').filter({ hasText: '阿远' });
  await expect(yuanNode).toHaveAttribute('aria-label', '阿远');
  await expect(yuanNode).not.toContainText('0 次');

  await graphCard.locator('svg[data-graph] .graph-node').filter({ hasText: '林川' }).click();
  await expect(side).toContainText('林川');
  await expect(side).toContainText('从 12 月 29 日起');
  await expect(side).toContainText('没公开的会话');
  await expect(side).toContainText('南乔');

  await side.getByRole('button', { name: /没公开的会话/ }).click();
  await expect(side.locator('.side-sum')).toContainText('从 12 月 29 日起');
  await expect(side.locator('.side-sum')).not.toContainText('12 月 26 日');
  await expect(side.locator('button.line')).toHaveCount(0);

  await graphCard.locator('svg[data-graph] .graph-edge[aria-label^="没公开的会话 → 写代码"]').dispatchEvent('click');
  await expect(side.locator('.side-sum')).toContainText('派发 2 次');
  await expect(side.locator('.side-sum')).not.toContainText('从 ');
  await expect(side.locator('button.line')).toHaveCount(0);

  await graphCard.locator('svg[data-graph] .graph-node').filter({ hasText: '林川' }).click();
  await side.getByRole('button', { name: /南乔/ }).click();
  await expect(side).toContainText('写信');
  await expect(side).toContainText('2 封');
  await expect(side).toContainText('只记次数，看不到内容');
  await expect(side.locator('button.line')).toHaveCount(0);

  await graphCard.getByRole('button', { name: '看表格', exact: true }).click();
  const teamTable = graphCard.getByRole('table');
  await expect(teamTable.locator('thead')).not.toContainText('运行中');
  const teamRows = await teamTable.locator('tbody tr').evaluateAll(rows => rows.map(row =>
    Array.from(row.querySelectorAll('th, td')).map(cell => cell.textContent?.trim() ?? ''),
  ));
  const teamDispatchSum = teamRows.filter(cols => cols[2] === '派发').reduce((sum, cols) => sum + parseInt(cols[3]!, 10), 0);
  expect(teamDispatchSum).toBe(6);

  await card(page, '每天派发和写信').getByRole('button', { name: '看表格', exact: true }).click();
  await expect(card(page, '每天派发和写信').getByRole('table')).toContainText('无记录');

  await rangeGroup(page).getByRole('button', { name: '今天', exact: true }).click();
  await expect(card(page, '每小时派发和写信').locator('header')).not.toContainText('派发从');

  await rangeGroup(page).getByRole('button', { name: '7 天', exact: true }).click();
  await projectSelect(page).selectOption('team/商城前端');
  await expect(graphCard.locator('header small')).toContainText('派发 4 次，写信 6 封');
  await expect(graphCard.locator('header small')).toContainText('写信不分项目');

  await filters(page).getByRole('combobox', { name: 'AIHub', exact: true }).selectOption('out');
  await expect(graphCard).toContainText('版本过低');
});

test('phone layout keeps pick bar sticky while scrolling, clears selection, and has no horizontal overflow', async ({ page }) => {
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

  const graphCard = card(page, '协作关系');
  const pickBar = graphCard.locator('.pick-bar');
  await expect(pickBar).toContainText('点一个点或一条线，看它的明细');
  await graphCard.locator('svg[data-graph] .graph-node').filter({ hasText: '商城改版' }).click();
  await expect(pickBar).toContainText('商城改版');
  await expect(pickBar.getByRole('button', { name: '明细', exact: true })).toBeVisible();

  const scrollArea = board(page).locator('.board-scroll');
  await scrollArea.evaluate(el => { el.scrollTop = 240; });
  const [scrollBox, barBox] = await Promise.all([scrollArea.boundingBox(), pickBar.boundingBox()]);
  expect(Math.abs(barBox!.y - scrollBox!.y)).toBeLessThanOrEqual(4);

  await pickBar.getByRole('button', { name: '取消选中', exact: true }).click();
  await expect(pickBar).toContainText('点一个点或一条线，看它的明细');

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBe(0);
});
