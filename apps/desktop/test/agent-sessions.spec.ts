// carries: packages/ui/src/session/AgentSessions.tsx, packages/ui/src/session/SessionRows.tsx, packages/ui/src/session/model/session-groups.ts, packages/ui/src/kit/menu.ts, packages/ui/src/workitem/dashboard/DashboardView.tsx, apps/desktop/src/renderer/pages/SessionNavigation.tsx, apps/desktop/src/renderer/pages/ListedSession.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const minute = 60_000;

test.use({ viewport: { width: 1280, height: 860 } });

test('clicking an agent opens its sessions to the right with 值守, 在跑, 最近 (max 8, old pins do not crowd out recent) and 更多 opens 大盘 with data-agent', async ({ page, request }) => {
  const now = Date.now();
  const watchAgent = { id: 'watch', name: '代审' };
  const doneSessions = Array.from({ length: 9 }, (_, at) => ({
    id: `done-${at + 1}`,
    harness: 'pi',
    name: `历史审查 ${at + 1}`,
    cwd: '/fixture/work',
    startedBy: 'parent-1',
    agent: { ...watchAgent, project: 'team/polyforge' },
    ...(at === 0 ? { pinnedAt: 1 } : {}),
  }));
  const sessions = [
    { id: 'parent-1', harness: 'pi', name: '主会话', cwd: '/fixture/work' },
    { id: 'duty-work', harness: 'claude', name: '长期审代码', cwd: '/fixture/work', agent: watchAgent },
    { id: 'live-run', harness: 'codex', name: '正在审接口', cwd: '/fixture/site', startedBy: 'parent-1', agent: watchAgent, running: true },
    { id: 'live-wait', harness: 'antigravity', name: '等你确认改动', cwd: '/fixture', startedBy: 'parent-1', agent: watchAgent, awaiting: true },
    ...doneSessions,
  ];
  const lastMessageAt: Record<string, number> = {
    'duty-work': now - 60 * minute,
    'live-run': now - 2 * minute,
    'live-wait': now - 5 * minute,
  };
  for (let at = 0; at < 9; at++) lastMessageAt[`done-${at + 1}`] = now - (20 - at) * minute;

  expect((await request.post('/__fixture/reset', {
    data: {
      empty: true,
      backgrounds: [],
      agents: [{ id: 'watch', name: '代审', onDuty: true }],
      workspaces: {
        list: [
          { path: '/fixture/work', name: 'work', bindings: [{ profile: 'team', projects: ['polyforge', 'web'] }] },
          { path: '/fixture/site', name: 'site', bindings: [{ profile: 'team', projects: ['docs'] }] },
        ],
      },
      sessions,
      lastMessageAt,
    },
  })).ok()).toBe(true);

  await signIn(page);
  const agentRow = rail(page).locator('[data-rail-agent="watch"]');
  await expect(agentRow).toBeVisible();
  await expect(agentRow).toContainText('代审');
  await expect(agentRow).toContainText('2 运行中');
  await expect(agentRow.locator('.rail-agent-dot')).toBeVisible();

  await agentRow.click();
  const pop = page.getByRole('dialog', { name: '代审的会话' });
  await expect(pop).toBeVisible();

  const [rowBox, popBox] = await Promise.all([agentRow.boundingBox(), pop.boundingBox()]);
  expect(popBox!.x).toBeGreaterThanOrEqual(rowBox!.x + rowBox!.width);

  const dutyGroup = pop.getByRole('region', { name: '值守', exact: true });
  await expect(dutyGroup.locator('.shell-session-title')).toHaveText(['长期审代码']);
  await expect(dutyGroup.locator('.pf-tag')).toHaveCount(0);
  await expect(dutyGroup.locator('.shell-session-meta')).toContainText('work');
  await expect(dutyGroup.locator('.shell-session-meta')).not.toContainText('polyforge');

  const liveGroup = pop.getByRole('region', { name: '运行中', exact: true });
  await expect(liveGroup.locator('.shell-session-title')).toHaveText(['等你确认改动', '正在审接口']);
  await expect(liveGroup.locator('.shell-session-meta').nth(0)).toContainText('对话');
  await expect(liveGroup.locator('.shell-session-meta').nth(1)).toContainText('site · docs');

  const recentGroup = pop.getByRole('region', { name: '最近', exact: true });
  await expect(recentGroup.locator('.shell-session-title')).toHaveCount(8);
  await expect(recentGroup.locator('.shell-session-title').first()).toHaveText('历史审查 9');
  await expect(recentGroup.locator('.shell-session-title')).not.toContainText(['历史审查 1']);
  await expect(recentGroup.locator('.shell-session-meta').first()).toContainText('work · polyforge');

  const more = pop.getByRole('button', { name: /^更多/ });
  await expect(more).toBeVisible();
  await more.click();
  await expect(pop).toHaveCount(0);
  const dash = page.getByRole('main', { name: '大盘', exact: true });
  await expect(dash).toBeVisible();
  await expect(dash).toHaveAttribute('data-agent', 'watch');
});

test('inside the agent popover, ⋯ menu and rename work, Esc closes one layer at a time, and liaison is excluded from the sidebar', async ({ page, request }) => {
  const now = Date.now();
  expect((await request.post('/__fixture/reset', {
    data: {
      empty: true,
      backgrounds: [],
      agents: [
        { id: 'review', name: '代码审查', builtin: true },
        { id: 'liaison', name: '联络员', builtin: true, onDuty: true, fixed: '固定' },
      ],
      sessions: [
        { id: 'r-1', harness: 'claude', name: '审查会话甲', cwd: '/fixture/work', agent: { id: 'review', name: '代码审查' } },
        { id: 'l-1', harness: 'pi', name: '联络员', cwd: '/fixture', agent: { id: 'liaison', name: '联络员' }, onDuty: true },
      ],
      lastMessageAt: { 'r-1': now - minute, 'l-1': now - 2 * minute },
    },
  })).ok()).toBe(true);

  await signIn(page);
  await expect(rail(page).getByRole('button', { name: /智能体的会话都在这里/ })).toContainText('1');
  await expect(rail(page).locator('[data-rail-agent="liaison"]')).toHaveCount(0);

  const reviewBtn = rail(page).locator('[data-rail-agent="review"]');
  await reviewBtn.click();
  const pop = page.getByRole('dialog', { name: '代码审查的会话' });
  await expect(pop).toBeVisible();

  const item = pop.locator('.shell-session-item').first();
  await item.hover();
  await pop.locator('summary[aria-label="审查会话甲 会话菜单"]').click();
  const menu = pop.getByRole('menu', { name: '审查会话甲 会话菜单' });
  await expect(menu).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(pop).toBeVisible();

  await pop.locator('summary[aria-label="审查会话甲 会话菜单"]').click();
  await menu.getByRole('menuitem', { name: '重命名', exact: true }).click();
  const input = pop.getByRole('textbox', { name: '会话名称' });
  await expect(input).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(input).toHaveCount(0);
  await expect(pop).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(pop).toHaveCount(0);
  await expect(reviewBtn).toBeFocused();

  await reviewBtn.click();
  await expect(pop).toBeVisible();
  await page.mouse.click(900, 400);
  await expect(pop).toHaveCount(0);

  await rail(page).getByRole('button', { name: '筛选会话' }).click();
  await rail(page).getByRole('textbox', { name: '筛选会话' }).fill('联络员');
  await expect(rail(page).getByText('没有匹配的会话')).toBeVisible();
});

test('when only the liaison has a session, 智能体 shows zero count and the empty state', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', {
    data: {
      empty: true,
      backgrounds: [],
      agents: [{ id: 'liaison', name: '联络员', builtin: true, onDuty: true, fixed: '固定' }],
      sessions: [
        { id: 'l-1', harness: 'pi', name: '联络员', cwd: '/fixture', agent: { id: 'liaison', name: '联络员' }, onDuty: true },
      ],
    },
  })).ok()).toBe(true);

  await signIn(page);
  const toggle = rail(page).getByRole('button', { name: /智能体的会话都在这里/ });
  await expect(toggle).toContainText('0');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(rail(page).getByText('还没有智能体的会话。点工作空间的加号就能开一个。')).toBeVisible();
  await expect(rail(page).locator('[data-rail-agent="liaison"]')).toHaveCount(0);
});
