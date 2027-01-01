// carries: packages/ui/src/workitem/dashboard/pages/Team.tsx, packages/ui/src/workitem/dashboard/pages/team.ts, packages/ui/src/workitem/dashboard/pages/team.css, packages/ui/src/workitem/dashboard/Drawer.tsx, packages/ui/src/workitem/dashboard/board.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { buildDashboardFixture, routeDashboardFixture, type DashboardFixtureOptions } from './dashboard-fixture.ts';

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
const projectSelect = (page: Page) => filters(page).getByRole('combobox', { name: '项目', exact: true });
const hubSelect = (page: Page) => filters(page).getByRole('combobox', { name: 'AIHub', exact: true });
const card = (page: Page, name: string) => board(page).getByRole('region', { name, exact: true });

async function openTeam(
  page: Page,
  options: {
    fixture?: DashboardFixtureOptions;
    clientState?: Record<string, unknown>;
    customCells?: typeof cells;
    customWorkspaces?: typeof workspaces;
  } = {},
) {
  const now = options.fixture?.now ?? Date.now();
  const fixture = buildDashboardFixture({ ...options.fixture, now });
  expect((await page.request.post('/__fixture/reset', {
    data: {
      workspaces: { cells: options.customCells ?? cells, list: options.customWorkspaces ?? workspaces },
      clientState: {
        dashboardTab: 'team',
        dashboardRange: '7d',
        dashboardAihub: 'team',
        ...options.clientState,
      },
    },
  })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await routeDashboardFixture(page, fixture);
  await page.goto('/');
  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();
  await expect(board(page)).toBeVisible();
  return fixture;
}

test.use({ viewport: { width: 1440, height: 900 } });

test('shows each teammate with active tickets, busy status, dispatches, done count, and opens ticket and detail drawers', async ({ page }) => {
  await openTeam(page);
  const crewCard = card(page, '成员进行中的工单');
  const members = crewCard.locator('.crew > article');
  await expect(members).toHaveCount(5);

  const me = members.nth(0);
  await expect(me).toContainText('你');
  await expect(me).toContainText('3 个运行中');
  await expect(me).toContainText('结算页支持叠加优惠券');
  await expect(me).toContainText('订单导出改成后台生成');
  await expect(me).toContainText('1 天没动');
  await expect(me).toContainText('搜索结果支持拼音匹配');
  await expect(me).toContainText('8 次');
  await expect(me).toContainText('1 张');

  const lin = members.nth(1);
  await expect(lin).toContainText('林川');
  await expect(lin).toContainText('1 个运行中');
  await expect(lin).toContainText('首页改成可滑动的卡片');
  await expect(lin).toContainText('2 次');
  await expect(lin).toContainText('0 张');

  const he = members.nth(2);
  await expect(he).toContainText('小禾');
  await expect(he).toContainText('没联系上');
  await expect(he).toContainText('手上没有在做的工单。');
  await expect(he).toContainText('1 次');

  const yuan = members.nth(3);
  await expect(yuan).toContainText('阿远');
  await expect(yuan).toContainText('没联系上');
  await expect(yuan).toContainText('无记录');

  const qiao = members.nth(4);
  await expect(qiao).toContainText('南乔');
  await expect(qiao).toContainText('空闲');
  await expect(qiao).toContainText('0 次');
  await expect(qiao).toContainText('0 张');

  await me.getByRole('button', { name: /结算页支持叠加优惠券/ }).click();
  const ticketDialog = page.getByRole('dialog', { name: '结算页支持叠加优惠券', exact: true });
  await expect(ticketDialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(ticketDialog).toHaveCount(0);

  await me.getByRole('button', { name: /完成.*1 张/ }).click();
  const doneDialog = page.getByRole('dialog', { name: '你完成的工单', exact: true });
  await expect(doneDialog).toBeVisible();
  await expect(doneDialog).toContainText('收货地址改成分批加载');
  await page.keyboard.press('Escape');

  await me.getByRole('button', { name: /派了智能体.*8 次/ }).click();
  const startsDialog = page.getByRole('dialog', { name: '你派出的智能体', exact: true });
  await expect(startsDialog).toBeVisible();
  await expect(startsDialog).toContainText('4 次');
  await expect(startsDialog).toContainText('商城前端');
  await page.keyboard.press('Escape');
});

test('heatmap cells sum to each person dispatch count, mark unkept cells as 没记 in chart and table, and scroll inside card on 30d', async ({ page }) => {
  await openTeam(page);
  const heatCard = card(page, '谁哪天在忙');
  await expect(heatCard).toBeVisible();

  const sumCellsFor = async (personId: string) => {
    const vals = await heatCard.locator(`.team-heat-cell[data-person="${personId}"]`).evaluateAll(
      nodes => nodes.map(node => Number(node.getAttribute('data-value') ?? '0')),
    );
    return vals.reduce((sum, n) => sum + n, 0);
  };

  expect(await sumCellsFor('me')).toBe(8);
  expect(await sumCellsFor('lin')).toBe(2);
  expect(await sumCellsFor('he')).toBe(1);
  expect(await sumCellsFor('qiao')).toBe(0);
  await expect(heatCard.locator('.team-heat-cell[data-person="yuan"]')).toHaveCount(0);
  await expect(heatCard.locator('.dash-unkept[data-person="he"]')).toContainText('无记录');
  await expect(heatCard.locator('.dash-unkept[data-person="yuan"]')).toContainText('无记录');

  await heatCard.locator('.team-heat-cell[data-person="me"][data-clickable="true"]').first().click();
  const cellDialog = page.getByRole('dialog', { name: /你 ·/ });
  await expect(cellDialog).toBeVisible();
  await expect(cellDialog).toContainText('商城前端');
  await page.keyboard.press('Escape');

  await heatCard.getByRole('button', { name: '看表格', exact: true }).click();
  const table = heatCard.getByRole('table');
  await expect(table).toBeVisible();
  const bodyRows = await table.locator('tbody tr').evaluateAll(
    rows => rows.map(row => [...row.querySelectorAll('th, td')].map(cell => cell.textContent?.trim() ?? '')),
  );
  expect(bodyRows.length).toBe(7);
  expect(bodyRows.every(row => row[4] === '无记录')).toBe(true);
  expect(bodyRows.some(row => row[3] === '无记录')).toBe(true);
  expect(bodyRows.filter(row => row[3] !== '无记录').reduce((sum, row) => sum + Number(row[3]), 0)).toBe(1);
  expect(bodyRows.reduce((sum, row) => sum + Number(row[1]), 0)).toBe(8);
  expect(bodyRows.reduce((sum, row) => sum + Number(row[5]), 0)).toBe(0);
  await heatCard.getByRole('button', { name: '看图', exact: true }).click();

  await rangeGroup(page).getByRole('button', { name: '今天', exact: true }).click();
  await expect(card(page, '谁几点在忙')).toBeVisible();

  await rangeGroup(page).getByRole('button', { name: '30 天', exact: true }).click();
  const heat30 = card(page, '谁哪天在忙');
  const cellWidth = await heat30.locator('.team-heat-cell rect').first().evaluate(el => el.getBoundingClientRect().width);
  expect(cellWidth).toBeGreaterThanOrEqual(22);
  const pageOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(pageOverflow).toBe(0);
});

test('switches between external AIHubs, excludes built-in, remembers choice across reload, and handles unreachable, old, and builtin-only states', async ({ page }) => {
  await openTeam(page);
  await expect(hubSelect(page).locator('option')).toHaveText(['team', 'out']);
  await expect(hubSelect(page)).toHaveValue('team');

  const savedHub = page.waitForResponse(res => new URL(res.url()).pathname === '/api/client-state' && res.request().method() === 'PATCH');
  await hubSelect(page).selectOption('out');
  await savedHub;

  const crewCard = card(page, '成员进行中的工单');
  await expect(crewCard.locator('.crew > article')).toHaveCount(3);
  await expect(crewCard).toContainText('程一');
  await expect(crewCard).toContainText('白露');
  await expect(crewCard).toContainText('会员码打开太慢');
  await expect(crewCard).not.toContainText('林川');

  await page.reload();
  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();
  await expect(nav(page).getByRole('button', { name: /^团队/ })).toHaveAttribute('aria-current', 'page');
  await expect(hubSelect(page)).toHaveValue('out');
  await expect(card(page, '成员进行中的工单')).toContainText('程一');

  await openTeam(page, { fixture: { downHub: 'out' }, clientState: { dashboardAihub: 'out' } });
  const deadCard = card(page, '团队');
  await expect(deadCard).toContainText('读取失败');
  await expect(deadCard.getByRole('button', { name: '重试', exact: true })).toBeVisible();
  const savedTickets = page.waitForResponse(res => new URL(res.url()).pathname === '/api/client-state' && res.request().method() === 'PATCH');
  await nav(page).getByRole('button', { name: /^工单/ }).click();
  await savedTickets;
  await expect(board(page).getByRole('button', { name: /结算页支持叠加优惠券/ })).toBeVisible();
});

test('shows upgrade notice for an old AIHub and setup action when only the built-in AIHub exists', async ({ page }) => {
  await openTeam(page, { fixture: { oldHub: 'out' }, clientState: { dashboardAihub: 'out' } });
  await expect(card(page, '团队')).toContainText('版本过低，请管理员升级这个 AIHub。');

  await openTeam(page, {
    customCells: [{ profile: 'own', state: 'serving', configHash: 'sha-0', builtin: 'unknown' }],
    customWorkspaces: [{ path: '/fixture/own', name: 'notes', bindings: [{ profile: 'own', projects: ['个人笔记'] }] }],
  });
  await expect(card(page, '团队')).toContainText('连上团队的 AIHub 才有这一页');
  await expect(card(page, '团队').getByRole('button', { name: '去设置', exact: true })).toBeVisible();
});

test('team tab shows AIHub list loading while pending and avoids builtin-only notice when AIHub list fails', async ({ page }) => {
  const fixture = buildDashboardFixture({ now: Date.now() });
  expect((await page.request.post('/__fixture/reset', {
    data: {
      workspaces: { cells, list: workspaces },
      clientState: { dashboardTab: 'team', dashboardRange: '7d', dashboardAihub: 'team' },
    },
  })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await routeDashboardFixture(page, fixture);

  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/workspaces', async route => {
    await gate;
    await route.fallback();
  });
  await page.goto('/');
  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();
  await expect(board(page)).toContainText('正在读取AIHub 列表');
  await expect(board(page)).not.toContainText('内置 AIHub 只有你自己');
  release();
  await expect(card(page, '成员进行中的工单')).toBeVisible();

  await page.unroute('**/api/workspaces');
  await page.route('**/api/workspaces', route => route.fulfill({
    status: 500,
    json: { error: '工作空间列表暂时不可用' },
  }));
  await page.goto('/');
  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();
  await expect(board(page)).toContainText('工作空间列表暂时不可用');
  await expect(board(page)).not.toContainText('内置 AIHub 只有你自己');
  await expect(board(page)).not.toContainText('连上团队的 AIHub 才有这一页');
});

test('communication card stays unchanged under project filter with 不分项目, opens count-and-time drawer, and leaks no private session names', async ({ page }) => {
  await openTeam(page);
  const talkCard = card(page, '谁和谁在通信');
  await expect(talkCard).toContainText('你 ↔ 南乔');
  await expect(talkCard).toContainText('林川 ↔ 小禾');
  await expect(talkCard).toContainText('5 封');

  await expect(board(page)).not.toContainText('没公开的会话');

  await talkCard.getByRole('button', { name: /你 ↔ 南乔/ }).click();
  const pairDialog = page.getByRole('dialog', { name: '你 ↔ 南乔', exact: true });
  await expect(pairDialog).toBeVisible();
  await expect(pairDialog).toContainText('3 封');
  await expect(pairDialog).toContainText('只记次数，看不到内容。');
  await expect(pairDialog.locator('button.line')).toHaveCount(0);
  await expect(pairDialog).not.toContainText('商城前端');
  await expect(pairDialog).not.toContainText('没公开的会话');
  await page.keyboard.press('Escape');

  await projectSelect(page).selectOption('team/商城前端');
  await expect(card(page, '成员进行中的工单')).not.toContainText('首页改成可滑动的卡片');
  await expect(card(page, '成员进行中的工单')).toContainText('另有 1 次没有项目');
  await expect(talkCard.locator('header small')).toContainText('不分项目');
  await expect(talkCard).toContainText('你 ↔ 南乔');
  await expect(talkCard).toContainText('林川 ↔ 小禾');
  await expect(board(page)).not.toContainText('没公开的会话');
});
