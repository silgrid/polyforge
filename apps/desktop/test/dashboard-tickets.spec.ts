// carries: packages/ui/src/workitem/dashboard/pages/Tickets.tsx, packages/ui/src/workitem/dashboard/pages/tickets-model.ts, packages/ui/src/workitem/dashboard/pages/tickets.css
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { buildSync } from 'esbuild';
import type { DashTicket } from '@polyforge/contract';
import { buildDashboardFixture, dashboardTicketsReply, dashboardWorkReply, routeDashboardFixture, type DashboardFixture, type DashboardFixtureOptions } from './dashboard-fixture.ts';

const HOUR = 60 * 60_000;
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
const filters = (page: Page) => board(page).getByRole('group', { name: '筛选', exact: true });
const rangeGroup = (page: Page) => filters(page).getByRole('group', { name: '看多久', exact: true });
const scopeGroup = (page: Page) => filters(page).getByRole('group', { name: '看谁的', exact: true });
const projectSelect = (page: Page) => filters(page).getByRole('combobox', { name: '项目', exact: true });
const hubSelect = (page: Page) => filters(page).getByRole('combobox', { name: 'AIHub', exact: true });
const card = (page: Page, name: string) => board(page).locator(`section.tile[aria-label="${name}"]`);

function rangeBounds(range: 'today' | '7d' | '30d', now: number) {
  const days = range === 'today' ? 1 : range === '30d' ? 30 : 7;
  const date = new Date(now);
  const from = new Date(date.getFullYear(), date.getMonth(), date.getDate() - (days - 1), 0, 0, 0, 0).getTime();
  return { from, to: now };
}

function expectedCounts(
  fixture: DashboardFixture,
  opts: { range: 'today' | '7d' | '30d'; scope: 'mine' | 'team'; hub?: string; project: string },
) {
  const { from, to } = rangeBounds(opts.range, fixture.now);
  const hubs = opts.scope === 'team'
    ? fixture.hubs.filter(h => h.id === opts.hub)
    : fixture.hubs;
  const matched: DashTicket[] = [];
  for (const hub of hubs) {
    if (hub.issue) continue;
    for (const ticket of hub.tickets) {
      if (opts.scope === 'mine' && ticket.reporter !== 'me' && ticket.owner !== 'me') continue;
      const key = `${hub.id}/${ticket.project}`;
      if (opts.project.startsWith('hub:') && hub.id !== opts.project.slice(4)) continue;
      if (opts.project && !opts.project.startsWith('hub:') && key !== opts.project) continue;
      const open = ticket.at !== 'done' && ticket.at !== 'canceled' && ticket.at !== 'failed';
      const inRange = open
        || (ticket.created >= from && ticket.created <= to)
        || (ticket.closed !== undefined && ticket.closed >= from && ticket.closed <= to);
      if (inRange) matched.push(ticket);
    }
  }
  const done = matched.filter(t => t.at === 'done' && t.closed !== undefined && t.closed >= from && t.closed <= to);
  const doing = matched.filter(t => t.at === 'doing');
  const waiting = matched.filter(t => t.at === 'waiting');
  const queued = matched.filter(t => t.at === 'queued');
  const created = matched.filter(t => t.created >= from && t.created <= to);
  const otherClosed = matched.filter(t => (t.at === 'canceled' || t.at === 'failed') && t.closed !== undefined && t.closed >= from && t.closed <= to);
  return {
    done: done.length,
    doing: doing.length,
    waiting: waiting.length,
    queued: queued.length,
    otherClosed: otherClosed.length,
    stateTotal: done.length + doing.length + waiting.length + queued.length,
    listTotal: done.length + doing.length + waiting.length + queued.length + otherClosed.length,
    created: created.length,
    createdTickets: created,
    doneTickets: done,
  };
}

async function openTickets(
  page: Page,
  options: {
    fixtureOptions?: DashboardFixtureOptions;
    mutate?: (fixture: DashboardFixture) => void;
    sessions?: Record<string, unknown>[];
  } = {},
) {
  await page.clock.setFixedTime(FIXED_NOW);
  const fixture = buildDashboardFixture({ now: FIXED_NOW, ...options.fixtureOptions });
  options.mutate?.(fixture);
  expect((await page.request.post('/__fixture/reset', {
    data: {
      workspaces: { cells, list: workspaces },
      clientState: { dashboardTab: 'tickets', dashboardRange: '7d', dashboardScope: 'mine' },
      ...(options.sessions ? { sessions: options.sessions } : {}),
    },
  })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  const requests = await routeDashboardFixture(page, fixture);
  await page.route(/\/api\/dashboard\/item(\?.*)?$/, route => {
    const url = new URL(route.request().url());
    const profile = url.searchParams.get('profile') ?? 'team';
    const wi = url.searchParams.get('wi') ?? '';
    return route.fulfill({
      json: {
        profile,
        readAt: new Date(fixture.now).toISOString(),
        item: { id: wi, slug: `${profile}#${wi}`, project: '商城前端', goal: `${profile} 的 ${wi}`, status: 'running', content: `正文来自 ${profile}/${wi}` },
      },
    });
  });
  await page.goto('/');
  const mobileNav = page.getByRole('button', { name: /^会话导航/ });
  if (await mobileNav.isVisible()) await mobileNav.click();
  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();
  await expect(board(page)).toBeVisible();
  await expect(nav(page).getByRole('button', { name: /^工单/ })).toHaveAttribute('aria-current', 'page');
  return { fixture, requests };
}

test.use({ viewport: { width: 1440, height: 900 } });

test('tickets counts follow time range, project, AIHub and mine/team scope and match independent fixture totals', async ({ page }) => {
  const { fixture } = await openTickets(page);

  const checkSummary = async (opts: { range: 'today' | '7d' | '30d'; scope: 'mine' | 'team'; hub?: string; project: string }) => {
    const want = expectedCounts(fixture, opts);
    const statesCard = card(page, '工单都在哪一步');
    await expect(statesCard).toContainText(`共 ${want.stateTotal} 张`);
    if (want.otherClosed > 0) await expect(statesCard).toContainText(`另有 ${want.otherClosed} 张取消或失败`);
    else await expect(statesCard).not.toContainText('取消或失败');
    const share = statesCard.getByRole('group', { name: '状态分布' });
    for (const [count, label] of [[want.done, '已完成'], [want.doing, '进行中'], [want.waiting, '待答复'], [want.queued, '排队中']] as const) {
      if (count > 0) await expect(share.getByRole('button', { name: new RegExp(`^${count}\\s*${label}$`) })).toBeVisible();
      else await expect(share.getByRole('button', { name: new RegExp(`${label}$`) })).toHaveCount(0);
    }

    const flowTitle = opts.range === 'today' ? '每小时新建和完成' : '每天新建和完成';
    await expect(card(page, flowTitle)).toContainText(`新建 ${want.created}，已完成 ${want.done}`);

    const listCard = card(page, '工单');
    const tabs = listCard.getByRole('group', { name: '按状态筛' });
    await expect(tabs.getByRole('button', { name: `全部 ${want.listTotal}`, exact: true })).toBeVisible();
    await expect(tabs.getByRole('button', { name: `进行中 ${want.doing}`, exact: true })).toBeVisible();
    await expect(tabs.getByRole('button', { name: `待答复 ${want.waiting}`, exact: true })).toBeVisible();
    await expect(tabs.getByRole('button', { name: `排队中 ${want.queued}`, exact: true })).toBeVisible();
    await expect(tabs.getByRole('button', { name: `已完成 ${want.done}`, exact: true })).toBeVisible();
  };

  await checkSummary({ range: '7d', scope: 'mine', project: '' });

  await expect(card(page, '从开工到完成要多久')).toContainText('一半在 23 小时 30 分内');
  await expect(card(page, '各项目各多少')).toContainText('商城前端');
  await expect(card(page, '各项目各多少')).toContainText('订单服务');
  await expect(card(page, '哪个会话的工单多')).toContainText('商城改版');

  await rangeGroup(page).getByRole('button', { name: '今天', exact: true }).click();
  await checkSummary({ range: 'today', scope: 'mine', project: '' });

  await rangeGroup(page).getByRole('button', { name: '30 天', exact: true }).click();
  await checkSummary({ range: '30d', scope: 'mine', project: '' });

  await rangeGroup(page).getByRole('button', { name: '7 天', exact: true }).click();
  await projectSelect(page).selectOption('hub:team');
  await checkSummary({ range: '7d', scope: 'mine', project: 'hub:team' });

  await projectSelect(page).selectOption('team/商城前端');
  await checkSummary({ range: '7d', scope: 'mine', project: 'team/商城前端' });

  await projectSelect(page).selectOption('');
  await scopeGroup(page).getByRole('button', { name: '全队', exact: true }).click();
  await expect(hubSelect(page)).toHaveValue('team');
  await checkSummary({ range: '7d', scope: 'team', hub: 'team', project: '' });

  const listCard = card(page, '工单');
  await expect(listCard.getByRole('button', { name: /扫码页旧机型兼容/ })).toContainText('已取消');
  await expect(listCard.getByRole('button', { name: /对账脚本并发锁修复/ })).toContainText('失败');
  const ownRow = listCard.getByRole('button', { name: /结算页支持叠加优惠券/ });
  await expect(ownRow.locator('.track')).toHaveCount(1);
  await expect(ownRow.locator('.dash-face')).toHaveCount(2);
  const mateRow = listCard.getByRole('button', { name: /首页改成可滑动的卡片/ });
  await expect(mateRow.locator('.dash-faces')).toHaveText('—');
  await expect(mateRow).not.toContainText('无记录');

  const flowCard = card(page, '每天新建和完成');
  await flowCard.getByRole('button', { name: '看表格', exact: true }).click();
  await expect(flowCard.locator('table')).toBeVisible();
  const team7d = expectedCounts(fixture, { range: '7d', scope: 'team', hub: 'team', project: '' });
  const startOf7d = rangeBounds('7d', fixture.now).from;
  const rows = flowCard.locator('tbody tr');
  await expect(rows).toHaveCount(7);
  for (let day = 0; day < 7; day++) {
    const dayStart = startOf7d + day * 24 * HOUR;
    const dayEnd = dayStart + 24 * HOUR;
    const wantMade = team7d.createdTickets.filter(t => t.created >= dayStart && t.created < dayEnd).length;
    const wantDone = team7d.doneTickets.filter(t => t.closed !== undefined && t.closed >= dayStart && t.closed < dayEnd).length;
    await expect(rows.nth(day).locator('td').nth(0)).toHaveText(String(wantMade));
    await expect(rows.nth(day).locator('td').nth(1)).toHaveText(String(wantDone));
  }
  await flowCard.getByRole('button', { name: '看图', exact: true }).click();
  await expect(flowCard.locator('svg.dash-plot')).toBeVisible();
});

test('doing excludes waiting, 等人 filters list, 25h idle flags 1 天没动 while 23h does not, and ticket drawer opens trail, session and duration', async ({ page }) => {
  await openTickets(page, {
    mutate: fixture => {
      const team = fixture.hubs.find(h => h.id === 'team')!;
      team.tickets = team.tickets.map(ticket => ticket.id === 'wi_503'
        ? { ...ticket, moved: fixture.now - 23 * HOUR }
        : ticket);
      fixture.work = fixture.work.filter(item => !(item.hub === 'team' && item.wi === 'wi_503'));
    },
    sessions: [
      { id: 's-code-live', harness: 'claude', name: '结算页支持叠加优惠券', cwd: '/fixture/shop', agent: { id: 'code', name: '写代码' } },
    ],
  });

  await projectSelect(page).selectOption('hub:team');

  const statesCard = card(page, '工单都在哪一步');
  const share = statesCard.getByRole('group', { name: '状态分布' });
  await expect(share.getByRole('button', { name: /^2\s*进行中$/ })).toBeVisible();
  await expect(share.getByRole('button', { name: /^1\s*待答复$/ })).toBeVisible();

  const listCard = card(page, '工单');
  const idleRow = listCard.getByRole('button', { name: /订单导出改成后台生成/ });
  const freshRow = listCard.getByRole('button', { name: /搜索结果支持拼音匹配/ });
  await expect(idleRow).toContainText('1 天没动');
  await expect(freshRow).not.toContainText('没动');

  await share.getByRole('button', { name: /^1\s*待答复$/ }).click();
  await expect(listCard.locator('.gt-row')).toHaveCount(1);
  await expect(listCard.getByRole('button', { name: /结算页支持叠加优惠券/ })).toBeVisible();

  await listCard.getByRole('button', { name: /结算页支持叠加优惠券/ }).click();
  const dialog = page.getByRole('dialog', { name: '结算页支持叠加优惠券', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.trail')).toContainText('商城改版 → 写代码');
  await expect(dialog.locator('.trail')).toContainText('第 2 轮');
  await expect(dialog.locator('.trail')).toContainText('第 1 轮已退回');
  await expect(dialog.locator('.trail')).toContainText('边界条件缺测试');

  await dialog.getByRole('group', { name: '怎么列', exact: true }).getByRole('button', { name: '看用时', exact: true }).click();
  await expect(dialog.locator('.story li')).toHaveCount(2);

  await dialog.getByRole('group', { name: '怎么列', exact: true }).getByRole('button', { name: '按先后', exact: true }).click();
  await dialog.locator('.trail button', { hasText: '商城改版 → 写代码' }).first().click();
  await expect(page.locator('.conversation-pane')).toBeVisible();
});

test('unreachable AIHub shows 没读到 with padding and keeps healthy counts', async ({ page }) => {
  const { fixture } = await openTickets(page, { fixtureOptions: { downHub: 'out' } });
  const want = expectedCounts(fixture, { range: '7d', scope: 'mine', project: '' });
  await expect(card(page, '工单都在哪一步')).toContainText(`共 ${want.stateTotal} 张`);
  await expect(card(page, '工单都在哪一步')).toContainText('不含out');
  await expect(card(page, '工单').getByRole('button', { name: /结算页支持叠加优惠券/ })).toBeVisible();
  const missed = card(page, '工单').locator('.missed');
  await expect(missed).toContainText('out');
  await expect(missed).toContainText('读取失败');
  await expect(missed.getByRole('button', { name: '再试一次' })).toBeVisible();
  const pads = await missed.evaluate(el => {
    const s = getComputedStyle(el);
    return [s.paddingLeft, s.paddingRight];
  });
  expect(pads).toEqual(['18px', '18px']);
  await expect(card(page, '各项目各多少')).toContainText('读取失败');

  await scopeGroup(page).getByRole('button', { name: '全队', exact: true }).click();
  await hubSelect(page).selectOption('out');
  await expect(board(page)).toContainText('out 读取失败');
});

test('old AIHub shows 还没升级 and keeps healthy counts', async ({ page }) => {
  const { fixture } = await openTickets(page, { fixtureOptions: { oldHub: 'out' } });
  const want = expectedCounts(fixture, { range: '7d', scope: 'mine', project: '' });
  await expect(card(page, '工单都在哪一步')).toContainText(`共 ${want.stateTotal} 张`);
  await expect(card(page, '工单都在哪一步')).toContainText('不含out');
  await expect(card(page, '工单').getByRole('button', { name: /结算页支持叠加优惠券/ })).toBeVisible();
  await expect(card(page, '工单').locator('.missed')).toContainText('out');
  await expect(card(page, '工单').locator('.missed')).toContainText('版本过低');

  await scopeGroup(page).getByRole('button', { name: '全队', exact: true }).click();
  await hubSelect(page).selectOption('out');
  await expect(board(page)).toContainText('out 版本过低，看不到工单统计。请管理员升级这个 AIHub。');
});

test('broken turn in drawer is not timed to now, waiting ticket with work.wait shows no idle warning, and unstarted done ticket notes 没记开工', async ({ page }) => {
  await openTickets(page, {
    mutate: fixture => {
      const team = fixture.hubs.find(h => h.id === 'team')!;
      team.tickets = team.tickets.map(ticket => {
        if (ticket.id === 'wi_501') {
          return { ...ticket, at: 'doing', status: 'running', moved: fixture.now - 26 * HOUR };
        }
        if (ticket.id === 'wi_506') {
          const { started: _started, ...rest } = ticket;
          return rest;
        }
        return ticket;
      });
      fixture.work = fixture.work.map(item => item.hub === 'team' && item.wi === 'wi_501'
        ? { ...item, moved: fixture.now - 26 * HOUR }
        : item);
      fixture.trails['team/wi_501'] = {
        rows: [
          {
            at: fixture.now - 10 * HOUR, kind: 'start', from: '商城改版', to: '排查问题',
            session: 's-broken', harness: 'pi', step: '排查', state: 'broken',
          },
          {
            at: fixture.now - 2 * HOUR, end: fixture.now - 90 * 60_000, kind: 'start', from: '商城改版', to: '写代码',
            session: 's-code-live', harness: 'claude', step: '写代码', state: 'done',
          },
        ],
      };
    },
  });

  await projectSelect(page).selectOption('hub:team');
  const spanCard = card(page, '从开工到完成要多久');
  await expect(spanCard).toContainText('1 张没记开工');
  await expect(spanCard).not.toContainText('这段时间还没有做完的工单');
  await expect(card(page, '工单').getByRole('button', { name: /收货地址改成分批加载/ })).toContainText('没记开工');

  const row = card(page, '工单').getByRole('button', { name: /结算页支持叠加优惠券/ });
  await expect(row).toContainText('等你答复');
  await expect(row).not.toContainText('没动');
  await row.click();

  const dialog = page.getByRole('dialog', { name: '结算页支持叠加优惠券', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog).not.toContainText('没有智能体接着做');

  await dialog.getByRole('group', { name: '怎么列', exact: true }).getByRole('button', { name: '看用时', exact: true }).click();
  const brokenItem = dialog.locator('.story li').nth(0);
  const doneItem = dialog.locator('.story li').nth(1);
  await expect(brokenItem).toContainText('已中断');
  await expect(brokenItem.locator('.story-bar i')).toHaveCount(0);
  await expect(doneItem).toContainText('30 分钟');
  await expect(doneItem.locator('.story-bar i')).toHaveAttribute('style', /width:\s*100%/);
});

test('same-slug tickets on two AIHubs open their own hub, session-lane tickets say 主会话, and unrecorded agents say 没记', async ({ page }) => {
  const { requests } = await openTickets(page, {
    mutate: fixture => {
      const team = fixture.hubs.find(h => h.id === 'team')!;
      const out = fixture.hubs.find(h => h.id === 'out')!;
      team.tickets.unshift({
        id: 'wi_same', slug: 'shop#12', title: '结算页加稍后付款', project: '商城前端',
        status: 'running', at: 'doing', created: fixture.now - 2 * HOUR, started: fixture.now - HOUR,
        moved: fixture.now - 10 * 60_000, reporter: 'me', owner: 'me', lane: 'session',
      });
      out.tickets.unshift({
        id: 'wi_same', slug: 'shop#12', title: '试一种新的推荐排序', project: '会员小程序',
        status: 'running', at: 'doing', created: fixture.now - 3 * HOUR, started: fixture.now - 2 * HOUR,
        moved: fixture.now - 20 * 60_000, reporter: 'me', owner: 'me', lane: 'develop', step: '写代码',
      });
      fixture.trails['team/wi_same'] = {
        rows: [{ at: fixture.now - HOUR, kind: 'claimed', from: '商城改版' }],
      };
      fixture.trails['out/wi_same'] = {
        rows: [{ at: fixture.now - 2 * HOUR, kind: 'claimed', from: '外包主会话' }],
      };
    },
  });

  const listCard = card(page, '工单');
  const teamRow = listCard.getByRole('button', { name: /结算页加稍后付款/ });
  const outRow = listCard.getByRole('button', { name: /试一种新的推荐排序/ });
  await expect(teamRow).toContainText('会话直接做');
  await expect(teamRow).toContainText('进行中');
  await expect(teamRow.locator('.track')).toHaveCount(0);
  await expect(teamRow).toContainText('无记录');

  await teamRow.click();
  const teamDialog = page.getByRole('dialog', { name: '结算页加稍后付款', exact: true });
  await expect(teamDialog.locator('.trail')).toContainText('商城改版');
  await teamDialog.getByRole('button', { name: '看工单内容', exact: true }).click();
  await expect(teamDialog).toContainText('正文来自 team/wi_same');
  await page.keyboard.press('Escape');

  await outRow.click();
  const outDialog = page.getByRole('dialog', { name: '试一种新的推荐排序', exact: true });
  await expect(outDialog.locator('.trail')).toContainText('外包主会话');
  await outDialog.getByRole('button', { name: '看工单内容', exact: true }).click();
  await expect(outDialog).toContainText('正文来自 out/wi_same');
  expect(requests.some(req => req.path === '/api/dashboard/ticket' && req.params.hub === 'team' && req.params.wi === 'wi_same')).toBe(true);
  expect(requests.some(req => req.path === '/api/dashboard/ticket' && req.params.hub === 'out' && req.params.wi === 'wi_same')).toBe(true);
});

const focusHarness = buildSync({
  write: false,
  bundle: true,
  jsx: 'automatic',
  loader: { '.css': 'empty' },
  stdin: {
    loader: 'tsx',
    resolveDir: resolve('test'),
    contents: `
      import { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { ChartTipProvider } from '../../../packages/ui/src/workitem/dashboard/charts/index.ts';
      import { Tickets } from '../../../packages/ui/src/workitem/dashboard/pages/Tickets.tsx';

      function Harness() {
        const init = window.__ticketsInit;
        const [focus, setFocus] = useState(init.focus);
        const [clears, setClears] = useState(0);
        const onClearFocus = () => {
          setClears(n => n + 1);
          setFocus(undefined);
        };
        return <ChartTipProvider>
          <div className="board" style={{ height: '900px' }}>
            <div className="board-main">
              <div className="board-filters">
                <button type="button" onClick={() => setFocus('done')}>跳到完成</button>
                <span data-testid="clears">{clears}</span>
                <span data-testid="focus-val">{focus ?? ''}</span>
              </div>
              <div className="board-scroll">
                <div className="board-grid">
                  <Tickets
                    filter={init.filter}
                    now={init.now}
                    phone={false}
                    hubs={init.hubs}
                    reads={{
                      runs: { reading: false, refresh: () => {} },
                      agentRuns: { reading: false, refresh: () => {} },
                      turns: { reading: false, refresh: () => {} },
                      quota: { reading: false, refresh: () => {} },
                      tasks: { reading: false, refresh: () => {} },
                      links: { reading: false, refresh: () => {} },
                      work: { value: init.work, reading: false, refresh: () => {} },
                      team: { reading: false, refresh: () => {} },
                      tickets: init.tickets.map(item => ({ ...item, reading: false, refresh: () => {} })),
                    }}
                    onClearAgent={() => {}}
                    focus={focus}
                    onClearFocus={onClearFocus}
                    onNavigate={() => {}}
                    onOpenDrawer={() => {}}
                    onOpenSession={() => {}}
                    onWrite={() => {}}
                    openSettings={() => {}}
                    renderSessionMark={() => null}
                    waitingAsks={[]}
                    waitingSessions={[]}
                  />
                </div>
              </div>
            </div>
          </div>
        </ChartTipProvider>;
      }

      createRoot(document.getElementById('root')).render(<Harness />);
    `,
  },
}).outputFiles[0]!.text;

const focusHarnessCss = [
  'src/renderer/tokens.css',
  'src/renderer/style.css',
  '../../packages/ui/src/kit/settings/inline.css',
  '../../packages/ui/src/workitem/dashboard/dashboard.css',
  '../../packages/ui/src/workitem/dashboard/charts/charts.css',
  '../../packages/ui/src/workitem/dashboard/pages/tickets.css',
].map(file => readFileSync(resolve(file), 'utf8')).join('\n');

test('incoming focus filters the ticket list, scrolls to it, and clears focus when cleared or changed by the user', async ({ page }) => {
  const fixture = buildDashboardFixture({ now: FIXED_NOW });
  const { from, to } = rangeBounds('7d', FIXED_NOW);
  const init = {
    now: FIXED_NOW,
    focus: 'waiting',
    filter: { range: '7d', from, to, before: from - 7 * 24 * HOUR, beforeTo: to - 7 * 24 * HOUR, project: '', scope: 'mine' },
    hubs: fixture.hubs.map(h => ({ profile: h.id, name: h.name, builtin: Boolean(h.builtin), projects: h.projects })),
    work: dashboardWorkReply(fixture, { from, to }),
    tickets: fixture.hubs.map(h => ({
      profile: h.id,
      name: h.name,
      builtin: Boolean(h.builtin),
      value: dashboardTicketsReply(fixture, { profile: h.id, from, to, scope: 'mine' }),
    })),
  };

  await page.setContent(`<!doctype html><html><head><style>${focusHarnessCss}</style></head><body><div id="root"></div></body></html>`);
  await page.evaluate(data => { (window as unknown as Record<string, unknown>).__ticketsInit = data; }, init);
  await page.addScriptTag({ content: focusHarness });

  const listCard = page.locator('section.tile[aria-label="工单"]');
  await expect(listCard.locator('.gt-row')).toHaveCount(1);
  await expect(listCard.getByRole('button', { name: /结算页支持叠加优惠券/ })).toBeVisible();
  await expect(listCard.locator('.picked')).toContainText('只看：待答复');
  await expect(page.getByTestId('clears')).toHaveText('0');
  await expect.poll(() => page.locator('.board-scroll').evaluate(el => el.scrollTop)).toBeGreaterThan(0);

  await listCard.getByRole('button', { name: '清除筛选', exact: true }).click();
  await expect(listCard.locator('.gt-row')).toHaveCount(7);
  await expect(listCard.locator('.picked')).toHaveCount(0);
  await expect(page.getByTestId('clears')).toHaveText('1');

  await page.locator('.board-scroll').evaluate(el => { el.scrollTop = 0; });
  await page.getByRole('button', { name: '跳到完成', exact: true }).click();
  await expect(listCard.locator('.gt-row')).toHaveCount(1);
  await expect(listCard.getByRole('button', { name: /收货地址改成分批加载/ })).toBeVisible();
  await expect(listCard.locator('.picked')).toContainText('只看：已完成');
  await expect.poll(() => page.locator('.board-scroll').evaluate(el => el.scrollTop)).toBeGreaterThan(0);

  await listCard.getByRole('group', { name: '按状态筛' }).getByRole('button', { name: /^进行中 / }).click();
  await expect(page.getByTestId('clears')).toHaveText('2');
  await expect(page.getByTestId('focus-val')).toHaveText('');
  await expect(listCard.locator('.gt-row')).toHaveCount(3);
  await expect(listCard.locator('.picked')).toHaveCount(0);
});

test('closed tickets under 10s count as 没记开工 in span card and list while 10s, unstarted open, and fresh doing tickets stay distinct', async ({ page }) => {
  await openTickets(page, {
    mutate: fixture => {
      const team = fixture.hubs.find(h => h.id === 'team')!;
      team.tickets = [
        {
          id: 'wi_fast', slug: '商城前端#901', title: '脚本补认领秒关', project: '商城前端',
          status: 'done', at: 'done', created: fixture.now - 4 * HOUR, started: fixture.now - 2 * HOUR,
          closed: fixture.now - 2 * HOUR + 100, moved: fixture.now - 2 * HOUR + 100, reporter: 'me', owner: 'me',
        },
        {
          id: 'wi_two_hours', slug: '商城前端#902', title: '正常两小时完成', project: '商城前端',
          status: 'done', at: 'done', created: fixture.now - 5 * HOUR, started: fixture.now - 3 * HOUR,
          closed: fixture.now - HOUR, moved: fixture.now - HOUR, reporter: 'me', owner: 'me',
        },
        {
          id: 'wi_fresh_doing', slug: '商城前端#903', title: '刚认领还没关', project: '商城前端',
          status: 'running', at: 'doing', created: fixture.now - HOUR, started: fixture.now - 3_000,
          moved: fixture.now - 3_000, reporter: 'me', owner: 'me', lane: 'develop', step: '写代码',
        },
        {
          id: 'wi_queued', slug: '商城前端#904', title: '排队等待分配', project: '商城前端',
          status: 'ready', at: 'queued', created: fixture.now - 2 * HOUR, moved: fixture.now - 2 * HOUR,
          reporter: 'me', owner: 'me', lane: 'develop',
        },
      ];
      fixture.work = [];
    },
  });

  await projectSelect(page).selectOption('hub:team');

  const spanCard = card(page, '从开工到完成要多久');
  await expect(spanCard).toContainText('一半在 2 小时 0 分内，1 张没记开工');
  await expect(spanCard.locator('svg.dash-plot text.val')).toHaveText(['1']);

  const listCard = card(page, '工单');
  const tabs = listCard.getByRole('group', { name: '按状态筛' });
  await expect(tabs.getByRole('button', { name: '进行中 1', exact: true })).toBeVisible();

  const spanCell = (title: RegExp) => listCard.getByRole('button', { name: title }).locator('> span').last();
  await expect(spanCell(/脚本补认领秒关/)).toHaveText('没记开工');
  await expect(spanCell(/正常两小时完成/)).toHaveText('2 小时 0 分');
  await expect(spanCell(/刚认领还没关/)).toHaveText('3 秒');
  await expect(spanCell(/排队等待分配/)).toHaveText('还没开工');
});

test('a done ticket closed at exactly 10s enters the span chart and list duration while 9.999s counts as 没记开工', async ({ page }) => {
  await openTickets(page, {
    mutate: fixture => {
      const team = fixture.hubs.find(h => h.id === 'team')!;
      team.tickets = [
        {
          id: 'wi_9999', slug: '商城前端#905', title: '不到十秒关闭', project: '商城前端',
          status: 'done', at: 'done', created: fixture.now - 3 * HOUR, started: fixture.now - 2 * HOUR,
          closed: fixture.now - 2 * HOUR + 9_999, moved: fixture.now - 2 * HOUR + 9_999, reporter: 'me', owner: 'me',
        },
        {
          id: 'wi_10000', slug: '商城前端#906', title: '正好十秒关闭', project: '商城前端',
          status: 'done', at: 'done', created: fixture.now - 3 * HOUR, started: fixture.now - HOUR,
          closed: fixture.now - HOUR + 10_000, moved: fixture.now - HOUR + 10_000, reporter: 'me', owner: 'me',
        },
      ];
      fixture.work = [];
    },
  });

  await projectSelect(page).selectOption('hub:team');

  const spanCard = card(page, '从开工到完成要多久');
  await expect(spanCard).toContainText('一半在 10 秒内，1 张没记开工');
  await expect(spanCard.locator('svg.dash-plot text.val')).toHaveText(['1']);

  const listCard = card(page, '工单');
  await expect(listCard.getByRole('button', { name: /不到十秒关闭/ }).locator('> span').last()).toHaveText('没记开工');
  await expect(listCard.getByRole('button', { name: /正好十秒关闭/ }).locator('> span').last()).toHaveText('10 秒');
});

test('ticket drawer says 没有记到派活记录 for closed unstarted ticket with empty trail and 还没开工 only when open and unstarted', async ({ page }) => {
  await openTickets(page, {
    mutate: fixture => {
      const team = fixture.hubs.find(h => h.id === 'team')!;
      team.tickets = [
        {
          id: 'wi_done_no_start', slug: '商城前端#907', title: '未认领直接关闭', project: '商城前端',
          status: 'done', at: 'done', created: fixture.now - 3 * HOUR, closed: fixture.now - HOUR,
          moved: fixture.now - HOUR, reporter: 'me', owner: 'me',
        },
        {
          id: 'wi_queued_empty', slug: '商城前端#908', title: '排队等待分配', project: '商城前端',
          status: 'ready', at: 'queued', created: fixture.now - 2 * HOUR,
          moved: fixture.now - 2 * HOUR, reporter: 'me', owner: 'me',
        },
      ];
      fixture.work = [];
      fixture.trails['team/wi_done_no_start'] = { rows: [] };
      fixture.trails['team/wi_queued_empty'] = { rows: [] };
    },
  });

  await projectSelect(page).selectOption('hub:team');
  const listCard = card(page, '工单');

  await expect(listCard.getByRole('button', { name: /未认领直接关闭/ }).locator('> span').last()).toHaveText('没记开工');
  await listCard.getByRole('button', { name: /未认领直接关闭/ }).click();
  const closedDialog = page.getByRole('dialog', { name: '未认领直接关闭', exact: true });
  await expect(closedDialog).toBeVisible();
  await expect(closedDialog).toContainText('没有记到派活记录。');
  await expect(closedDialog).not.toContainText('还没开工，前面还有工单在做。');
  await page.keyboard.press('Escape');

  await listCard.getByRole('button', { name: /排队等待分配/ }).click();
  const queuedDialog = page.getByRole('dialog', { name: '排队等待分配', exact: true });
  await expect(queuedDialog).toBeVisible();
  await expect(queuedDialog).toContainText('还没开工，前面还有工单在做。');
});
