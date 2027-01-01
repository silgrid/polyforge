// carries: packages/ui/src/workitem/dashboard/*, packages/ui/src/workitem/dashboard/pages/*, packages/contract/src/contract/agent-directory.ts, packages/contract/src/agent-name.ts, packages/ui/src/kit/Pager.tsx, packages/ui/src/kit/pager.css, packages/ui/src/kit/page-range.ts, packages/ui/src/kit/client-state.ts, packages/ui/src/session/SessionPickPopover.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/session-chooser.tsx, apps/desktop/src/renderer/useDesktop.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { DashboardAgents } from '@polyforge/contract/host';
import { buildDashboardFixture, routeDashboardFixture } from './dashboard-fixture.ts';
import { hide } from './page-requests.ts';

type Agent = DashboardAgents['agents'][number];

const me = { id: 'usr_lin', displayName: '林' };
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const dev = ['usr_lin', '林', 'dev-1'] as const;
const wang = ['usr_wang', '王', 'wang-mac'] as const;
const zhou = ['usr_zhou', '周', 'zhou-box'] as const;
const topics = ['登录页改版', '订单导出超时', '接口文档补齐', '发布前回归', '图表颜色统一', '慢查询排查'];

const agentRow = (
  address: string,
  name: string,
  minutes: number,
  projects: string[],
  [user_id, user_name, machine_name]: readonly [string, string, string],
  extra: Partial<Agent> = {},
): Agent => ({
  address,
  name,
  projects,
  user_id,
  user_name,
  machine_id: `m-${machine_name}`,
  machine_name,
  harness: 'claude',
  model: 'claude-opus-5-5',
  last_active_at: minutesAgo(minutes),
  ...extra,
});

const agentRows = (): Agent[] => [
  agentRow('agent:seed-claude', 'Claude 历史', 5, ['polyforge'], dev, { state: 'busy', state_since: minutesAgo(12) }),
  agentRow('butler:wi_w12', '', 20, ['web'], wang, { work_item: 'web#12', harness: '', model: '', state: 'busy' }),
  agentRow('agent:lin-2', '帮我看看昨晚的构建为什么红了', 30, ['polyforge', 'web'], dev, { harness: 'pi', model: 'glm-5.3' }),
  agentRow('agent:wang-1', '', 50, ['web'], wang, { state: 'lost', state_since: minutesAgo(18) }),
  ...Array.from({ length: 22 }, (_, index) => agentRow(
    `agent:more-${index}`,
    `${topics[index % topics.length]} ${index + 1}`,
    70 + index * 40,
    [index % 3 ? 'sandbox' : 'web'],
    index % 2 ? zhou : wang,
    index % 4 ? {} : { harness: 'pi', model: 'glm-5.3' },
  )),
  agentRow('butler:wi_286', '', 2 * 24 * 60, ['polyforge'], dev, { work_item: 'polyforge#286', harness: '', model: '', state: 'awaiting', state_since: minutesAgo(4) }),
  agentRow('agent:old', '两天前的会话', 2 * 24 * 60 + 5, ['sandbox'], ['usr_lin', '林', 'old-box']),
];

const cells = [
  { profile: 'default', state: 'serving', configHash: 'sha-1', builtin: 'unknown' },
  { profile: 'team', state: 'serving', configHash: 'sha-2' },
];
const spaces = [
  { path: '/fixture/work', name: 'work', bindings: [{ profile: 'team', projects: ['polyforge', 'web', 'sandbox'] }] },
  { path: '/fixture/alone', name: 'alone', bindings: [] },
];

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const dash = (page: Page) => page.getByRole('main', { name: '大盘', exact: true });
const nav = (page: Page, name: string) => dash(page).getByRole('navigation', { name: '大盘' }).getByRole('button', { name: new RegExp(`^${name}`) });
const table = (page: Page) => dash(page).getByRole('table', { name: 'Agent 名单' });
const rows = (page: Page) => table(page).locator('tbody tr:not(.dash-group)');
const row = (page: Page, name: string) => rows(page).filter({ has: page.getByRole('cell', { name, exact: true }) });
const heads = (page: Page) => table(page).locator('.dash-group');
const range = (page: Page, name: RegExp) => dash(page).getByRole('group', { name: '范围' }).getByRole('button', { name });
const grouping = (page: Page) => dash(page).getByRole('combobox', { name: '分组' });
const project = (page: Page) => dash(page).getByRole('group', { name: '筛选' }).getByRole('combobox', { name: '项目' });
const pager = (page: Page) => dash(page).locator('.pf-pager');

async function expectNumbers(page: Page, active: string, butlers: string, hosts: string) {
  for (const [name, value] of [['近 1 小时活跃', active], ['运行中的启动智能体', butlers], ['有 Agent 的主机', hosts]] as const) {
    await expect(dash(page).getByRole('region', { name, exact: true }).locator('.dash-metric-value'), name).toHaveText(value);
  }
}

async function openAgents(
  page: Page,
  options: { agents?: Agent[]; capped?: true; cellsOverride?: typeof cells } = {},
) {
  const agents = options.agents ?? agentRows();
  const fixture = buildDashboardFixture();
  expect((await page.request.post('/__fixture/reset', {
    data: {
      workspaces: { cells: options.cellsOverride ?? cells, list: spaces },
      sessions: [{ id: 'alone', name: '没绑的会话', cwd: '/fixture/alone' }],
      clientState: { dashboardAihub: 'team', dashboardTab: 'links', dashboardScope: 'team' },
    },
  })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await routeDashboardFixture(page, fixture);
  const reads: { params: Record<string, string> }[] = [];
  await page.route(/\/api\/dashboard\/agents(\?.*)?$/, route => {
    const url = new URL(route.request().url());
    reads.push({ params: Object.fromEntries(url.searchParams) });
    return route.fulfill({
      json: {
        profile: url.searchParams.get('profile') ?? 'team',
        readAt: new Date().toISOString(),
        me: me.id,
        agents,
        ...(options.capped ? { capped: true } : {}),
      } satisfies DashboardAgents,
    });
  });
  await page.goto('/');
  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();
  await expect(nav(page, '协作')).toHaveAttribute('aria-current', 'page');
  return () => reads;
}

test.use({ viewport: { width: 1440, height: 1000 } });

test('Agent: the last 24 hours and every running butler, or all; three numbers of the same list, grouped, by project, 25 a page', async ({ page }) => {
  const reads = await openAgents(page);
  await expect(range(page, /^近 24 小时/)).toHaveAttribute('aria-pressed', 'true');
  await expectNumbers(page, '4', '2', '3');
  await expect(dash(page).getByRole('region', { name: '运行中的启动智能体' })).toContainText('停着待答复的也算；他人的仅算公开的');
  await expect(grouping(page)).toHaveValue('machine');
  await expect(heads(page)).toHaveText(['主机：我的 dev-1 · 3 个', '主机：王 · wang-mac · 13 个', '主机：周 · zhou-box · 11 个']);
  await expect(rows(page)).toHaveCount(25);
  await expect(pager(page)).toContainText('第 1–25 条，共 27 条');
  await expect(table(page).getByRole('columnheader')).toHaveText(['Agent', '项目', '主机', 'harness · 模型', '状态', '写信']);
  await expect(row(page, 'Claude 历史').getByRole('cell').nth(4)).toHaveText('在忙，已 12 分钟');
  await expect(row(page, '#286 的启动智能体').getByRole('cell')).toHaveText(['#286 的启动智能体', 'polyforge', '我的 dev-1', '—', '在等你确认，已 4 分钟', '写信']);
  await expect(row(page, '#12 的启动智能体').getByRole('cell')).toHaveText(['#12 的启动智能体', 'web', '王 · wang-mac', '—', '在忙', '写信']);
  await expect(row(page, '未命名会话').getByRole('cell')).toHaveText(['未命名会话', 'web', '王 · wang-mac', 'Claude Code · claude-opus-5-5', '主机离线，已 18 分钟', '写信']);
  await expect(row(page, '帮我看看昨晚的构建为什么红了').getByRole('cell')).toHaveText(
    ['帮我看看昨晚的构建为什么红了', 'polyforge、web', '我的 dev-1', 'Pi · glm-5.3', '30分钟前', '写信']);
  await pager(page).getByRole('button', { name: '下一页' }).click();
  await expect(rows(page)).toHaveCount(2);
  await expect(heads(page)).toHaveText(['主机：周 · zhou-box · 11 个']);
  await expect(pager(page)).toContainText('第 26–27 条，共 27 条');

  await grouping(page).selectOption({ label: '不分组' });
  await expect(heads(page)).toHaveCount(0);
  await expect(rows(page).first()).toContainText('Claude 历史');
  await expect(rows(page).nth(1)).toContainText('#12 的启动智能体');
  await expect(row(page, '两天前的会话')).toHaveCount(0);
  await range(page, /^全部/).click();
  await expect(pager(page)).toContainText('第 1–25 条，共 28 条');
  await expectNumbers(page, '4', '2', '4');
  await pager(page).getByRole('button', { name: '下一页' }).click();
  await expect(row(page, '两天前的会话')).toHaveCount(1);
  await grouping(page).selectOption({ label: '按人分组' });
  await expect(heads(page)).toHaveText(['人：我 · 4 个', '人：王 · 13 个', '人：周 · 11 个']);

  await project(page).selectOption('team/web');
  await expect(heads(page)).toHaveText(['人：王 · 6 个', '人：我 · 1 个', '人：周 · 4 个']);
  await expect(rows(page)).toHaveCount(11);
  await expectNumbers(page, '3', '1', '3');
  expect(new Set(reads().map(call => JSON.stringify(call.params)))).toEqual(new Set(['{"profile":"team"}']));
});

test('Agent: past what one read holds the numbers are open and the page says so', async ({ page }) => {
  await openAgents(page, { capped: true });
  await expectNumbers(page, '4', '2+', '3+');
  await expect(range(page, /^近 24 小时/)).toHaveText('近 24 小时 27');
  await expect(range(page, /^全部/)).toHaveText('全部 28+');
  await expect(dash(page).getByText('只读了最近活动的 1000 个，「全部」和这两个数可能不全。')).toBeVisible();
});

test('Agent: nobody in 24 hours, nobody in a project, nobody at all, and only the built-in AIHub', async ({ page }) => {
  const old = agentRows().slice(-1);
  await openAgents(page, { agents: old });
  await expect(dash(page).getByText('近 24 小时没有活跃的 agent。')).toBeVisible();
  await expectNumbers(page, '0', '0', '0');
  await dash(page).getByRole('button', { name: '看全部', exact: true }).click();
  await expect(row(page, '两天前的会话')).toHaveCount(1);
  await project(page).selectOption('team/web');
  await expect(dash(page).getByText('这个项目里没有 agent。', { exact: true })).toBeVisible();

  await openAgents(page, { agents: [] });
  await expect(dash(page).getByText('这个 AIHub 上还没有 agent。会话的工作空间绑上它的项目后，会出现在这里。', { exact: true })).toBeVisible();

  const reads = await openAgents(page, { cellsOverride: [cells[0]!] });
  await expect(dash(page).getByRole('table', { name: 'Agent 名单' })).toHaveCount(0);
  expect(reads()).toEqual([]);
});

test('Agent: read once a minute, not while hidden, and at once when visible again', async ({ page }) => {
  await page.clock.install();
  const reads = await openAgents(page);
  await expect(rows(page)).toHaveCount(25);
  let before = reads().length;
  await page.clock.fastForward('00:50');
  expect(reads().length).toBe(before);
  await page.clock.fastForward('00:11');
  await expect.poll(() => reads().length).toBe(before + 1);
  before = reads().length;
  await hide(page, true);
  await page.clock.fastForward('05:00');
  await page.waitForTimeout(200);
  expect(reads().length).toBe(before);
  await hide(page, false);
  await expect.poll(() => reads().length).toBe(before + 1);
});

const pane = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const box = (page: Page) => pane(page).getByRole('textbox', { name: '消息', exact: true });
const chips = (page: Page) => pane(page).getByRole('list', { name: '要联系的会话', exact: true }).getByRole('listitem');
const chooser = (page: Page) => page.getByRole('dialog', { name: '用哪个会话写信？', exact: true });
const write = (page: Page, name: string) => dash(page).getByRole('button', { name: `给「${name}」写信`, exact: true });
const line = (name: string, place: string, address: string) =>
  `- ${name}（${place}），地址 ${address}：用 \`pf --profile team msg send --to ${address} --text "要说的话"\` 联系，回信会送到本会话。`;

async function sentBy(page: Page) {
  const [prompt] = await Promise.all([
    page.waitForRequest(request => /\/api\/agent\/[^/]+$/.test(request.url()) && request.postDataJSON()?.type === 'prompt'),
    pane(page).getByRole('button', { name: '发送', exact: true }).click(),
  ]);
  return prompt.postDataJSON().message as string;
}

test('write to a teammate\'s agent: the picked session opens with them @-ed, beside the words and people already there', async ({ page }) => {
  await openAgents(page);
  await write(page, '未命名会话').click();
  await expect(chooser(page).getByText(/^带上/)).toHaveCount(0);
  await expect(chooser(page).getByRole('button', { name: /没绑的会话/ })).toHaveCount(0);
  await expect(chooser(page).getByRole('region', { name: spaces[0]!.name, exact: true }).getByRole('button', { name: /^Pi 历史/ })).toBeVisible();
  await chooser(page).getByRole('textbox', { name: '想说什么', exact: true }).fill('先问一下进度');
  await chooser(page).getByRole('button', { name: /^Pi 历史/ }).click();
  await expect(chooser(page)).toHaveCount(0);
  await expect(chips(page)).toHaveText(['要联系的会话 · 未命名会话（王 · wang-mac）']);
  await expect(box(page)).toHaveValue('先问一下进度');
  await expect(box(page)).toBeFocused();

  await rail(page).getByRole('button', { name: '大盘', exact: true }).click();
  await write(page, '#12 的启动智能体').click();
  await chooser(page).getByRole('button', { name: /^Pi 历史/ }).click();
  await expect(chips(page)).toHaveText(['要联系的会话 · 未命名会话（王 · wang-mac）', '要联系的会话 · #12 的启动智能体（王 · wang-mac）']);
  await expect(box(page)).toHaveValue('先问一下进度');
  expect(await sentBy(page)).toBe(['先问一下进度', '', '［要联系的会话］', line('未命名会话', '王 · wang-mac', 'agent:wang-1@aihub'),
    line('#12 的启动智能体', '王 · wang-mac', 'butler:wi_w12@aihub')].join('\n'));
});

test('write to an agent from a new session', async ({ page }) => {
  await openAgents(page);
  await write(page, '#12 的启动智能体').click();
  await chooser(page).getByRole('button', { name: '新建会话', exact: true }).click();
  await expect(chips(page)).toHaveText(['要联系的会话 · #12 的启动智能体（王 · wang-mac）']);
  await expect(box(page)).toHaveValue('');
  expect(await sentBy(page)).toContain(line('#12 的启动智能体', '王 · wang-mac', 'butler:wi_w12@aihub'));
});

test('write to a session of this host: it is not offered itself', async ({ page }) => {
  await openAgents(page);
  await write(page, 'Claude 历史').click();
  await expect(chooser(page).getByRole('button', { name: /^Pi 历史/ })).toBeVisible();
  await expect(chooser(page).getByRole('button', { name: /^Claude 历史/ })).toHaveCount(0);
});
