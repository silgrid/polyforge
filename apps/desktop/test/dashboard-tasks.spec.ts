// carries: packages/ui/src/workitem/dashboard/pages/Tasks.tsx, packages/ui/src/workitem/dashboard/pages/tasks-model.ts, packages/ui/src/workitem/dashboard/pages/tasks.css
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { AgentsReply, TaskRun } from '@polyforge/contract';
import { buildSync } from 'esbuild';
import { buildDashboardFixture, dashboardTasksReply, routeDashboardFixture } from './dashboard-fixture.ts';
import { fakeAndroidApp } from './fake-bridges.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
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

function buildTasksOverlay(now: number) {
  const fixture = buildDashboardFixture({ now });
  const extraTasks: TaskRun[] = [
    ...Array.from({ length: 8 }, (_, index): TaskRun => {
      const at = now - (index + 7) * DAY - 2 * HOUR;
      return {
        id: `k-duty-old-${index + 1}`,
        kind: 'timer',
        def: 'duty',
        name: '值班汇总',
        project: 'team/运维脚本',
        at,
        end: at + 7 * MIN,
        state: 'done',
      };
    }),
    {
      id: 'k-deps-rate-2',
      kind: 'timer',
      def: 'deps',
      name: '依赖巡检',
      project: 'team/商城前端',
      at: now - 1 * DAY - 3 * HOUR,
      end: now - 1 * DAY - 3 * HOUR + 5 * MIN,
      state: 'failed',
      why: 'rate',
    },
    {
      id: 'k-out-rate-3',
      kind: 'timer',
      def: 'links',
      name: '活动页巡检',
      project: 'out/活动页',
      at: now - 1 * HOUR,
      end: now - 54 * MIN,
      state: 'failed',
      why: 'rate',
      session: 's-links-fail',
    },
    {
      id: 'k-out-done-1',
      kind: 'workflow',
      def: 'promo',
      name: '活动页检查',
      project: 'out/活动页',
      at: now - 2 * HOUR,
      end: now - 90 * MIN,
      state: 'done',
      returned: 1,
    },
  ];
  fixture.tasks = [...fixture.tasks, ...extraTasks].sort((a, b) => b.at - a.at);

  const agentsReply: AgentsReply = {
    agents: [
      { id: 'duty', builtin: false, name: '值班汇总', note: '', prompt: '' },
      { id: 'deps', builtin: false, name: '依赖巡检', note: '', prompt: '' },
      { id: 'slow', builtin: false, name: '慢查询巡检', note: '', prompt: '' },
      { id: 'links', builtin: false, name: '活动页巡检', note: '', prompt: '' },
    ],
    drafts: [],
    handover: { auto: false, messages: 200, megabytes: 10 },
    timers: {
      duty: {
        on: true,
        timers: [{
          id: 'duty',
          at: '08:30',
          zone: 'Asia/Shanghai',
          workspace: '/fixture/shop',
          project: 'team/运维脚本',
          text: '收告警写汇总',
          next: now + 18 * HOUR,
          last: { at: now - 4 * HOUR, skipped: true, text: '跳过了：上一次还没跑完' },
        }],
      },
      deps: {
        on: true,
        timers: [{
          id: 'deps',
          at: '09:00',
          zone: 'Asia/Shanghai',
          workspace: '/fixture/shop',
          project: 'team/商城前端',
          text: '查依赖',
          next: now + 3 * HOUR,
        }],
      },
      slow: {
        on: true,
        timers: [{
          id: 'slow',
          at: '02:00',
          every: 4,
          zone: 'Asia/Shanghai',
          workspace: '/fixture/shop',
          project: 'team/订单服务',
          text: '查慢查询',
          next: now + 2 * HOUR,
        }],
      },
      links: {
        on: true,
        timers: [{
          id: 'links',
          at: '10:00',
          zone: 'Asia/Shanghai',
          workspace: '/fixture/out',
          project: 'out/活动页',
          text: '点一遍活动页',
          next: now + 20 * HOUR,
        }],
      },
    },
  };

  return { fixture, agentsReply };
}

function expectedRangeBounds(range: 'today' | '7d' | '30d', now: number) {
  const days = range === 'today' ? 1 : range === '30d' ? 30 : 7;
  const date = new Date(now);
  const from = new Date(date.getFullYear(), date.getMonth(), date.getDate() - (days - 1), 0, 0, 0, 0).getTime();
  return { from, to: now };
}

function expectedZonedDayMinute(at: number, zone: string, now: number): string {
  const partsOf = (ts: number) => {
    const values = { year: 0, month: 0, day: 0, hour: 0, minute: 0 };
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23',
    });
    for (const part of formatter.formatToParts(ts)) {
      if (part.type in values) values[part.type as keyof typeof values] = Number(part.value);
    }
    return values;
  };
  const target = partsOf(at);
  const current = partsOf(now);
  const diff = Math.round(
    (Date.UTC(target.year, target.month - 1, target.day) - Date.UTC(current.year, current.month - 1, current.day)) / DAY,
  );
  const clock = `${String(target.hour).padStart(2, '0')}:${String(target.minute).padStart(2, '0')}`;
  if (diff === 0) return `今天 ${clock}`;
  if (diff === 1) return `明天 ${clock}`;
  if (diff === -1) return `昨天 ${clock}`;
  return `${String(target.month).padStart(2, '0')}-${String(target.day).padStart(2, '0')} ${clock}`;
}

function matchProjectFilter(project: string | undefined, projectFilter: string): boolean {
  if (!projectFilter) return true;
  if (!project) return false;
  if (projectFilter.startsWith('hub:')) return project.startsWith(`${projectFilter.slice(4)}/`);
  return project === projectFilter;
}

function countExpected(
  tasks: readonly TaskRun[],
  agentsReply: AgentsReply,
  range: 'today' | '7d' | '30d',
  projectFilter: string,
  now: number,
) {
  const { from, to } = expectedRangeBounds(range, now);
  const scoped = tasks.filter(task => task.at >= from && task.at <= to && matchProjectFilter(task.project, projectFilter));
  const open = tasks.filter(task => (task.state === 'running' || task.state === 'waiting') && matchProjectFilter(task.project, projectFilter));
  const upcoming = Object.values(agentsReply.timers ?? {})
    .filter(entry => entry.on)
    .flatMap(entry => entry.timers)
    .filter(timer => !timer.paused && timer.next !== undefined && matchProjectFilter(timer.project, projectFilter));
  const done = scoped.filter(task => task.state === 'done').length;
  const failed = scoped.filter(task => task.state === 'failed').length;
  const returned = scoped.reduce((sum, task) => sum + (task.returned ?? 0), 0);
  const byDef = new Map<string, { runs: number; done: number }>();
  for (const task of scoped) {
    const row = byDef.get(task.def) ?? { runs: 0, done: 0 };
    row.runs++;
    if (task.state === 'done') row.done++;
    byDef.set(task.def, row);
  }
  return { total: scoped.length, done, failed, returned, comingCount: open.length + Math.min(5, upcoming.length), byDef };
}

async function openTasksPage(page: Page) {
  const { fixture, agentsReply } = buildTasksOverlay(FIXED_NOW);
  await page.clock.setFixedTime(FIXED_NOW);
  expect((await page.request.post('/__fixture/reset', {
    data: {
      workspaces: { cells, list: workspaces },
      clientState: { dashboardTab: 'tasks', dashboardRange: '7d' },
      agents: agentsReply.agents,
      agentTimers: agentsReply.timers,
      sessions: [
        { id: 's-rel-now', harness: 'claude', name: '发版检查', cwd: '/fixture/shop' },
        { id: 's-deps-wait', harness: 'pi', name: '依赖巡检', cwd: '/fixture/shop' },
      ],
    },
  })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await routeDashboardFixture(page, fixture);
  await page.goto('/');
  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();
  await expect(board(page)).toBeVisible();
  await expect(nav(page).getByRole('button', { name: /^任务/ })).toHaveAttribute('aria-current', 'page');
  return { fixture, agentsReply };
}

test.use({ viewport: { width: 1440, height: 900 } });

test('tasks page shows timer next run, 14 recent ticks, skip note, ranked failure reasons without rework, separate rework card, and unkept marks', async ({ page }) => {
  await openTasksPage(page);

  const cards = board(page).locator('section.tile');
  await expect(cards).toHaveCount(6);
  await expect(cards.nth(0).locator('header h2')).toHaveText('每天运行次数');
  await expect(cards.nth(1).locator('header h2')).toHaveText('运行中和接下来');
  await expect(cards.nth(2).locator('header h2')).toHaveText('工作流和定时器');
  await expect(cards.nth(3).locator('header h2')).toHaveText('失败原因');
  await expect(cards.nth(4).locator('header h2')).toHaveText('已退回');
  await expect(cards.nth(5).locator('header h2')).toHaveText('最近的运行');

  const comingCard = cards.nth(1);
  await expect(comingCard).toContainText('待答复');

  const defsCard = cards.nth(2);
  const dutyRow = defsCard.getByRole('button', { name: /值班汇总/ });
  const expectedDutyNext = expectedZonedDayMinute(FIXED_NOW + 18 * HOUR, 'Asia/Shanghai', FIXED_NOW);
  await expect(dutyRow).toContainText('每天 08:30');
  await expect(dutyRow).toContainText('跳过了：上一次还没跑完');
  await expect(dutyRow).toContainText(expectedDutyNext);
  await expect(dutyRow.locator('.dash-ticks i')).toHaveCount(14);
  await expect(defsCard.getByRole('button', { name: /慢查询巡检/ })).toContainText('每隔 4 小时');

  const whyCard = cards.nth(3);
  await expect(whyCard).not.toContainText('已退回');
  const reasonNames = await whyCard.locator('.tasks-why > div:first-child .dash-rank-name').allTextContents();
  expect(reasonNames).toHaveLength(5);
  expect(reasonNames[0]).toBe('限流');
  const reasonCounts = (await whyCard.locator('.tasks-why > div:first-child .dash-rank-row b').allTextContents()).map(Number);
  expect(reasonCounts[0]).toBe(3);
  for (let i = 1; i < reasonCounts.length; i++) {
    expect(reasonCounts[i]!).toBeLessThanOrEqual(reasonCounts[i - 1]!);
  }

  const reworkCard = cards.nth(4);
  await expect(reworkCard).toContainText('夜间回归');
  await expect(reworkCard).toContainText('活动页检查');
  await expect(reworkCard.locator('header small')).toContainText('共 3 次');

  const runsCard = cards.nth(5);
  const depsWaitRow = runsCard.locator('.tasks-table-row', { hasText: '依赖巡检' }).first();
  await expect(depsWaitRow.locator('.state')).toHaveText('待答复');
  await expect(depsWaitRow.locator('> span').last()).toHaveText(/今天 \d{2}:\d{2}/);
  await runsCard.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(runsCard).toContainText('已中断');
  await expect(runsCard.locator('.tasks-table-row', { hasText: '慢查询巡检' }).filter({ hasText: '已中断' })).toContainText('无记录');

  await rangeGroup(page).getByRole('button', { name: '30 天', exact: true }).click();
  await cards.nth(0).getByRole('button', { name: '看表格' }).click();
  await expect(cards.nth(0).locator('.dash-twin')).toContainText('无记录');
});

test('changing time range, whole AIHub, and single project updates every count on the tasks page to match independent fixture calculations', async ({ page }) => {
  const { fixture, agentsReply } = await openTasksPage(page);

  const assertCounts = async (range: 'today' | '7d' | '30d', project: string) => {
    const expected = countExpected(fixture.tasks, agentsReply, range, project, FIXED_NOW);
    const trendCard = board(page).locator('section.tile').nth(0);
    const comingCard = board(page).locator('section.tile').nth(1);
    const whyCard = board(page).locator('section.tile').nth(3);
    const reworkCard = board(page).locator('section.tile').nth(4);
    const runsCard = board(page).locator('section.tile').nth(5);

    await expect(trendCard.locator('header h2')).toHaveText(range === 'today' ? '每小时运行次数' : '每天运行次数');
    await expect(trendCard.locator('header small')).toContainText(`共 ${expected.total} 次，已完成 ${expected.done} 次`);
    await expect(comingCard.locator('.tasks-coming li')).toHaveCount(expected.comingCount);
    await expect(runsCard.locator('header small')).toHaveText(`${expected.total} 次`);
    if (expected.failed > 0) {
      await expect(whyCard.locator('header small')).toContainText(`出错 ${expected.failed} 次`);
    } else {
      await expect(whyCard).toContainText('这段时间没有失败记录。');
    }
    if (expected.returned > 0) {
      await expect(reworkCard.locator('header small')).toContainText(`共 ${expected.returned} 次`);
    } else {
      await expect(reworkCard).toContainText('这段时间没有退回记录。');
    }
    if (range !== '30d') {
      await trendCard.getByRole('button', { name: '看表格' }).click();
      await expect(trendCard.locator('.dash-twin thead th')).toHaveText(['时间', '已完成', '失败', '还没结束', '已停止', '已中断']);
      const cells = await trendCard.locator('.dash-twin tbody td:not(:first-child)').allTextContents();
      const seriesSum = cells.reduce((sum, text) => sum + Number(text), 0);
      expect(seriesSum).toBe(expected.total);
      await trendCard.getByRole('button', { name: '看图' }).click();
    }
  };

  await assertCounts('7d', '');

  await rangeGroup(page).getByRole('button', { name: '30 天', exact: true }).click();
  await assertCounts('30d', '');

  await rangeGroup(page).getByRole('button', { name: '今天', exact: true }).click();
  await assertCounts('today', '');

  await rangeGroup(page).getByRole('button', { name: '7 天', exact: true }).click();
  await projectSelect(page).selectOption('hub:team');
  await assertCounts('7d', 'hub:team');

  await projectSelect(page).selectOption('team/运维脚本');
  await assertCounts('7d', 'team/运维脚本');
  const expectedOps = countExpected(fixture.tasks, agentsReply, '7d', 'team/运维脚本', FIXED_NOW);
  const dutyExpected = expectedOps.byDef.get('duty')!;
  const dutyRow = board(page).locator('section.tile').nth(2).getByRole('button', { name: /值班汇总/ });
  await expect(dutyRow.locator('> span').nth(3)).toHaveText(`${dutyExpected.done} / ${dutyExpected.runs}`);

  await projectSelect(page).selectOption('out/活动页');
  await assertCounts('7d', 'out/活动页');
});

test('filtering runs by task definition or failure reason and opening the drawer or session works as expected', async ({ page }) => {
  await openTasksPage(page);

  const defsCard = board(page).locator('section.tile').nth(2);
  const whyCard = board(page).locator('section.tile').nth(3);
  const reworkCard = board(page).locator('section.tile').nth(4);
  const runsCard = board(page).locator('section.tile').nth(5);

  await defsCard.getByRole('button', { name: /值班汇总/ }).click();
  await expect(runsCard.locator('.picked', { hasText: '值班汇总' })).toBeVisible();
  await expect(runsCard.locator('header small')).toHaveText('6 次');
  await runsCard.locator('.picked button[aria-label="清除筛选"]').click();
  await expect(runsCard.locator('.picked')).toHaveCount(0);

  await whyCard.locator('.tasks-why > div:first-child').getByRole('button', { name: /限流/ }).click();
  await expect(runsCard.locator('.picked', { hasText: '限流' })).toBeVisible();
  await expect(runsCard.locator('header small')).toHaveText('3 次');
  await runsCard.locator('.picked button[aria-label="清除筛选"]').click();
  await expect(runsCard.locator('.picked')).toHaveCount(0);

  await reworkCard.getByRole('button', { name: /夜间回归/ }).click();
  const drawer = page.getByRole('dialog', { name: '夜间回归 · 已退回', exact: true });
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText('夜间回归');
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);

  const trendCard = board(page).locator('section.tile').nth(0);
  await trendCard.locator('svg .zone[data-clickable="true"]').last().click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await runsCard.getByRole('button', { name: /发版检查/ }).first().click();
  await expect(board(page)).toHaveCount(0);
});

test('renders cleanly across light, dark, and 390px phone layouts without horizontal overflow', async ({ page, browser }) => {
  const shotsDir = process.env.TASKS_SHOTS_DIR;
  if (shotsDir) mkdirSync(shotsDir, { recursive: true });

  await openTasksPage(page);
  await expect(board(page).locator('section.tile')).toHaveCount(6);
  await expect(board(page).locator('section.tile').nth(2).getByRole('button', { name: /值班汇总/ })).toContainText('每天 08:30');

  if (shotsDir) {
    const height = await page.evaluate(() => {
      const sc = document.querySelector<HTMLElement>('.board-scroll');
      const grid = document.querySelector<HTMLElement>('.board-grid');
      return Math.ceil(Math.max(900, (grid?.scrollHeight ?? 900) + (sc ? sc.getBoundingClientRect().top : 100) + 24));
    });
    await page.setViewportSize({ width: 1440, height });
    await page.screenshot({ path: join(shotsDir, 'tasks-1440-light.png') });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await page.screenshot({ path: join(shotsDir, 'tasks-1440-dark.png') });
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
    const { fixture, agentsReply } = buildTasksOverlay(FIXED_NOW);
    await phonePage.clock.setFixedTime(FIXED_NOW);
    expect((await phonePage.request.post('/__fixture/reset', {
      data: {
        workspaces: { cells, list: workspaces },
        clientState: { dashboardTab: 'tasks', dashboardRange: '7d' },
        agents: agentsReply.agents,
        agentTimers: agentsReply.timers,
      },
    })).ok()).toBe(true);
    expect((await phonePage.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
    await routeDashboardFixture(phonePage, fixture);
    await phonePage.goto('/');
    await phonePage.getByRole('button', { name: /^会话导航/ }).click();
    await rail(phonePage).getByRole('button', { name: '大盘', exact: true }).click();
    await expect(board(phonePage)).toHaveAttribute('data-phone', 'true');
    await expect(board(phonePage).locator('section.tile').nth(2).getByRole('button', { name: /值班汇总/ })).toContainText('每天 08:30');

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
      await phonePage.screenshot({ path: join(shotsDir, 'tasks-390-light.png') });
    }
  } finally {
    await phoneContext.close();
  }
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
      import { Tasks } from '../../../packages/ui/src/workitem/dashboard/pages/Tasks.tsx';

      function Harness() {
        const init = window.__tasksInit;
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
                <span data-testid="clears">{clears}</span>
                <span data-testid="focus-val">{focus ?? ''}</span>
              </div>
              <div className="board-scroll">
                <div className="board-grid">
                  <Tasks
                    filter={init.filter}
                    now={init.now}
                    phone={false}
                    hubs={init.hubs}
                    reads={{
                      runs: { reading: false, refresh: () => {} },
                      agentRuns: { reading: false, refresh: () => {} },
                      turns: { reading: false, refresh: () => {} },
                      quota: { reading: false, refresh: () => {} },
                      tasks: { value: init.tasks, reading: false, refresh: () => {} },
                      links: { reading: false, refresh: () => {} },
                      work: { reading: false, refresh: () => {} },
                      team: { reading: false, refresh: () => {} },
                      usage: { reading: false, refresh: () => {} },
                      tickets: [],
                    }}
                    readAgents={() => Promise.resolve(init.agents)}
                    onClearAgent={() => {}}
                    focus={focus}
                    onClearFocus={onClearFocus}
                    onNavigate={() => {}}
                    onOpenDrawer={() => {}}
                    onOpenSession={() => {}}
                    onWrite={() => {}}
                    openSettings={() => {}}
                    renderSessionMark={() => null}
                    renderQuotaMeters={() => null}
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
  '../../packages/ui/src/workitem/dashboard/parts/parts.css',
  '../../packages/ui/src/workitem/dashboard/pages/tasks.css',
].map(file => readFileSync(resolve(file), 'utf8')).join('\n');

test('incoming focus filters runs to that task, scrolls to the runs card, and calls onClearFocus when cleared', async ({ page }) => {
  const { fixture, agentsReply } = buildTasksOverlay(FIXED_NOW);
  const { from, to } = expectedRangeBounds('7d', FIXED_NOW);
  const tasksReply = dashboardTasksReply(fixture, { from, to });
  const init = {
    now: FIXED_NOW,
    focus: 'duty',
    filter: { range: '7d', from, to, before: from - 7 * DAY, beforeTo: to - 7 * DAY, project: '', scope: 'mine' },
    hubs: fixture.hubs.map(h => ({ profile: h.id, name: h.name, builtin: Boolean(h.builtin), projects: h.projects })),
    tasks: tasksReply,
    agents: agentsReply,
  };

  await page.setContent(`<!doctype html><html><head><style>${focusHarnessCss}</style></head><body><div id="root"></div></body></html>`);
  await page.evaluate(data => { (window as unknown as Record<string, unknown>).__tasksInit = data; }, init);
  await page.addScriptTag({ content: focusHarness });

  const runsCard = page.locator('section.tile[aria-label="最近的运行"]');
  const expectedDuty = fixture.tasks.filter(task => task.at >= from && task.at <= to && task.def === 'duty').length;
  const expectedAll = fixture.tasks.filter(task => task.at >= from && task.at <= to).length;
  await expect(runsCard.locator('.picked', { hasText: '值班汇总' })).toBeVisible();
  await expect(runsCard.locator('header small')).toHaveText(`${expectedDuty} 次`);
  await expect(page.getByTestId('clears')).toHaveText('0');
  await expect.poll(() => page.locator('.board-scroll').evaluate(el => el.scrollTop)).toBeGreaterThan(0);

  await runsCard.locator('.picked button[aria-label="清除筛选"]').click();
  await expect(runsCard.locator('.picked')).toHaveCount(0);
  await expect(runsCard.locator('header small')).toHaveText(`${expectedAll} 次`);
  await expect(page.getByTestId('clears')).toHaveText('1');
  await expect(page.getByTestId('focus-val')).toHaveText('');
});
