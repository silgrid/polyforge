// carries: packages/ui/src/kit/work-ref.ts, packages/ui/src/workitem/find/index.ts, packages/ui/src/workitem/WorkItemsView.tsx, packages/ui/src/workitem/dashboard/ItemDetail.tsx, packages/ui/src/execution/RunPane.tsx, packages/ui/src/execution/RunFlyout.tsx, packages/ui/src/messaging/TeamMessages.tsx, packages/ui/src/messaging/AgentRounds.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/test/twin-world.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { dashState, routeDashboard } from './aihub-dashboard-fixture.ts';
import { pane, toQueue, toRunning } from './run-world.ts';
import { openTwins, showSession, showTool } from './twin-world.ts';

test.use({ viewport: { width: 1440, height: 900 } });

const heading = (page: Page) => page.locator('.work-detail h2').first();
const notice = (page: Page) => page.locator('.work-notice');
const team = (page: Page) => page.getByRole('complementary', { name: '团队消息', exact: true });
const said = (page: Page, ref: string) => page.locator('.conversation-pane:visible').getByRole('button', { name: ref, exact: true });
const card = (page: Page, name: RegExp) => pane(page).getByRole('button', { name });

async function opened(page: Page, hub: 'team' | 'lab') {
  await expect(heading(page)).toHaveText(hub === 'lab' ? '#12 试一种新的推荐排序' : '#12 结算页加「稍后付款」');
  await expect(page.locator('.work-detail dl div').filter({ hasText: /^AIHub/ }).locator('dd')).toHaveText(hub);
  await expect(notice(page)).toHaveCount(0);
}

async function routeMessages(page: Page, { profile = 'lab', wi = 'wi_l12', slug = 'shop#12', said: text = '帮忙看下 shop#12' } = {}) {
  const at = '2026-12-29T10:00:00Z', from = { mine: false, person: '何澄', agent: 'session', name: '排序实验' };
  await page.route(url => url.pathname.startsWith('/api/team-messages'), route => {
    const { pathname, searchParams } = new URL(route.request().url()), lab = searchParams.get('profile') === 'lab';
    if (pathname !== '/api/team-messages') return route.fulfill({ json: { unread: 0, messages: [{ id: 'm1', text, createdAt: at, mine: false }] } });
    return route.fulfill({ json: { owner: 'me', contacts: lab ? [{ id: 'he', name: '何澄' }] : [], projects: [{ name: 'shop', members: [] }],
      conversations: lab ? [{ id: 'c1', kind: 'direct', peer: 'he', name: '何澄', unread: 0 }] : [] } });
  });
  const butler = { mine: true, agent: 'butler', wi, workItem: slug };
  const round = { id: 'conv_1', title: '看下方案', profile, from, to: butler, state: 'answered', lastId: 'l1', lastAt: at };
  const none = { total: 0, rows: [] };
  await page.route(/\/api\/agent-rounds/, route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('conv_1')
    ? { letters: [{ id: 'l1', from, text: `请看 ${slug} 的方案`, at }] }
    : { missing: [], hubs: [{ profile, total: { pending: 0, away: 1, done: 0 } }], groups: { pending: none, away: { total: 1, rows: [round] }, local: none, done: none } } }));
}

test('the ticket that was clicked opens, of its own AIHub', async ({ page }) => {
  const dashboard = dashState({ alsoBound: 'shop' });
  dashboard.rows.running = [{ ...dashboard.rows.running[0]!, id: 'wi_l12', slug: 'shop#12', project: 'shop', goal: '试一种新的推荐排序' }];
  await routeMessages(page);
  await openTwins(page, { clientState: { dashboardAihub: 'lab', dashboardTab: 'active' } });
  await routeDashboard(page, dashboard);
  const home = () => showSession(page, /^商城/, 'Pi 历史');

  await test.step('in a reply: the workspace of the session', async () => {
    await home();
    await said(page, 'shop#12').click();
    await opened(page, 'team');
    await showSession(page, /^实验/, '调推荐排序');
    await said(page, 'shop#12').click();
    await opened(page, 'lab');
  });
  await test.step('a card of the queue, and what a butler asks', async () => {
    await home();
    await showTool(page, '运行态');
    await toQueue(page);
    await card(page, /^shop#12 .*试一种新的推荐排序/).click();
    await opened(page, 'lab');
    await home();
    await toRunning(page);
    await card(page, /^票管家提问/).click();
    await opened(page, 'lab');
  });
  await test.step('a message of the team', async () => {
    await home();
    await showTool(page, '团队消息');
    await team(page).getByRole('group', { name: '数据范围' }).getByRole('button').click();
    await team(page).getByRole('radio', { name: 'lab', exact: true }).click();
    await team(page).getByRole('button', { name: /^何澄/ }).click();
    await team(page).getByRole('button', { name: 'shop#12', exact: true }).click();
    await opened(page, 'lab');
  });
  await test.step('a letter, and 打开工单 above it', async () => {
    const letter = team(page).getByRole('region', { name: '这件事的来往' });
    await home();
    await team(page).getByRole('tab', { name: /^Agent/ }).click();
    await team(page).locator('.team-messages-row').filter({ hasText: '看下方案' }).click();
    await letter.getByRole('button', { name: 'shop#12', exact: true }).last().click();
    await opened(page, 'lab');
    await home();
    await letter.getByRole('button', { name: '打开工单', exact: true }).click();
    await opened(page, 'lab');
  });
  await test.step('the AIHub page', async () => {
    await home();
    await page.locator('#session-navigation').getByRole('button', { name: 'AIHub', exact: true }).click();
    await page.getByRole('row', { name: /#12/ }).getByRole('button').first().click();
    await page.getByRole('button', { name: '在「工单」中打开 ›' }).click();
    await opened(page, 'lab');
  });
  await test.step('while the other AIHub cannot be read', async () => {
    const reads = await openTwins(page, { down: 'team' });
    await home();
    await showTool(page, '运行态');
    await toQueue(page);
    await card(page, /^shop#12 .*试一种新的推荐排序/).click();
    await opened(page, 'lab');
    expect(reads.filter(read => read.startsWith('team'))).toEqual([]);
  });
});

test('a letter names only the ticket\'s id: with a binding the open 工单 page has not read yet, it still opens in its workspace', async ({ page }) => {
  await routeMessages(page, { said: '帮忙看下 wi_l12' });
  let bound = false, stale = 0;
  await page.route(/\/api\/workspaces$/, async route => {
    const index = await (await route.fetch()).json();
    if (!bound) stale++;
    return route.fulfill({ json: bound ? index : { ...index, workspaces: index.workspaces.map((space: { path: string; bindings: object[] }) => space.path === '/fixture/site'
      ? { ...space, bindings: [{ profile: 'lab', projects: ['blog'] }] } : space) } });
  });
  await openTwins(page);
  const before = stale;
  await page.locator('#session-navigation').getByRole('button', { name: '工单入口', exact: true }).click();
  await expect.poll(() => stale).toBeGreaterThan(before);
  bound = true;
  await showTool(page, '团队消息');
  await team(page).getByRole('group', { name: '数据范围' }).getByRole('button').click();
  await team(page).getByRole('radio', { name: 'lab', exact: true }).click();
  await team(page).getByRole('button', { name: /^何澄/ }).click();
  await team(page).getByRole('button', { name: 'wi_l12', exact: true }).click();
  await opened(page, 'lab');
});

test('a task opens in its own workspace', async ({ page }) => {
  await openTwins(page);
  await showSession(page, /^商城/, 'Pi 历史');
  await showTool(page, '运行态');
  await toRunning(page);
  await card(page, /跑一次推荐对比/).click();
  await page.getByRole('button', { name: '在任务页查看' }).click();
  await expect(heading(page)).toHaveText('跑一次推荐对比');
  await expect(page.getByRole('main', { name: '工作', exact: true }).getByRole('group', { name: '数据范围' })).toContainText('实验');
});

test('a number two AIHubs know is asked about, one that a single AIHub knows is not', async ({ page }) => {
  await openTwins(page);
  await showSession(page, /elsewhere/, '随便问问');
  await said(page, 'shop#12').click();
  await expect(notice(page).getByRole('alert')).toHaveText('有 2 个 AIHub 都有项目 shop，打开哪一个的 shop#12？');
  await expect(notice(page).getByRole('button')).toHaveText(['team', 'lab']);
  await notice(page).getByRole('button', { name: 'lab' }).click();
  await opened(page, 'lab');
  await showSession(page, /elsewhere/, '随便问问');
  await said(page, 'blog#3').click();
  await expect(heading(page)).toHaveText('#3 文章页显示阅读时长');
  await expect(notice(page)).toHaveCount(0);
});

test('a ticket of a disabled workspace says so', async ({ page }) => {
  await routeMessages(page, { profile: 'team', wi: 'wi_o1', slug: 'legacy#1' });
  await openTwins(page);
  await showTool(page, '运行态');
  await toQueue(page);
  await card(page, /^legacy#1 /).click();
  await expect(notice(page).getByRole('alert')).toHaveText('工单 legacy#1 在已停用的工作空间「旧后台」里。先到「设置 › 工作空间」启用它，再打开。');
  await showSession(page, /^商城/, 'Pi 历史');
  await showTool(page, '团队消息');
  await team(page).getByRole('tab', { name: /^Agent/ }).click();
  await team(page).locator('.team-messages-row').filter({ hasText: '看下方案' }).click();
  await team(page).getByRole('button', { name: '打开工单', exact: true }).click();
  await expect(notice(page).getByRole('alert')).toHaveText('工单 legacy#1 在已停用的工作空间「旧后台」里。先到「设置 › 工作空间」启用它，再打开。');
});

test('a ticket chosen in the list while a number is still being read keeps its place', async ({ page }) => {
  await openTwins(page);
  await showSession(page, /^实验/, '调推荐排序');
  const answer = page.locator('.conversation-pane:visible');
  await answer.getByRole('button', { name: 'shop#12', exact: true }).click();
  await opened(page, 'lab');
  await showSession(page, /^实验/, '调推荐排序');
  const slow = Promise.withResolvers<void>();
  let asked = 0;
  await page.route(/\/api\/polyforge\/work-items\/blog%233\?/, async route => { asked++; await slow.promise; await route.fallback(); });
  await answer.getByRole('button', { name: 'blog#3', exact: true }).click();
  await expect.poll(() => asked).toBe(1);
  await page.locator('.work-list [data-id="wi_l12"]').click();
  await opened(page, 'lab');
  slow.resolve();
  await page.waitForTimeout(500);
  await opened(page, 'lab');
});
