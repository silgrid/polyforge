// carries: packages/ui/src/workitem/dashboard/*, packages/contract/src/contract/agent-directory.ts, packages/contract/src/agent-name.ts, packages/ui/src/kit/Pager.tsx, packages/ui/src/kit/pager.css, packages/ui/src/kit/page-range.ts, packages/ui/src/kit/client-state.ts, packages/ui/src/session/SessionPickPopover.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/session-chooser.tsx, apps/desktop/src/renderer/useDesktop.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { agentRows, dashState, routeDashboard } from './aihub-dashboard-fixture.ts';
import type { DashState } from './aihub-dashboard-fixture.ts';
import { hide } from './page-requests.ts';

const cells = [{ profile: 'default', state: 'serving', configHash: 'sha-1', builtin: 'unknown' }, { profile: 'team', state: 'serving', configHash: 'sha-2' }];
const spaces = [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'team', projects: ['polyforge', 'web'] }] },
  { path: '/fixture/alone', name: 'alone', bindings: [] }];

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const dash = (page: Page) => page.getByRole('main', { name: 'AIHub', exact: true });
const tab = (page: Page, name: string) => dash(page).getByRole('navigation', { name: 'AIHub 子页' }).getByRole('button', { name, exact: true });
const table = (page: Page) => dash(page).getByRole('table', { name: 'Agent 名单' });
const rows = (page: Page) => table(page).locator('tbody tr:not(.dash-group)');
const row = (page: Page, name: string) => rows(page).filter({ has: page.getByRole('cell', { name, exact: true }) });
const heads = (page: Page) => table(page).locator('.dash-group');
const range = (page: Page, name: RegExp) => dash(page).getByRole('group', { name: '范围' }).getByRole('button', { name });
const grouping = (page: Page) => dash(page).getByRole('combobox', { name: '分组' });
const project = (page: Page) => dash(page).getByRole('combobox', { name: '项目' });
const pager = (page: Page) => dash(page).locator('.pf-pager');
async function expectNumbers(page: Page, active: string, butlers: string, hosts: string) {
  for (const [name, value] of [['近 1 小时活跃', active], ['在跑的票管家', butlers], ['有 Agent 的主机', hosts]] as const) {
    await expect(dash(page).getByRole('region', { name, exact: true }).locator('.dash-metric-value'), name).toHaveText(value);
  }
}

async function openAgents(page: Page, state: Partial<DashState> = {}, aihub = 'team') {
  expect((await page.request.post('/__fixture/reset', { data: { workspaces: { cells, list: spaces },
    sessions: [{ id: 'alone', name: '没绑的会话', cwd: '/fixture/alone' }], clientState: { dashboardAihub: aihub, dashboardTab: 'agents' } } })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  const requests = await routeDashboard(page, dashState(state));
  await page.goto('/');
  await rail(page).getByRole('button', { name: 'AIHub', exact: true }).click();
  await expect(tab(page, 'Agent')).toHaveAttribute('aria-current', 'page');
  return () => requests.filter(call => call.path === '/api/dashboard/agents');
}

test.use({ viewport: { width: 1440, height: 1000 } });

test('Agent: the last 24 hours and every running butler, or all; three numbers of the same list, grouped, by project, 25 a page', async ({ page }) => {
  const reads = await openAgents(page);
  await expect(range(page, /^近 24 小时/)).toHaveAttribute('aria-pressed', 'true');
  await expectNumbers(page, '4', '2', '3');
  await expect(dash(page).getByRole('region', { name: '在跑的票管家' })).toContainText('停着等人的也算；别人的只算公开的');
  await expect(grouping(page)).toHaveValue('machine');
  await expect(heads(page)).toHaveText(['主机：我的 dev-1 · 3 个', '主机：王 · wang-mac · 13 个', '主机：周 · zhou-box · 11 个']);
  await expect(rows(page)).toHaveCount(25);
  await expect(pager(page)).toContainText('第 1–25 条，共 27 条');
  await expect(table(page).getByRole('columnheader')).toHaveText(['Agent', '项目', '主机', 'harness · 模型', '状态', '写信']);
  await expect(row(page, 'Claude 历史').getByRole('cell').nth(4)).toHaveText('在忙，已 12 分钟');
  await expect(row(page, '#286 的票管家').getByRole('cell')).toHaveText(['#286 的票管家', 'polyforge', '我的 dev-1', '—', '在等主人确认，已 4 分钟', '写信']);
  await expect(row(page, '#12 的票管家').getByRole('cell')).toHaveText(['#12 的票管家', 'web', '王 · wang-mac', '—', '在忙', '写信']);
  await expect(row(page, '未命名会话').getByRole('cell')).toHaveText(['未命名会话', 'web', '王 · wang-mac', 'Claude Code · claude-opus-5-5', '主机失联，已 18 分钟', '写信']);
  await expect(row(page, '帮我看看昨晚的构建为什么红了').getByRole('cell')).toHaveText(
    ['帮我看看昨晚的构建为什么红了', 'polyforge、web', '我的 dev-1', 'Pi · glm-5.3', '30分钟前', '写信']);
  await pager(page).getByRole('button', { name: '下一页' }).click();
  await expect(rows(page)).toHaveCount(2);
  await expect(heads(page)).toHaveText(['主机：周 · zhou-box · 11 个']);
  await expect(pager(page)).toContainText('第 26–27 条，共 27 条');

  await grouping(page).selectOption({ label: '不分组' });
  await expect(heads(page)).toHaveCount(0);
  await expect(rows(page).first()).toContainText('Claude 历史');
  await expect(rows(page).nth(1)).toContainText('#12 的票管家');
  await expect(row(page, '两天前的会话')).toHaveCount(0);
  await range(page, /^全部/).click();
  await expect(pager(page)).toContainText('第 1–25 条，共 28 条');
  await expectNumbers(page, '4', '2', '4');
  await pager(page).getByRole('button', { name: '下一页' }).click();
  await expect(row(page, '两天前的会话')).toHaveCount(1);
  await grouping(page).selectOption({ label: '按人分组' });
  await expect(heads(page)).toHaveText(['人：我 · 4 个', '人：王 · 13 个', '人：周 · 11 个']);

  await project(page).selectOption('web');
  await expect(heads(page)).toHaveText(['人：王 · 6 个', '人：我 · 1 个', '人：周 · 4 个']);
  await expect(rows(page)).toHaveCount(11);
  await expectNumbers(page, '3', '1', '3');
  expect(new Set(reads().map(call => JSON.stringify(call.params)))).toEqual(new Set(['{"profile":"team"}']));
});

test('Agent: a list that gets shorter while its last page is open shows the new last page', async ({ page }) => {
  const agents = agentRows();
  await openAgents(page, { agents });
  await pager(page).getByRole('button', { name: '下一页' }).click();
  await expect(rows(page)).toHaveCount(2);
  agents.splice(4, 5);
  await dash(page).getByRole('button', { name: '刷新' }).click();
  await expect(rows(page)).toHaveCount(22);
  await expect(pager(page)).toContainText('第 1–22 条，共 22 条');
});

test('Agent: past what one read holds the numbers are open and the page says so', async ({ page }) => {
  await openAgents(page, { agentsCapped: true });
  await expectNumbers(page, '4', '2+', '3+');
  await expect(range(page, /^近 24 小时/)).toHaveText('近 24 小时 27');
  await expect(range(page, /^全部/)).toHaveText('全部 28+');
  await expect(dash(page).getByText('只读了最近活动的 1000 个，「全部」和这两个数可能不全。')).toBeVisible();
});

test('Agent: nobody in 24 hours, nobody in a project, nobody at all, and the built-in AIHub', async ({ page }) => {
  const old = agentRows().slice(-1);
  await openAgents(page, { agents: old });
  await expect(dash(page).getByText('近 24 小时没有活跃的 agent。')).toBeVisible();
  await expectNumbers(page, '0', '0', '0');
  await dash(page).getByRole('button', { name: '看全部', exact: true }).click();
  await expect(row(page, '两天前的会话')).toHaveCount(1);
  await project(page).selectOption('web');
  await expect(dash(page).getByText('这个项目里没有 agent。', { exact: true })).toBeVisible();

  await openAgents(page, { agents: [] });
  await expect(dash(page).getByText('这个 AIHub 上还没有 agent。会话的工作空间绑上它的项目后，会出现在这里。', { exact: true })).toBeVisible();

  const reads = await openAgents(page, {}, 'default');
  await expect(dash(page).locator('.dash-page')).toHaveText('内置 AIHub 只有这台主机在用，不登记会话。');
  expect(reads()).toEqual([]);
});

test('Agent: no lens, still there after a reload; read once a minute, not while hidden, and at once by 刷新', async ({ page }) => {
  await page.clock.install();
  const reads = await openAgents(page, {}, 'team');
  const lens = dash(page).getByRole('group', { name: '视角' });
  await expect(rows(page)).toHaveCount(25);
  await expect(lens).toHaveCount(0);
  await tab(page, '执行池').click();
  await expect(lens).toBeVisible();
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/client-state' && response.request().method() === 'PATCH');
  await tab(page, 'Agent').click();
  await saved;
  await expect(rows(page)).toHaveCount(25);
  await page.reload();
  await rail(page).getByRole('button', { name: 'AIHub', exact: true }).click();
  await expect(tab(page, 'Agent')).toHaveAttribute('aria-current', 'page');
  await expect(rows(page)).toHaveCount(25);

  const refresh = dash(page).getByRole('button', { name: '刷新' });
  await expect(refresh).toBeEnabled();
  let before = reads().length;
  await page.clock.fastForward('00:50');
  await expect(refresh).toBeEnabled();
  expect(reads().length).toBe(before);
  await page.clock.fastForward('00:11');
  await expect.poll(() => reads().length).toBe(before + 1);
  await expect(refresh).toBeEnabled();
  await refresh.click();
  await expect.poll(() => reads().length).toBe(before + 2);
  await expect(refresh).toBeEnabled();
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
    pane(page).getByRole('button', { name: '发送', exact: true }).click()]);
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

  await rail(page).getByRole('button', { name: 'AIHub', exact: true }).click();
  await write(page, '#12 的票管家').click();
  await chooser(page).getByRole('button', { name: /^Pi 历史/ }).click();
  await expect(chips(page)).toHaveText(['要联系的会话 · 未命名会话（王 · wang-mac）', '要联系的会话 · #12 的票管家（王 · wang-mac）']);
  await expect(box(page)).toHaveValue('先问一下进度');
  expect(await sentBy(page)).toBe(['先问一下进度', '', '［要联系的会话］', line('未命名会话', '王 · wang-mac', 'agent:wang-1@aihub'),
    line('#12 的票管家', '王 · wang-mac', 'butler:wi_w12@aihub')].join('\n'));
});

test('write to an agent from a new session', async ({ page }) => {
  await openAgents(page);
  await write(page, '#12 的票管家').click();
  await chooser(page).getByRole('button', { name: '新建会话', exact: true }).click();
  await expect(chips(page)).toHaveText(['要联系的会话 · #12 的票管家（王 · wang-mac）']);
  await expect(box(page)).toHaveValue('');
  expect(await sentBy(page)).toContain(line('#12 的票管家', '王 · wang-mac', 'butler:wi_w12@aihub'));
});

test('write to a session of this host: it is not offered itself', async ({ page }) => {
  await openAgents(page);
  await write(page, 'Claude 历史').click();
  await expect(chooser(page).getByRole('button', { name: /^Pi 历史/ })).toBeVisible();
  await expect(chooser(page).getByRole('button', { name: /^Claude 历史/ })).toHaveCount(0);
});
