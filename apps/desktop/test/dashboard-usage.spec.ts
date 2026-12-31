// carries: packages/ui/src/workitem/dashboard/pages/Usage.tsx, packages/ui/src/workitem/dashboard/pages/usage.ts, packages/ui/src/workitem/dashboard/pages/usage.css, packages/ui/src/workitem/dashboard/charts/ColumnsChart.tsx, packages/ui/src/workitem/dashboard/charts/PlotChrome.tsx, packages/ui/src/workitem/dashboard/Drawer.tsx, packages/ui/src/workitem/dashboard/board.ts
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { buildDashboardFixture, routeDashboardFixture } from './dashboard-fixture.ts';
import type { DashboardFixture } from './dashboard-fixture.ts';
import { fakeAndroidApp } from './fake-bridges.ts';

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
const filters = (page: Page) => board(page).getByRole('group', { name: '筛选', exact: true });
const rangeGroup = (page: Page) => filters(page).getByRole('group', { name: '看多久', exact: true });
const projectSelect = (page: Page) => filters(page).getByRole('combobox', { name: '项目', exact: true });
const card = (page: Page, name: string) => board(page).locator(`section.tile[aria-label="${name}"]`);

async function openUsagePage(page: Page, options: {
  range?: 'today' | '7d' | '30d';
  mutate?: (fixture: DashboardFixture) => void;
  sessions?: { id: string; harness: string; name: string; cwd: string }[];
} = {}) {
  await page.clock.setFixedTime(FIXED_NOW);
  const fixture = buildDashboardFixture({ now: FIXED_NOW });
  options.mutate?.(fixture);
  expect((await page.request.post('/__fixture/reset', {
    data: {
      workspaces: { cells, list: workspaces },
      clientState: { dashboardTab: 'usage', dashboardRange: options.range ?? '7d' },
      ...(options.sessions ? { sessions: options.sessions } : {}),
    },
  })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  const requests = await routeDashboardFixture(page, fixture);
  await page.goto('/');
  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();
  await expect(board(page)).toBeVisible();
  return { fixture, requests };
}

test.use({ viewport: { width: 1440, height: 900 } });

test('stacks usage by harness with four-part tooltip matching the table, switches to hourly today, and keeps quota unchanged on project filter', async ({ page }) => {
  await openUsagePage(page);

  const spend = card(page, '每天用了多少');
  await expect(spend).toBeVisible();
  await expect(spend.locator('header > small')).toContainText('含读缓存');
  await expect(spend.locator('header > small')).toContainText('包括主会话和工作流');
  await expect(spend.locator('.usage-foot')).toHaveText('另有 3 轮没报用量。');

  const todayZone = spend.locator('g.zone[aria-label="12-31 周四"]');
  await expect(todayZone.locator('[data-series="Claude Code"]')).toHaveCount(1);
  await expect(todayZone.locator('[data-series="Codex"]')).toHaveCount(1);
  await expect(todayZone.locator('[data-series="Pi"]')).toHaveCount(1);

  await todayZone.hover();
  const tooltip = page.getByRole('tooltip');
  await expect(tooltip).toBeVisible();
  const tipRows = await tooltip.locator('.dash-bubble-row').evaluateAll(nodes =>
    nodes.map(node => [node.querySelector('span')?.textContent ?? '', node.querySelector('b')?.textContent ?? '']),
  );
  const tipParts = tipRows.slice(0, 4);
  expect(tipParts.map(([label]) => label)).toEqual(['输入', '输出', '读缓存', '写缓存']);

  await spend.getByRole('button', { name: '看表格', exact: true }).click();
  const tableHeaders = await spend.locator('.dash-twin thead th').allTextContents();
  expect(tableHeaders).toEqual(['时间', '输入', '输出', '读缓存', '写缓存', '合计']);
  const todayCells = await spend.locator('.dash-twin tbody tr', { hasText: '12-31 周四' }).locator('td').allTextContents();
  expect(todayCells.slice(0, 4)).toEqual(tipParts.map(([, value]) => value));
  await spend.getByRole('button', { name: '看图', exact: true }).click();

  await rangeGroup(page).getByRole('button', { name: '今天', exact: true }).click();
  const hourlySpend = card(page, '每小时用了多少');
  await expect(hourlySpend).toBeVisible();
  await expect(hourlySpend.locator('svg.dash-plot text.ax', { hasText: '14 点' })).toHaveCount(1);

  await rangeGroup(page).getByRole('button', { name: '7 天', exact: true }).click();
  const quotaBefore = await card(page, '账号额度').textContent();
  await projectSelect(page).selectOption('team/商城前端');
  await expect(spend.locator('header > small')).toContainText('另有 11.4 万没有项目，只算在全部里');
  await expect(card(page, '账号额度')).toHaveText(quotaBefore!);
});

test('shows per-account quota windows matching Settings format, update clock, and failure reasons', async ({ page }) => {
  await openUsagePage(page, {
    mutate: fixture => {
      const codex = fixture.accounts.find(a => a.name === 'Codex 工作号')!;
      codex.quota = {
        ...codex.quota!,
        meters: [{
          type: 'limit',
          id: 'codex:secondary',
          label: '每周',
          usedPercent: 37,
          resetsAt: new Date(FIXED_NOW - 10 * 60_000).toISOString(),
        }],
      };
    },
  });

  const quota = card(page, '账号额度');
  await expect(quota.locator(':scope > header > small')).toContainText('不分项目');

  const claude = quota.locator('.usage-quota > li', { hasText: 'Claude 工作号' });
  await expect(claude.locator('.pf-quota-meter')).toHaveCount(3);
  await expect(claude.locator('.pf-quota-meter').first()).toHaveAttribute('data-warn', 'true');
  await expect(claude).toContainText('已用 82%');
  await expect(claude).toContainText('更新');

  const codex = quota.locator('.usage-quota > li', { hasText: 'Codex 工作号' });
  await expect(codex.locator('.pf-quota-meter')).toHaveCount(1);
  await expect(codex).toContainText('已用 37%');
  await expect(codex).toContainText('已过重置时间');

  const agy = quota.locator('.usage-quota > li', { hasText: 'Antigravity' });
  await expect(agy.locator('.pf-quota-meter')).toHaveCount(4);

  const pi = quota.locator('.usage-quota > li', { hasText: 'Pi 网关' });
  await expect(pi.locator('.pf-quota-meter')).toHaveCount(1);
  await expect(pi).toContainText('110.00 CNY');
  await expect(pi).toContainText('充值 100.00 · 赠送 10.00');

  const unavailable = quota.locator('.usage-quota > li', { hasText: 'Claude 备用号' });
  await expect(unavailable).toContainText('查不到额度');
  await expect(unavailable).toContainText('查询');

  const failed = quota.locator('.usage-quota > li', { hasText: 'Codex 备用号' });
  await expect(failed).toContainText('查询失败');
  await expect(failed).toContainText('更新');
});

test('ranks tickets excluding main sessions and groups actors into main, step, butler, liaison, and ad-hoc harnesses', async ({ page }) => {
  await openUsagePage(page);

  const ticketsCard = card(page, '哪张票用得多');
  await expect(ticketsCard.locator('header > small')).toHaveText('主会话除外');
  const ticketRows = await ticketsCard.locator('.dash-rank-row').evaluateAll(nodes =>
    nodes.map(node => [
      node.querySelector('.dash-rank-name')?.textContent ?? '',
      node.querySelector('b')?.textContent ?? '',
    ]),
  );
  expect(ticketRows).toEqual([
    ['结算页支持叠加优惠券', '45 万'],
    ['搜索结果支持拼音匹配', '12.6 万'],
    ['订单导出改成后台生成', '3.9 万'],
  ]);

  await ticketsCard.getByRole('button', { name: /结算页支持叠加优惠券/ }).click();
  await expect(page.getByRole('dialog', { name: '结算页支持叠加优惠券', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');

  const actorsCard = card(page, '哪个智能体用得多');
  await expect(actorsCard).toContainText('主会话');
  await expect(actorsCard).toContainText('工作流步骤');
  await expect(actorsCard).toContainText('临时开的 Codex');

  await projectSelect(page).selectOption('team/运维脚本');
  await expect(actorsCard).toContainText('临时开的 Pi');
  await expect(actorsCard).toContainText('票和工作流的管家');

  await openUsagePage(page, {
    mutate: fixture => {
      fixture.usage = fixture.usage.filter(row =>
        row.session === 'm-shop'
        || row.session === 'step-501-code'
        || row.session === 'butler-rel-now'
        || row.session === 's-liaison'
        || row.session === 's-adhoc-pi',
      );
    },
  });
  const specialNames = await card(page, '哪个智能体用得多').locator('.dash-rank-name').allTextContents();
  expect(specialNames).toEqual(['主会话', '工作流步骤', '临时开的 Pi', '票和工作流的管家', '联络员']);
});

test('clicking a stacked column segment lists its sessions and opens one, and pre-upgrade days show the unkept label', async ({ page }) => {
  await openUsagePage(page, {
    mutate: fixture => {
      fixture.since = new Date(2026, 11, 31, 9, 0, 0, 0).getTime();
    },
    sessions: [
      { id: 'm-shop', harness: 'claude', name: '商城改版', cwd: '/fixture/shop' },
      { id: 's-code-live', harness: 'claude', name: '结算页支持叠加优惠券', cwd: '/fixture/shop' },
    ],
  });

  const spend = card(page, '每天用了多少');
  await expect(spend.locator('.dash-unkept')).toContainText('12 月 31 日前没记');

  await spend.locator('g.zone[aria-label="12-31 周四"] [data-series="Claude Code"]').click();
  const drawer = page.getByRole('dialog', { name: '12-31 周四 · Claude Code', exact: true });
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText('商城改版');
  await expect(drawer).toContainText('结算页支持叠加优惠券');
  await expect(drawer).not.toContainText('搜索结果支持拼音匹配');
  await expect(drawer).not.toContainText('这段时间没有记录。');

  await drawer.getByRole('button', { name: /商城改版/ }).click();
  await expect(board(page)).toHaveCount(0);
  await expect(page.getByRole('tab', { name: /商城改版/ })).toBeVisible();
});

test('renders cleanly across light, dark, and 390px phone layouts without horizontal overflow', async ({ page, browser }) => {
  const shotsDir = process.env.USAGE_SHOTS_DIR;
  if (shotsDir) mkdirSync(shotsDir, { recursive: true });

  await openUsagePage(page);
  await expect(board(page).locator('section.tile')).toHaveCount(5);
  await expect(card(page, '账号额度')).toContainText('Codex 工作号');

  if (shotsDir) {
    const height = await page.evaluate(() => {
      const sc = document.querySelector<HTMLElement>('.board-scroll');
      const grid = document.querySelector<HTMLElement>('.board-grid');
      return Math.ceil(Math.max(900, (grid?.scrollHeight ?? 900) + (sc ? sc.getBoundingClientRect().top : 100) + 24));
    });
    await page.setViewportSize({ width: 1440, height });
    await page.screenshot({ path: join(shotsDir, 'usage-1440-light.png') });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await page.screenshot({ path: join(shotsDir, 'usage-1440-dark.png') });
  }

  const phoneContext = await browser.newContext({
    baseURL: new URL(page.url()).origin,
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const phonePage = await phoneContext.newPage();
    await fakeAndroidApp(phonePage);
    await phonePage.clock.setFixedTime(FIXED_NOW);
    const fixture = buildDashboardFixture({ now: FIXED_NOW });
    expect((await phonePage.request.post('/__fixture/reset', {
      data: {
        workspaces: { cells, list: workspaces },
        clientState: { dashboardTab: 'usage', dashboardRange: '7d' },
      },
    })).ok()).toBe(true);
    expect((await phonePage.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
    await routeDashboardFixture(phonePage, fixture);
    await phonePage.goto('/');
    await phonePage.getByRole('button', { name: /^会话导航/ }).click();
    await rail(phonePage).getByRole('button', { name: '大盘', exact: true }).click();
    await expect(board(phonePage)).toHaveAttribute('data-phone', 'true');
    await expect(board(phonePage).locator('section.tile')).toHaveCount(5);

    const overflow = await phonePage.evaluate(() => {
      const sc = document.querySelector<HTMLElement>('.board-scroll');
      return {
        doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        scroll: sc ? sc.scrollWidth - sc.clientWidth : 0,
      };
    });
    expect(overflow.doc).toBeLessThanOrEqual(1);
    expect(overflow.scroll).toBeLessThanOrEqual(1);

    if (shotsDir) {
      const phoneHeight = await phonePage.evaluate(() => {
        const sc = document.querySelector<HTMLElement>('.board-scroll');
        const grid = document.querySelector<HTMLElement>('.board-grid');
        return Math.ceil(Math.max(844, (grid?.scrollHeight ?? 844) + (sc ? sc.getBoundingClientRect().top : 140) + 24));
      });
      await phonePage.setViewportSize({ width: 390, height: phoneHeight });
      await phonePage.screenshot({ path: join(shotsDir, 'usage-390-light.png') });
    }
  } finally {
    await phoneContext.close();
  }
});
