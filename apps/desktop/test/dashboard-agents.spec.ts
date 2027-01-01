// carries: packages/ui/src/workitem/dashboard/pages/Agents.tsx, packages/ui/src/workitem/dashboard/pages/agents-data.ts, packages/ui/src/workitem/dashboard/pages/agents.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { AgentRun } from '@polyforge/contract';
import { buildDashboardFixture, dashboardRunsReply, routeDashboardFixture } from './dashboard-fixture.ts';
import type { DashboardFixture } from './dashboard-fixture.ts';

const DAY = 24 * 60 * 60_000;
const MIN = 60_000;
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
const projectSelect = (page: Page) => filters(page).getByRole('combobox', { name: '项目', exact: true });

function spanStart(range: 'today' | '7d' | '30d', now: number): number {
  const days = range === 'today' ? 1 : range === '30d' ? 30 : 7;
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - (days - 1), 0, 0, 0, 0).getTime();
}

function projectMatches(key: string | undefined, filter: string): boolean {
  if (!filter) return true;
  if (!key) return false;
  if (filter.startsWith('hub:')) return key.startsWith(`${filter.slice(4)}/`);
  return key === filter;
}

const harnessDisplay: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
  antigravity: 'Antigravity',
};
const reasonLabels: Record<string, string> = {
  rate: '限流',
  quota: '额度用完',
  signin: '没登录',
  timeout: '超时',
  other: '其他',
};
const rangeLabels = { today: '今天', '7d': '这 7 天', '30d': '这 30 天' } as const;

function agentDisplayName(run: AgentRun): string {
  return run.agent ? run.agent.name : `临时开的 ${harnessDisplay[run.harness] ?? run.harness}`;
}

function independentCounts(fixture: DashboardFixture, range: 'today' | '7d' | '30d', project: string) {
  const from = spanStart(range, fixture.now);
  const todayFrom = spanStart('today', fixture.now);
  const inRangeAll = fixture.runs.filter(run => run.at >= from && run.at <= fixture.now);
  const inRange = inRangeAll.filter(run => projectMatches(run.project, project));
  const noProject = project ? inRangeAll.filter(run => !run.project).length : 0;
  const todayStarted = inRange.filter(run => run.at >= todayFrom).length;
  const failed = inRange.filter(run => run.state === 'failed');
  const isLive = (run: Pick<AgentRun, 'state'>) => run.state === 'running' || run.state === 'awaiting' || run.state === 'background';
  const liveIds = new Set(inRange.map(run => run.session));
  const extraLive = fixture.runs.filter(run => isLive(run) && projectMatches(run.project, project) && !liveIds.has(run.session));
  const sessionList = [...inRange, ...extraLive];

  const byAgent = new Map<string, { count: number; harnesses: Set<string> }>();
  for (const run of inRange) {
    const name = agentDisplayName(run);
    const entry = byAgent.get(name) ?? { count: 0, harnesses: new Set<string>() };
    entry.count++;
    entry.harnesses.add(run.harness);
    byAgent.set(name, entry);
  }

  const runById = new Map(fixture.runs.map(run => [run.session, run]));
  const timelineSessions = new Map<string, Set<string>>();
  for (const turn of fixture.turns) {
    const run = runById.get(turn.session);
    if (!run || !projectMatches(run.project, project)) continue;
    const endedAt = turn.end ?? (isLive(turn) ? fixture.now : turn.at);
    if (endedAt <= todayFrom && turn.at < todayFrom) continue;
    const name = agentDisplayName(run);
    const set = timelineSessions.get(name) ?? new Set<string>();
    set.add(turn.session);
    timelineSessions.set(name, set);
  }
  const timelineByAgent = new Map([...timelineSessions.entries()].map(([name, set]) => [name, set.size]));

  const byReason = new Map<string, number>(Object.values(reasonLabels).map(label => [label, 0]));
  for (const run of failed) {
    const label = reasonLabels[run.why ?? 'other']!;
    byReason.set(label, (byReason.get(label) ?? 0) + 1);
  }

  const sinceDate = new Date(fixture.since);
  const lateNote = from < fixture.since ? `用时从 ${sinceDate.getMonth() + 1} 月 ${sinceDate.getDate()} 日起记` : undefined;
  const countNote = [
    `${rangeLabels[range]} ${inRange.length} 次`,
    noProject > 0 ? `另有 ${noProject} 次没有项目` : undefined,
    lateNote,
  ].filter(Boolean).join('，');

  return {
    total: inRange.length,
    noProject,
    countNote,
    todayStarted,
    failedTotal: failed.length,
    sessionTotal: sessionList.length,
    liveTotal: sessionList.filter(isLive).length,
    timerTotal: sessionList.filter(run => run.by.kind === 'timer').length,
    byAgent,
    timelineByAgent,
    byReason,
  };
}

async function openAgentsPage(page: Page, options: {
  resetData?: Record<string, unknown>;
  extraRuns?: AgentRun[];
} = {}) {
  await page.clock.setFixedTime(FIXED_NOW);
  const fixture = buildDashboardFixture({ now: FIXED_NOW });
  if (options.extraRuns) fixture.runs.push(...options.extraRuns);
  expect((await page.request.post('/__fixture/reset', {
    data: {
      workspaces: { cells, list: workspaces },
      clientState: { dashboardTab: 'agents', dashboardRange: '7d' },
      ...options.resetData,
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

test('changes counts across time ranges and project filters matching independent fixture math, and renders 12x12 session marks', async ({ page }) => {
  const fixture = await openAgentsPage(page);

  const todayCard = board(page).locator('section.tile[aria-label="今天"]');
  const countCard = board(page).locator('section.tile[aria-label="各智能体运行次数"]');
  const mixCard = board(page).locator('section.tile[aria-label="用哪个 Harness"]');
  const whyCard = board(page).locator('section.tile[aria-label="失败原因"]');
  const runsCard = board(page).locator('section.tile[aria-label="会话"]');

  const checkAll = async (range: 'today' | '7d' | '30d', project: string) => {
    const expected = independentCounts(fixture, range, project);
    await expect(todayCard.locator('header > small')).toHaveText(`运行 ${expected.todayStarted} 次`);
    await expect(countCard.locator('header > small')).toHaveText(expected.countNote);

    const rankRows = countCard.locator('.dash-rank-row');
    await expect(rankRows).toHaveCount(expected.byAgent.size);
    const actualRank = new Map<string, number>();
    for (let i = 0; i < expected.byAgent.size; i++) {
      const name = (await rankRows.nth(i).locator('.dash-rank-name').textContent())?.trim() ?? '';
      const val = Number(await rankRows.nth(i).locator('b').textContent());
      actualRank.set(name, val);
    }
    expect(actualRank).toEqual(new Map([...expected.byAgent.entries()].map(([name, info]) => [name, info.count])));

    const mixRows = mixCard.locator('.dash-mix-row');
    await expect(mixRows).toHaveCount(expected.byAgent.size);
    for (let i = 0; i < expected.byAgent.size; i++) {
      const name = (await mixRows.nth(i).locator('> span').first().textContent())?.trim() ?? '';
      await expect(mixRows.nth(i).locator('.dash-mix-seg')).toHaveCount(expected.byAgent.get(name)!.harnesses.size);
    }

    const timelineBands = todayCard.locator('svg.dash-plot g.band');
    await expect(timelineBands).toHaveCount(expected.timelineByAgent.size);
    const actualTimeline = new Map<string, number>();
    for (let i = 0; i < expected.timelineByAgent.size; i++) {
      const name = (await timelineBands.nth(i).locator('text.name').textContent())?.trim() ?? '';
      const val = Number(await timelineBands.nth(i).locator('text.ax').textContent());
      actualTimeline.set(name, val);
    }
    expect(actualTimeline).toEqual(expected.timelineByAgent);

    if (expected.failedTotal > 0) {
      await expect(whyCard.locator('header > small')).toContainText(`出错 ${expected.failedTotal} 次`);
      const reasonRows = whyCard.locator('.dash-why > div:first-child .dash-rank-row');
      await expect(reasonRows).toHaveCount(5);
      const actualReasons = new Map<string, number>();
      for (let i = 0; i < 5; i++) {
        const name = (await reasonRows.nth(i).locator('.dash-rank-name').textContent())?.trim() ?? '';
        const val = Number(await reasonRows.nth(i).locator('b').textContent());
        actualReasons.set(name, val);
      }
      expect(actualReasons).toEqual(expected.byReason);
    } else {
      await expect(whyCard).toContainText('这段时间没有失败记录。');
    }
    const tabs = runsCard.getByRole('group', { name: '按状态筛', exact: true });
    await expect(tabs.getByRole('button', { name: `全部 ${expected.sessionTotal}`, exact: true })).toBeVisible();
    await expect(tabs.getByRole('button', { name: `进行中 ${expected.liveTotal}`, exact: true })).toBeVisible();
    await expect(tabs.getByRole('button', { name: `任务派的 ${expected.timerTotal}`, exact: true })).toBeVisible();
    await expect(tabs.getByRole('button', { name: `失败 ${expected.failedTotal}`, exact: true })).toBeVisible();
  };

  await checkAll('7d', '');
  await expect(todayCard.locator('svg.dash-plot')).toBeVisible();
  await expect(todayCard.locator('.dash-run-bar .hold')).toHaveCount(0);
  await expect(mixCard.locator('.dash-mix-row').first()).toBeVisible();

  const marks = runsCard.locator('.shell-session-mark > svg:first-child');
  await expect(marks.first()).toBeVisible();
  const box = await marks.first().boundingBox();
  expect(box).not.toBeNull();
  expect(Math.round(box!.width)).toBe(12);
  expect(Math.round(box!.height)).toBe(12);

  await rangeGroup(page).getByRole('button', { name: '今天', exact: true }).click();
  await checkAll('today', '');

  await rangeGroup(page).getByRole('button', { name: '30 天', exact: true }).click();
  await checkAll('30d', '');

  await runsCard.getByRole('button', { name: '下一页', exact: true }).click();
  const preRecordRow = runsCard.locator('.dash-agents-row', { hasText: '收货地址改成分批加载' });
  await expect(preRecordRow).toBeVisible();
  await expect(preRecordRow.locator('.state')).toHaveText('无记录');
  await expect(preRecordRow).toContainText('无记录');

  await projectSelect(page).selectOption('hub:team');
  await checkAll('30d', 'hub:team');

  await projectSelect(page).selectOption('team/商城前端');
  await checkAll('30d', 'team/商城前端');

  await whyCard.getByRole('button', { name: '额度用完 1' }).click();
  await expect(runsCard.locator('.picked', { hasText: '额度用完' })).toBeVisible();
  await expect(runsCard.locator('.dash-agents-row')).toHaveCount(1);
  await expect(runsCard.locator('.dash-agents-row').first()).toContainText('商品详情补上空状态');

  await runsCard.locator('.picked', { hasText: '额度用完' }).getByRole('button').click();
  await expect(runsCard.locator('.picked')).toHaveCount(0);

  await mixCard.locator('.dash-mix-seg').first().click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
});

test('entering from rail agent popover lists all-time sessions including >30d ago and deleted agents, clears on ×, and switches agents', async ({ page }) => {
  const reviewSessions = Array.from({ length: 10 }, (_, i) => ({
    id: `rail-rev-${i}`,
    harness: 'codex',
    name: `审查会话 ${i + 1}`,
    cwd: '/fixture/shop',
    agent: { id: 'review', name: '代码审查' },
  }));
  const codeSessions = Array.from({ length: 10 }, (_, i) => ({
    id: `rail-code-${i}`,
    harness: 'claude',
    name: `写代码会话 ${i + 1}`,
    cwd: '/fixture/shop',
    agent: { id: 'code', name: '写代码' },
  }));
  const deletedSessions = Array.from({ length: 10 }, (_, i) => ({
    id: `rail-retired-${i}`,
    harness: 'pi',
    name: `旧审查会话 ${i + 1}`,
    cwd: '/fixture/shop',
    agent: { id: 'retired', name: '旧审查员' },
  }));
  const allRailSessions = [
    {
      id: 's-code-live',
      harness: 'claude',
      name: '结算页支持叠加优惠券',
      cwd: '/fixture/shop',
      agent: { id: 'code', name: '写代码' },
      running: true,
      awaiting: true,
    },
    ...reviewSessions,
    ...codeSessions,
    ...deletedSessions,
  ];
  const lastMessageAt = {
    ...Object.fromEntries(allRailSessions.map((row, i) => [row.id, FIXED_NOW - (i + 1) * MIN])),
    's-code-live': FIXED_NOW - 12 * MIN,
  };

  const retiredRuns: AgentRun[] = [
    {
      session: 'retired-recent',
      title: '旧审查员最近一次',
      agent: { id: 'retired', name: '旧审查员' },
      harness: 'pi',
      by: { kind: 'user' },
      at: FIXED_NOW - 2 * DAY,
      last: FIXED_NOW - 2 * DAY + 12 * MIN,
      worked: 12 * MIN,
      state: 'done',
      project: 'team/商城前端',
    },
    {
      session: 'retired-old',
      title: '旧审查员四十天前',
      agent: { id: 'retired', name: '旧审查员' },
      harness: 'pi',
      by: { kind: 'user' },
      at: FIXED_NOW - 45 * DAY,
      last: FIXED_NOW - 45 * DAY + 20 * MIN,
      state: undefined,
      project: 'team/商城前端',
    },
  ];

  const fixture = await openAgentsPage(page, {
    resetData: {
      empty: true,
      backgrounds: [],
      agents: [
        { id: 'review', name: '代码审查', builtin: true },
        { id: 'code', name: '写代码', builtin: true },
      ],
      sessions: allRailSessions,
      lastMessageAt,
      clientState: { dashboardTab: 'overview', dashboardRange: '7d' },
    },
    extraRuns: retiredRuns,
  });

  await page.route(/\/api\/dashboard\/runs\?agent=/, route => {
    const url = new URL(route.request().url());
    const id = url.searchParams.get('agent') ?? '';
    return route.fulfill({ json: dashboardRunsReply(fixture, { agent: id }) });
  });

  await filters(page).getByRole('button', { name: /个智能体运行中/ }).click();
  await expect(nav(page).getByRole('button', { name: /^智能体/ })).toHaveAttribute('aria-current', 'page');
  await expect(board(page).locator('section.tile[aria-label="会话"]').getByRole('button', { name: /^进行中 / })).toHaveAttribute('aria-pressed', 'true');
  const holdBar = board(page).locator('section.tile[aria-label="今天"] .dash-run-bar[data-state="awaiting"] .hold');
  await expect(holdBar).toHaveCount(1);
  const holdBox = await holdBar.boundingBox();
  expect(holdBox).not.toBeNull();
  expect(holdBox!.width).toBeGreaterThan(5);

  await rail(page).locator('[data-rail-agent="review"]').click();
  await page.getByRole('dialog', { name: '代码审查的会话' }).getByRole('button', { name: /更多/ }).click();

  await expect(nav(page).getByRole('button', { name: /^智能体/ })).toHaveAttribute('aria-current', 'page');
  await expect(board(page).locator('.picked')).toContainText('只看：代码审查');
  await expect(board(page).locator('section.tile[aria-label="今天"]')).toHaveCount(0);
  await expect(board(page).locator('section.tile[aria-label="会话"]').getByRole('button', { name: /^全部 / })).toHaveAttribute('aria-pressed', 'true');
  await expect(board(page).locator('.dash-agents-row', { hasText: '早期支付回调审查' })).toBeVisible();
  await expect(board(page).locator('.dash-agents-row', { hasText: '结算页支持叠加优惠券' })).toHaveCount(0);

  const reviewCount = fixture.runs.filter(run => run.agent?.id === 'review').length;
  await expect(board(page).locator('.dash-agents-row')).toHaveCount(reviewCount);

  await projectSelect(page).selectOption('team/商城前端');
  const reviewShopCount = fixture.runs.filter(run => run.agent?.id === 'review' && run.project === 'team/商城前端').length;
  await expect(board(page).locator('.dash-agents-row')).toHaveCount(reviewShopCount);
  await projectSelect(page).selectOption('');
  await expect(board(page).locator('.dash-agents-row')).toHaveCount(reviewCount);

  await rail(page).locator('[data-rail-agent="code"]').click();
  await page.getByRole('dialog', { name: '写代码的会话' }).getByRole('button', { name: /更多/ }).click();
  await expect(board(page).locator('.picked')).toContainText('只看：写代码');
  await expect(board(page).locator('.dash-agents-row', { hasText: '上月结算页改版' })).toBeVisible();
  await expect(board(page).locator('.dash-agents-row', { hasText: '早期支付回调审查' })).toHaveCount(0);

  await rail(page).locator('[data-rail-agent="retired"]').click();
  await page.getByRole('dialog', { name: '旧审查员的会话' }).getByRole('button', { name: /更多/ }).click();
  await expect(board(page).locator('.picked')).toContainText('只看：旧审查员');
  await expect(board(page).locator('.dash-agents-row', { hasText: '旧审查员最近一次' })).toBeVisible();
  await expect(board(page).locator('.dash-agents-row', { hasText: '旧审查员四十天前' })).toBeVisible();

  await board(page).locator('.picked').getByRole('button', { name: '清除智能体筛选' }).click();
  await expect(board(page).locator('.picked')).toHaveCount(0);
  await expect(board(page).locator('section.tile[aria-label="今天"]')).toBeVisible();
  await expect(board(page).locator('section.tile[aria-label="各智能体运行次数"]')).toBeVisible();
});
