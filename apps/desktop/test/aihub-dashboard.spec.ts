// carries: packages/ui/src/workitem/dashboard/*, packages/contract/src/dashboard.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/kit/client-state.ts, apps/desktop/src/renderer/app-shell.css
// The left rail's AIHub page (design v2 §15 B1–B4, B8, B12; v1 §11 A1, A3, A4, A7, A9; dev.31 FLEET: what runs where from
// the live view): the page against the browser fixture, its /api/dashboard* routes answered by aihub-dashboard-fixture.ts.
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { cursorOf, dashState, routeDashboard, stepRows } from './aihub-dashboard-fixture.ts';
import type { DashRequest, DashState } from './aihub-dashboard-fixture.ts';
import { expectNoArrows } from './scope-picker.ts';

const forbiddenWords = ['工作站', '客户端', '宿主机', 'Cell'];
const settingsCell = (id: string, server: string) => ({ id, name: id, state: 'serving', server, limit: 0, effectiveLimit: 8,
  workspaces: [] });
const settingsRead = { cells: [settingsCell('default', 'https://hub.example.test/'), settingsCell('team', 'https://team.example.test/')],
  canAddCells: true, canWriteCells: true };
const cells = [{ profile: 'default', state: 'serving', configHash: 'sha-1' }, { profile: 'team', state: 'serving', configHash: 'sha-2' }];

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const dash = (page: Page) => page.getByRole('main', { name: 'AIHub', exact: true });
const tabs = (page: Page) => dash(page).getByRole('navigation', { name: 'AIHub 子页' });
const tab = (page: Page, name: string) => tabs(page).getByRole('button', { name, exact: true });
const metric = (page: Page, name: string) => dash(page).getByRole('region', { name, exact: true });
const list = (page: Page) => dash(page).getByRole('table', { name: '执行列表' });
const listRows = (page: Page) => list(page).locator('tbody tr:not(.dash-group)');
const machineCells = (page: Page) => list(page).locator('tbody td[data-label="机器"]');
const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const settingsPage = (page: Page) => settings(page).getByRole('navigation', { name: '设置分类', exact: true }).locator('[aria-current="page"]');
const settingsMenu = (page: Page) => settings(page).getByRole('navigation', { name: '设置分类', exact: true });
/** AIHub's page on a desktop (dev.31 SETLAYOUT): 连接, 项目 and 用户 are its tabs (详情, 项目, 用户). */
const aihubTabShown = (page: Page) => settings(page).getByRole('tablist', { name: 'AIHub 页签', exact: true }).locator('[aria-selected="true"]');
const overviewReads = (requests: DashRequest[]) => requests.filter(call => call.path === '/api/dashboard');

async function openDashboard(page: Page, state: DashState = dashState(), reset: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: { settings: settingsRead, workspaces: { cells }, ...reset } })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  const requests = await routeDashboard(page, state);
  await page.goto('/');
  await rail(page).getByRole('button', { name: 'AIHub', exact: true }).click();
  await expect(dash(page)).toBeVisible();
  return requests;
}

/** B2: nothing on the page writes — no operation button, none named for a change. */
async function expectReadOnly(page: Page) {
  await expect(dash(page).locator('.dash-op')).toHaveCount(0);
  await expect(dash(page).getByRole('button', { name: /保存|删除|添加|新建|编辑|修改|创建|提交/ })).toHaveCount(0);
  const text = await dash(page).innerText();
  for (const word of forbiddenWords) expect(text, word).not.toContain(word);
}

/**
 * The numbers of a later release (UI-COPY): no cell of their own, one
 * small line under their block naming them all — 「v0.4 M1 起提供：A、B」.
 */
async function expectLater(block: Locator, line: string, names: readonly string[]) {
  await expect(block.locator(':scope > .dash-later-line')).toHaveText(line);
  for (const name of names) await expect(block.getByRole('region', { name, exact: true })).toHaveCount(0);
  await expect(block.locator('.dash-later-value')).toHaveCount(0);
}

test.use({ viewport: { width: 1440, height: 1000 } });

test('the rail opens AIHub after 工作流; 运行态势 counts what it can and marks the rest for later, read-only', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const requests = await openDashboard(page);
  // The rail: 工作流, then AIHub (端口 sits at the rail's foot); no bottom-left 「aihub」 link.
  const links = rail(page).locator('.shell-rail-links .shell-button');
  await expect(links).toHaveText(['工单', '记忆', '工作流', 'AIHub']);
  await expect(page.getByRole('link', { name: 'aihub' })).toHaveCount(0);
  // No breadcrumb (R4); the title alone names the page, with no description under it (R2).
  await expect(page.getByRole('navigation', { name: '面包屑' })).toHaveCount(0);
  await expect(dash(page).getByRole('heading', { level: 1 })).toHaveText('AIHub');
  await expect(dash(page).locator('.dash-head p')).toHaveCount(0);
  // R1: the AIHub picker follows the title and says only the AIHub; its field's name is its accessible name. No select
  // of the top bar carries a visible label.
  const hub = dash(page).locator('.dash-head').getByRole('combobox', { name: 'AIHub', exact: true });
  await expect(hub.locator('option')).toHaveText(['default', 'team']);
  await expect(dash(page).locator('.dash-bar').getByText(/^(AIHub|项目)$/)).toHaveCount(0);
  await expect(dash(page).locator('.dash-bar').getByRole('combobox', { name: '项目', exact: true }).locator('option').first()).toHaveText('全部项目');
  await expect(tabs(page).getByRole('button')).toHaveText(['运行态势', '执行', '执行池', '项目', '模型与 harness']);
  await expect(dash(page).getByText('以 林 身份（管理员）')).toBeVisible();
  await expect(dash(page).getByRole('group', { name: '视角' }).getByRole('button', { name: '运维视角' })).toHaveAttribute('aria-pressed', 'true');
  // What dev.30 counts.
  await expect(metric(page, '运行中').locator('.dash-metric-value')).toHaveText('112');
  await expect(metric(page, '排队深度').locator('.dash-metric-value')).toHaveText('37');
  await expect(metric(page, '排队已等待').locator('.dash-metric-value')).toHaveText('p50 39 分钟');
  await expect(metric(page, '排队已等待')).toContainText('p95 2 小时 34 分 · 按进入排队的时间近似');
  await expect(metric(page, '机器失联').locator('.dash-metric-value')).toHaveText('1');
  // From the live view: the slots (an admin's), the rate-limited jobs; no question count (a step asks no one).
  await expect(metric(page, '运行中')).toContainText('已用 / 总槽位 98/126 · 失联机器另持有 28 张');
  await expect(metric(page, '等待答复')).toHaveCount(0);
  await expect(metric(page, '限流中').locator('.dash-metric-value')).toHaveText('6');
  await expect(dash(page)).not.toContainText('dev.31 起提供');
  // What it cannot yet: one line under each block, no cell of its own.
  await expectLater(dash(page).locator('.dash-overview'), 'v0.4 M1 起提供：每小时吞吐、成功率、今日 token、今日成本',
    ['每小时吞吐', '成功率', '今日 token', '今日成本']);
  await expectLater(dash(page).locator('.dash-anomalies'), 'v0.4 M1 起提供：卡住超时、失败（24 小时）', ['卡住超时', '失败（24 小时）']);
  // 需要关注: one row per work item, in the host's order, all its reasons on that one row; 限流中 comes from the live view.
  const attention = dash(page).getByRole('region', { name: /^需要关注/ });
  await expect(attention.getByRole('heading')).toHaveText('需要关注（12）');
  await expect(attention.locator('.dash-row .dash-ref')).toHaveText(['#302', '#700', '#420', '#313', '#701']);
  await expect(attention.locator('li').nth(3).locator('.dash-tag')).toHaveText(['限流中']);
  await expect(attention.locator('li').nth(1).locator('.dash-tag')).toHaveText(['持有机器已失联', '暂停']);
  await expect(attention.getByRole('button', { name: '去答复 ›' })).toHaveCount(0);
  await expect(attention.getByRole('button', { name: '还有 7 张，在「执行」中查看 ›' })).toBeVisible();
  // 项目分布: an unbound project says so, with its jump; a deactivated one is marked.
  const byProject = dash(page).getByRole('region', { name: '项目分布' });
  await expect(byProject.getByRole('row', { name: /^web/ })).toContainText('未绑定');
  await expect(byProject.getByRole('row', { name: /^legacy/ })).toContainText('已停用');
  await expectReadOnly(page);
  await page.screenshot({ path: info.outputPath('aihub-overview.png'), fullPage: true });
  for (const name of ['执行', '执行池', '项目', '模型与 harness']) {
    await tab(page, name).click();
    await expect(tab(page, name)).toHaveAttribute('aria-current', 'page');
    await expect(dash(page).locator('.dash-loading')).toHaveCount(0);
    await expectReadOnly(page);
  }
  expect(requests.length).toBeGreaterThanOrEqual(3);
  expect(requests.every(call => call.method === 'GET')).toBe(true);
  expect(overviewReads(requests).every(call => call.params.profile === 'default' && call.params.lens === 'ops')).toBe(true);
  expect(errors).toEqual([]);
});

test('只看我的: mine only, my queue counted and listed too; the choice is saved', async ({ page }) => {
  const requests = await openDashboard(page);
  const lens = dash(page).getByRole('group', { name: '视角' });
  const saved = page.waitForRequest(request => new URL(request.url()).pathname === '/api/client-state' && request.method() === 'PATCH'
    && JSON.stringify(request.postDataJSON()).includes('dashboardLens'));
  await lens.getByRole('button', { name: '只看我的' }).click();
  expect((await saved).postDataJSON()).toMatchObject({ dashboardLens: 'mine' });
  // R7: what 只看我的 means is the button's description, not a banner under the bar.
  await expect(lens.getByRole('button', { name: '只看我的' })).toHaveAccessibleDescription('我提的、指派给我的、在我的机器上跑的。');
  await expect(dash(page).locator('.dash-banner')).toHaveCount(0);
  await expectLater(dash(page).locator('.dash-overview'), 'v0.4 M1 起提供：我的今日成本、我的失败（24 小时）', ['我的今日成本', '我的失败（24 小时）']);
  await expect(metric(page, '我的运行中').locator('.dash-metric-value')).toHaveText('40');
  // 我的就绪: a real count now (the AIHub filters the queue too), a way into 执行
  await expect(metric(page, '我的就绪').locator('.dash-metric-value')).toHaveText('8');
  await expect(metric(page, '我的就绪').locator('.dash-later-value')).toHaveCount(0);
  await expect(dash(page)).not.toContainText('摘要行不带提单人');
  await expect(dash(page).getByRole('region', { name: /^我的执行/ }).locator('.dash-row')).toHaveCount(8);
  expect(overviewReads(requests).at(-1)?.params.lens).toBe('mine');
  // 执行's queue under 只看我的: my ready work items, listed.
  await metric(page, '我的就绪').locator('.dash-metric-value').click();
  await expect(tab(page, '执行')).toHaveAttribute('aria-current', 'page');
  await expect(dash(page).getByRole('group', { name: '状态' }).getByRole('button', { name: /^就绪/ })).toHaveText('就绪（可执行） 8');
  await expect(listRows(page)).toHaveCount(8);
  await expect(dash(page).locator('.dash-pager span')).toHaveText('第 1–8 条，共 8 条');
  expect(requests.filter(call => call.path === '/api/dashboard/active').at(-1)?.params).toEqual({ profile: 'default', status: 'ready', lens: 'mine' });
  await expect(dash(page)).not.toContainText('dev.31 起提供 · 摘要行');
  await lens.getByRole('button', { name: '运维视角' }).click();
  await expect(listRows(page)).toHaveCount(25);
});

test('a member\'s first visit opens on 只看我的 and shows no stale machines', async ({ page }) => {
  const member = await openDashboard(page, dashState({ admin: false }));
  const lens = dash(page).getByRole('group', { name: '视角' });
  await expect(lens.getByRole('button', { name: '只看我的' })).toHaveAttribute('aria-pressed', 'true');
  await expect(dash(page).getByText('以 林 身份（成员）')).toBeVisible();
  await expect(metric(page, '我的运行中')).toBeVisible();
  expect(overviewReads(member).at(-1)?.params.lens).toBe('mine');
  // A member sees no stale machines.
  await lens.getByRole('button', { name: '运维视角' }).click();
  await expect(metric(page, '机器失联')).toContainText('仅 AIHub 管理员可见');
  await expect(metric(page, '机器失联').locator('.dash-metric-value')).toHaveText('—');
});

test('执行: running read whole and shown 25 a page; the others 25 a page with the cursor passed back as is; filters and grouping', async ({ page }, info) => {
  const requests = await openDashboard(page);
  await tab(page, '执行').click();
  const status = dash(page).getByRole('group', { name: '状态' });
  await expect(status.getByRole('button')).toHaveText(['运行中 112', '暂停 3', '搁置 6', '就绪（可执行） 37']);
  await expect(listRows(page)).toHaveCount(25);
  // R1: each filter says what it is by its own text (「全部机器」…), its field's name only its accessible name.
  const toolbar = dash(page).locator('.dash-toolbar');
  await expect(toolbar.locator('label')).toHaveCount(0);
  for (const [name, all] of [['工作流', '全部工作流'], ['步骤', '全部步骤'], ['harness', '全部 harness'], ['模型', '全部模型'], ['机器', '全部机器'], ['分组', '不分组']]) {
    await expect(toolbar.getByRole('combobox', { name, exact: true }).locator('option').first()).toHaveText(all);
  }
  await expectNoArrows(page);
  // a grouping chosen still says what it does (「按机器分组」, not 「机器」)
  await expect(toolbar.getByRole('combobox', { name: '分组', exact: true }).locator('option')).toHaveText(
    ['不分组', '按项目分组', '按工作流分组', '按机器分组', '按步骤分组', '按 harness 分组', '按模型分组']);
  const pager = dash(page).locator('.dash-pager');
  await expect(pager.locator('span')).toHaveText('第 1–25 条，共 112 条');
  // The longest running first, over all of them; this host's own job (本机) names its step — its live summary's.
  await dash(page).getByRole('combobox', { name: '机器' }).selectOption('本机');
  await expect(listRows(page)).toHaveCount(1);
  await expect(list(page).getByRole('row', { name: /#286/ })).toContainText('审查');
  await expect(list(page).getByRole('row', { name: /#286/ })).toContainText('Claude Code · claude-opus-5-5');
  await dash(page).getByRole('combobox', { name: '机器' }).selectOption('');
  await expect(list(page)).not.toContainText('点开读取');
  await page.screenshot({ path: info.outputPath('aihub-active.png'), fullPage: true });
  // Running is read whole: the pages are the page's own, no cursor goes to the host.
  const active = () => requests.filter(call => call.path === '/api/dashboard/active');
  const reads = active().length;
  await pager.getByRole('button', { name: '下一页' }).click();
  await expect(pager.locator('span')).toHaveText('第 26–50 条，共 112 条');
  await pager.getByRole('button', { name: '下一页' }).click();
  await expect(pager.locator('span')).toHaveText('第 51–75 条，共 112 条');
  await pager.getByRole('button', { name: '上一页' }).click();
  await expect(pager.locator('span')).toHaveText('第 26–50 条，共 112 条');
  expect(active().slice(reads - 1).every(call => call.params.cursor === undefined && call.params.status === 'running')).toBe(true);
  // A workflow: the AIHub filters, from the first page; running still knows its total.
  await dash(page).getByRole('combobox', { name: '工作流' }).selectOption('epic');
  await expect(pager.locator('span')).toHaveText('第 1–25 条，共 37 条');
  expect(active().at(-1)?.params).toEqual({ profile: 'default', status: 'running', bundle: 'epic', lens: 'ops' });
  await expect(list(page).locator('tbody td[data-label="项目 · 工作流"] small')).toHaveText(Array(25).fill('epic'));
  // Grouped by machine over all of them: each group's count is the whole group.
  await dash(page).getByRole('combobox', { name: '分组' }).selectOption('machine');
  await expect(list(page).locator('.dash-group th').first()).toHaveText(/^机器：\S+ · \d+ 张$/);
  await expect(list(page)).not.toContainText('本页');
  await dash(page).getByRole('combobox', { name: '分组' }).selectOption('none');
  // The project in the top bar narrows every read.
  await dash(page).getByRole('combobox', { name: '项目', exact: true }).selectOption('web');
  await expect.poll(() => active().at(-1)?.params.project).toBe('web');
  expect(overviewReads(requests).at(-1)?.params.project).toBe('web');
  await expect(list(page).locator('tbody td[data-label="项目 · 工作流"] > span').filter({ hasNotText: 'web' })).toHaveCount(0);
  await expect(listRows(page)).not.toHaveCount(0);
  // The queue: summary rows, what each waits for, paged at the host with its cursor passed back as is.
  await dash(page).getByRole('combobox', { name: '项目', exact: true }).selectOption('');
  await dash(page).getByRole('combobox', { name: '工作流' }).selectOption('');
  await status.getByRole('button', { name: /^就绪/ }).click();
  await expect(pager.locator('span')).toHaveText('第 1–25 条，共 37 条');
  await pager.getByRole('button', { name: '下一页' }).click();
  await expect(pager.locator('span')).toHaveText('第 26–37 条，共 37 条');
  expect(active().at(-1)?.params).toEqual({ profile: 'default', status: 'ready', lens: 'ops', cursor: cursorOf(25) });
  await pager.getByRole('button', { name: '上一页' }).click();
  await expect(pager.locator('span')).toHaveText('第 1–25 条，共 37 条');
  await expect(list(page).locator('thead th')).toHaveText(['工单', '项目 · 工作流', '等待依赖', '落地锁排位', '已排队（近似）']);
  await expect(list(page).getByRole('row', { name: /#500/ })).toContainText('web#499（运行中）');
  await expect(list(page).getByRole('row', { name: /#501/ })).toContainText('web main 第 2 位');
});

/** The vertical centre of each locator's box, rounded. */
const middles = (locators: Locator[]) => Promise.all(locators.map(locator =>
  locator.evaluate(element => { const { top, height } = element.getBoundingClientRect(); return Math.round(top + height / 2); })));
/** How many lines a block's text takes: its height over its line height. */
const lines = (locator: Locator) => locator.evaluate(element => {
  const style = getComputedStyle(element);
  const height = element.getBoundingClientRect().height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  return Math.round(height / parseFloat(style.lineHeight));
});

// Owner 12-05 (feedback 2): what fits on one row is not spread over two — 执行's statuses with its workflow and grouping,
// 执行池's short values, a member with their role, a detail's 「返回列表」 with its title, a field's name; 现在在跑's note
// sits inside its card's padding.
test('one row where it fits: 执行\'s statuses and filters, 执行池\'s rows, a member\'s role, a detail\'s back and title (owner 12-05)', async ({ page }, info) => {
  await openDashboard(page);
  await tab(page, '执行').click();
  const status = dash(page).getByRole('group', { name: '状态' });
  const combo = (name: string) => dash(page).getByRole('combobox', { name, exact: true });
  await status.getByRole('button', { name: /^就绪/ }).click();
  await expect(listRows(page)).toHaveCount(25);
  // 就绪 (and 暂停, 搁置): the statuses, 工作流 and 分组 on the one row.
  expect(new Set(await middles([status, combo('工作流'), combo('分组')])).size).toBe(1);
  await page.screenshot({ path: info.outputPath('aihub-active-one-row.png') });
  // 运行中 adds four filters: they follow on the same row and wrap only where it runs out.
  await status.getByRole('button', { name: /^运行中/ }).click();
  await expect(combo('步骤')).toBeVisible();
  const [statusRow, workflowRow] = await middles([status, combo('工作流')]);
  expect(workflowRow).toBe(statusRow);
  // 执行池: a machine's short values stay whole, so a row the 槽位 note does not stretch is one line.
  await tab(page, '执行池').click();
  const machines = dash(page).getByRole('table', { name: '机器' });
  for (const label of ['机器', '操作者', '角色', '启动方式', '版本', '心跳', '状态']) {
    expect(await lines(machines.getByRole('row', { name: /^dev-1 / }).locator(`[data-label="${label}"]`)), label).toBe(1);
  }
  // 模型与 harness: the live note inside 现在在跑 keeps the card's padding.
  await tab(page, '模型与 harness').click();
  const now = dash(page).getByRole('region', { name: '现在在跑' });
  const note = now.locator('.dash-foot');
  await expect(note).toBeVisible();
  const [card, foot] = await Promise.all([now, note].map(locator => locator.evaluate(element =>
    element.getBoundingClientRect().left + parseFloat(getComputedStyle(element).paddingLeft))));
  expect(foot - card).toBeGreaterThanOrEqual(12);
  // 项目 at 1440: the detail beside its list has no 「返回列表」; a member's role follows the name on its line.
  await tab(page, '项目').click();
  await dash(page).getByRole('navigation', { name: '项目列表' }).getByRole('button', { name: /^polyforge/ }).click();
  const project = dash(page).getByRole('region', { name: '项目详情' });
  await expect(project.getByRole('button', { name: '返回列表' })).toBeHidden();
  for (const member of await project.locator('.dash-members li').all()) expect(await lines(member)).toBe(1);
  // 1280 wide: the page is too narrow for a work item's detail beside the list, so it takes the list's place, and
  // 「返回列表」 shares its row with the title; a field's name, 「harness · 模型」 too, is one line. The project's detail is
  // still beside its list there, without 「返回列表」.
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(project.getByRole('button', { name: '返回列表' })).toBeHidden();
  await tab(page, '执行').click();
  await listRows(page).first().getByRole('button').first().click();
  const detail = dash(page).getByRole('region', { name: '工单详情' });
  const back = detail.getByRole('button', { name: '返回列表' });
  await expect(back).toBeVisible();
  const [link, title] = await Promise.all([back, detail.getByRole('heading', { level: 3 })].map(locator => locator.evaluate(element => {
    const { top, bottom } = element.getBoundingClientRect();
    return { top, bottom };
  })));
  expect(link.top).toBeGreaterThanOrEqual(title.top - 2);
  expect(link.bottom).toBeLessThanOrEqual(title.bottom + 2);
  for (const name of await detail.locator('.dash-fields dt').all()) expect(await lines(name), await name.innerText()).toBe(1);
  await page.screenshot({ path: info.outputPath('aihub-detail-back.png') });
});

test('执行: a current step past 60 minutes turns 已运行 amber with 「本步已超过 60 分钟」; exactly 60 or an unknown start is not marked (v2 §18-Q4)', async ({ page }, info) => {
  const at = Date.parse('2026-12-05T12:00:00Z');
  await page.clock.setFixedTime(at);
  const state = dashState();
  state.rows.running = stepRows(at);
  await openDashboard(page, state);
  await tab(page, '执行').click();
  await expect(listRows(page)).toHaveCount(4);
  const ran = (name: RegExp) => list(page).getByRole('row', { name }).locator('td[data-label="已运行"]');
  for (const name of [/#901/, /#903/]) {
    await expect(ran(name)).toHaveAttribute('data-tone', 'amber');
    await expect(ran(name)).toContainText('本步已超过 60 分钟');
  }
  for (const name of [/#902/, /#904/]) {
    await expect(ran(name)).not.toHaveAttribute('data-tone', /./);
    await expect(ran(name)).not.toContainText('本步已超过');
  }
  // the session's own time stays the cell's value: 5 hours for each row
  await expect(ran(/#904/)).toHaveText('5 小时 0 分');
  await expect(list(page).locator('td[data-tone="amber"]')).toHaveCount(2);
  // the mark is amber, not the table's plain cell
  const [marked, plain] = await Promise.all([ran(/#901/), ran(/#902/)].map(cell => cell.evaluate(element => getComputedStyle(element).backgroundColor)));
  expect(marked).not.toBe(plain);
  await page.screenshot({ path: info.outputPath('aihub-step-overdue.png'), fullPage: true });
});

test('仅看：失联 from 运行态势 and 「机器：X」 from 执行池 narrow the page; 执行池 for an admin', async ({ page }) => {
  await openDashboard(page);
  await metric(page, '机器失联').locator('.dash-metric-value').click();
  await expect(tab(page, '执行')).toHaveAttribute('aria-current', 'page');
  await expect(dash(page).locator('.dash-chip')).toContainText('仅看：持有机器已失联');
  await expect(listRows(page)).not.toHaveCount(0);
  await expect(machineCells(page).filter({ hasNotText: /^mac-test$/ })).toHaveCount(0);
  await dash(page).getByRole('button', { name: '清除「仅看：持有机器已失联」' }).click();
  await expect(listRows(page)).toHaveCount(25);
  await tab(page, '执行池').click();
  await expect(dash(page).getByText(/还没有执行池/)).toBeVisible();
  const machines = dash(page).getByRole('table', { name: '机器' });
  await expect(machines.locator('tbody tr')).toHaveCount(5);
  await expect(machines.getByRole('row', { name: /^mac-test/ })).toContainText('失联 18 分钟');
  // dev.31: the slots and the drain from each machine's live summary; one that sends none says why
  await expect(machines.getByRole('row', { name: /^ci-1/ }).locator('td[data-label="槽位"]')).toHaveText('28/28 · 等待 2');
  await expect(machines.getByRole('row', { name: /^gcp-a/ }).locator('td[data-label="状态"]')).toHaveText('升级前已摘下');
  await expect(machines.getByRole('row', { name: /^ci-2/ }).locator('td[data-label="状态"]')).toHaveText('正常');
  await expect(machines.getByRole('row', { name: /^mac-test/ }).locator('td[data-label="槽位"]')).toHaveText('该机器版本不上报（0.3.0-dev.29）');
  await expect(dash(page).locator('.dash-summary')).toContainText('槽位 83/112 · 已摘下 1');
  await machines.getByRole('row', { name: /^ci-1/ }).getByRole('button', { name: /张 ›$/ }).click();
  await expect(dash(page).locator('.dash-chip')).toContainText('仅看：机器：ci-1');
  await expect(listRows(page)).not.toHaveCount(0);
  await expect(machineCells(page).filter({ hasNotText: /^ci-1$/ })).toHaveCount(0);
});

test('执行池 for a member: only the machines that run what they may read, and why', async ({ page }) => {
  await openDashboard(page, dashState({ admin: false }), { clientState: { dashboardTab: 'pools' } });
  await expect(dash(page).getByText('执行池、心跳与槽位仅 AIHub 管理员可见；这里列出正在执行你可见工单的机器。')).toBeVisible();
  await expect(dash(page).getByRole('table', { name: '机器' }).locator('tbody tr')).toHaveCount(2);
});

test('a work item\'s detail is read-only: this host\'s steps, another machine\'s read once on request, and the jumps out', async ({ page }) => {
  const requests = await openDashboard(page);
  await tab(page, '执行').click();
  await dash(page).getByRole('combobox', { name: '机器' }).selectOption('本机');
  await list(page).getByRole('row', { name: /#286/ }).getByRole('button').click();
  const detail = dash(page).getByRole('region', { name: '工单详情' });
  await expect(detail.getByRole('heading', { level: 3 })).toHaveText('#286 新 App 首期架构与最小闭环');
  await expect(detail).toContainText('「新 App 首期架构与最小闭环」的工单正文。');
  await expect(detail).not.toContainText('等待答复');
  await expect(detail.getByRole('button', { name: '读取一次进度' })).toHaveCount(0);
  // its current step and model on any machine: the live summary's (dev.31)
  await expect(detail.locator('dl div').filter({ hasText: /^当前步骤/ })).toContainText('审查');
  await expect(detail.locator('dl div').filter({ hasText: /^harness · 模型/ })).toContainText('Claude Code · claude-opus-5-5');
  // R3: a field without a value is not listed (no 「—」 row).
  await expect(detail.locator('.dash-fields dd').filter({ hasText: /^—$/ })).toHaveCount(0);
  await expect(detail.locator('.dash-fields dt').filter({ hasText: /^(等待依赖|落地锁排位|子工单)$/ })).toHaveCount(0);
  // Another machine's work item: its steps only when asked, once.
  await dash(page).getByRole('combobox', { name: '机器' }).selectOption('ci-2');
  await list(page).getByRole('row', { name: /#301/ }).getByRole('button').click();
  await expect(detail.getByRole('heading', { level: 3 })).toContainText('#301');
  const progress = () => requests.filter(call => call.path === '/api/dashboard/progress' && call.params.wi === 'wi_r301');
  await expect(detail).toContainText('在 ci-2 上运行。');
  expect(progress()).toHaveLength(0);
  await detail.getByRole('button', { name: '读取一次进度' }).click();
  await expect(detail.locator('.dash-steps li[aria-current="step"]')).toContainText('验证运行中');
  await expect(detail).toContainText(/读取于 \d\d:\d\d:\d\d · 只读这一次，不会自动刷新/);
  expect(progress()).toHaveLength(1);
  // The work item of an unbound project: no 「在「工单」中打开」, the way to bind it instead.
  await expect(detail.getByRole('button', { name: '在「工单」中打开 ›' })).toHaveCount(0);
  await expect(detail).toContainText('本机未绑定此项目');
  await dash(page).getByRole('combobox', { name: '机器' }).selectOption('本机');
  await list(page).getByRole('row', { name: /#286/ }).getByRole('button').click();
  await expect(detail.getByRole('button', { name: '在「工单」中打开 ›' })).toBeVisible();
  await expect(detail.getByRole('button', { name: '去答复 ›' })).toHaveCount(0);
  await detail.getByRole('button', { name: '在「工单」中打开 ›' }).click();
  await expect(page.getByRole('main', { name: '工作', exact: true })).toBeVisible();
});

test('the projects the key reads: all for an admin, one for a scoped key, none for a member of none', async ({ page }) => {
  await openDashboard(page, dashState(), { clientState: { dashboardTab: 'projects' } });
  const projects = dash(page).getByRole('navigation', { name: '项目列表' }).getByRole('button');
  await expect(projects).toHaveText([/^polyforge维护者/, /^web可写/, /^sandbox非成员/, /^legacy非成员 · 已停用/]);
});

test('a key scoped to one project reads that one, and says so', async ({ page }) => {
  await openDashboard(page, dashState({ admin: false, projectScope: 'web' }), { clientState: { dashboardTab: 'projects', dashboardLens: 'ops' } });
  await expect(dash(page).getByText('此密钥仅限项目 web')).toBeVisible();
  await expect(dash(page).getByRole('navigation', { name: '项目列表' }).getByRole('button')).toHaveText([/^web/]);
  // 项目's own list picks the project: the top bar's project select is not shown on that tab (R2).
  await expect(dash(page).getByRole('combobox', { name: '项目', exact: true })).toHaveCount(0);
  await tab(page, '运行态势').click();
  await expect(dash(page).getByRole('combobox', { name: '项目', exact: true }).locator('option')).toHaveText(['全部项目', 'web']);
});

test('a member of no project: the empty state and 「去设置 › 项目」', async ({ page }) => {
  await openDashboard(page, dashState({ admin: false, noProjects: true }), { clientState: { dashboardTab: 'projects' } });
  await expect(dash(page).getByText('你在 AIHub default 上还不是任何项目的成员。')).toBeVisible();
  await dash(page).getByRole('button', { name: '去设置 › 项目' }).click();
  await expect(settingsPage(page)).toHaveAttribute('data-settings-page', 'projects');
  await expect(settings(page).getByRole('tablist', { name: 'AIHub 页签', exact: true })).toHaveCount(0);
});

test('「去设置 ›」 opens 设置 where it says: the AIHub, a project, 工作空间, 用户', async ({ page }) => {
  test.setTimeout(90_000);
  await openDashboard(page);
  const pressed = (name: string) => settings(page).getByRole('button', { name: new RegExp(`^${name}`) }).first();
  await dash(page).getByRole('button', { name: '管理 AIHub 连接 ›' }).click();
  await expect(settingsPage(page)).toHaveAttribute('data-settings-page', 'cells');
  await expect(settings(page).getByRole('tablist', { name: 'AIHub 页签', exact: true })).toHaveCount(0);
  await expect(settingsMenu(page).locator('.pf-menu-aihub-row').filter({ hasText: /^default/ })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(settings(page)).toHaveCount(0);
  await dash(page).getByRole('region', { name: '项目分布' }).getByRole('row', { name: /^web/ }).getByRole('button', { name: '去设置 › 工作空间' }).click();
  await expect(settingsPage(page)).toHaveAttribute('data-settings-page', 'workspaces');
  await page.keyboard.press('Escape');
  await tab(page, '项目').click();
  await dash(page).getByRole('navigation', { name: '项目列表' }).getByRole('button', { name: /^polyforge/ }).click();
  const project = dash(page).getByRole('region', { name: '项目详情' });
  await expect(project).toContainText('我的角色 维护者 · 成员 3 · 仓库 2');
  await expect(project).toContainText('现在：运行 38 · 就绪 0 · 搁置 0');
  await expect(project).toContainText('本机绑定：/fixture/work');
  await expect(project.getByRole('region', { name: /^成员/ })).toContainText('林（我）');
  await project.getByRole('button', { name: '去设置 › 项目' }).click();
  await expect(settingsPage(page)).toHaveAttribute('data-settings-page', 'projects');
  await expect(settings(page).getByRole('tablist', { name: 'AIHub 页签', exact: true })).toHaveCount(0);
  const projectPage = settings(page).getByRole('region', { name: 'AIHub 详情', exact: true });
  await expect(projectPage.getByRole('heading', { name: 'polyforge', exact: true })).toBeVisible();
  await expect(projectPage.getByRole('tablist', { name: 'polyforge 设置', exact: true }).getByRole('tab', { name: '概况', exact: true }))
    .toHaveAttribute('aria-selected', 'true');
  const team = settingsMenu(page).getByRole('group', { name: 'AIHub default 的项目', exact: true });
  await expect(team.getByRole('button', { name: /^polyforge/ })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await tab(page, '执行池').click();
  await dash(page).getByRole('button', { name: '去设置 › 用户' }).click();
  // AIHub's 用户 tab shows only while the key is that AIHub's admin's; this fixture's key is not, so it opens on the first AIHub.
  await expect(settingsPage(page)).toHaveAttribute('data-settings-page', 'cells');
  await expect(settings(page).getByRole('tablist', { name: 'AIHub 页签', exact: true })).toHaveCount(0);
  await expect(pressed('default')).toBeVisible();
});

test('whole-read states: a refused key, an old AIHub, a failed read with 复制详情, then a part that failed', async ({ page }) => {
  test.setTimeout(90_000);
  const state = dashState({ issue: { reason: 'keyRejected', error: 'AIHub 拒绝了密钥', code: 'AUTH-401' } });
  await openDashboard(page, state);
  await expect(dash(page).getByText('AIHub 拒绝了此主机保存的密钥。')).toBeVisible();
  await dash(page).getByRole('button', { name: '去设置 › AIHub（更换密钥）' }).click();
  await expect(settingsPage(page)).toHaveAttribute('data-settings-page', 'cells');
  await expect(settings(page).getByRole('tablist', { name: 'AIHub 页签', exact: true })).toHaveCount(0);
  await expect(settings(page).locator('[data-settings-target="key"] input')).toBeFocused();
  await page.keyboard.press('Escape');
  state.issue = { reason: 'unsupported', error: 'old' };
  await dash(page).getByRole('button', { name: '刷新' }).click();
  await expect(dash(page).getByText('此 AIHub 版本过旧，不支持大盘。请联系 AIHub 管理员升级。')).toBeVisible();
  await expect(dash(page).getByRole('button', { name: /^去设置/ })).toHaveCount(0);
  // 只看我的 on an AIHub before the mine filter: its own sentence and the way back to 运维视角
  state.issue = { reason: 'mineUnsupported', error: 'old mine' };
  await dash(page).getByRole('group', { name: '视角' }).getByRole('button', { name: '只看我的' }).click();
  await expect(dash(page).getByText('此 AIHub 版本过旧，不支持「只看我的」。请切换到运维视角，或联系 AIHub 管理员升级。')).toBeVisible();
  await expect(dash(page).getByRole('button', { name: /^去设置/ })).toHaveCount(0);
  state.issue = undefined;
  await dash(page).getByRole('button', { name: '切换到运维视角' }).click();
  await expect(dash(page).getByRole('group', { name: '视角' }).getByRole('button', { name: '运维视角' })).toHaveAttribute('aria-pressed', 'true');
  await expect(metric(page, '运行中').locator('.dash-metric-value')).toHaveText('112');
  state.issue = { reason: 'unavailable', error: 'default：pf 返回 CORE-503：hub busy', detail: 'queue --readable --summary --status running' };
  await dash(page).getByRole('button', { name: '刷新' }).click();
  await expect(dash(page).getByRole('alert').filter({ hasText: '无法读取 AIHub default 的工单。' })).toBeVisible();
  await expect(dash(page).getByText('default：pf 返回 CORE-503：hub busy')).toBeVisible();
  await expect(dash(page).getByRole('button', { name: '复制详情' })).toBeVisible();
  state.issue = undefined;
  state.gap = { unavailable: '无法读取搁置的工单。', reason: 'default：pf 返回 CORE-500', detail: 'queue --status parked' };
  await dash(page).getByRole('button', { name: '重试' }).click();
  await expect(metric(page, '运行中').locator('.dash-metric-value')).toHaveText('112');
  await expect(dash(page).getByRole('alert').filter({ hasText: '无法读取搁置的工单。' })).toBeVisible();
});

test('an AIHub this host cannot use now leaves the others readable; without any AIHub the page says so', async ({ page }) => {
  await openDashboard(page, dashState(), { workspaces: { cells: [{ profile: 'default', state: 'invalid', configHash: null }, cells[1]] },
    clientState: { dashboardAihub: 'default' } });
  await expect(dash(page).getByText('AIHub default 当前不可用：配置无效。')).toBeVisible();
  await dash(page).getByRole('combobox', { name: 'AIHub' }).selectOption('team');
  await expect(metric(page, '运行中').locator('.dash-metric-value')).toHaveText('112');
});

test('no AIHub at all: the placeholder default Cell does not count', async ({ page }) => {
  await openDashboard(page, dashState(), { workspaces: { cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1', placeholder: true }] } });
  await expect(dash(page).getByText('尚未连接 AIHub。')).toBeVisible();
  await expect(dash(page).getByRole('button', { name: '去设置 › AIHub' })).toBeVisible();
});

test('reads pause while the page is hidden, read at once when it shows, then every 10 s', async ({ page }) => {
  await page.clock.install();
  const requests = await openDashboard(page);
  await expect(metric(page, '运行中').locator('.dash-metric-value')).toHaveText('112');
  const hidden = (value: boolean) => page.evaluate(next => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => next });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => next ? 'hidden' : 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  }, value);
  // A read that answered schedules the next one: wait for it to settle (刷新 is disabled while a read runs).
  const settled = () => expect(dash(page).getByRole('button', { name: '刷新' })).toBeEnabled();
  await settled();
  const before = overviewReads(requests).length;
  await page.clock.fastForward('00:11');
  await expect.poll(() => overviewReads(requests).length).toBe(before + 1);
  await settled();
  await hidden(true);
  const quiet = requests.length;
  await page.clock.fastForward('02:00');
  await page.waitForTimeout(200);
  expect(requests.length).toBe(quiet);
  await hidden(false);
  await expect.poll(() => overviewReads(requests).length).toBe(before + 2);
  await settled();
  await page.clock.fastForward('00:11');
  await expect.poll(() => overviewReads(requests).length).toBe(before + 3);
});

test('the old /app/aihub address is the main page now, without a redirect', async ({ page, baseURL }) => {
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  // As the host does for any /app/* path without an extension (static.ts): the page itself.
  await page.route(/\/app\/aihub$/, async route => route.fulfill({ response: await route.fetch({ url: `${baseURL}/` }) }));
  await page.route(/\/app\/assets\//, async route => route.fulfill({ response: await route.fetch({ url: route.request().url().replace('/app/assets/', '/assets/') }) }));
  await page.goto('/app/aihub');
  await expect(rail(page)).toBeVisible();
  await expect(page).toHaveURL(/\/app\/aihub$/);
  await expect(page.getByRole('main', { name: 'AIHub', exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'aihub' })).toHaveCount(0);
});

test('dev.31 执行·运行中 from the live view: step, harness · 模型 and 限流中; filtered and grouped over all running work items', async ({ page }, info) => {
  await openDashboard(page);
  await tab(page, '执行').click();
  await expect(list(page).locator('thead th')).toHaveText(['工单', '项目 · 工作流', '机器', '已运行', '步骤', 'harness · 模型', '标记']);
  // a model: only its rows, counted over all of them
  await dash(page).getByRole('combobox', { name: '模型' }).selectOption('Pi · glm-5.3');
  await expect(list(page).locator('td[data-label="harness · 模型"]').filter({ hasNotText: 'Pi · glm-5.3' })).toHaveCount(0);
  await expect(dash(page).locator('.dash-pager span')).toHaveText('第 1–25 条，共 56 条');
  // and a step besides
  await dash(page).getByRole('combobox', { name: '步骤' }).selectOption('构建');
  await expect(list(page).locator('td[data-label="步骤"]').filter({ hasNotText: /^构建/ })).toHaveCount(0);
  await dash(page).getByRole('combobox', { name: '步骤' }).selectOption('');
  await dash(page).getByRole('combobox', { name: '模型' }).selectOption('');
  // grouped by model over every running work item: the groups add up to all of them
  await dash(page).getByRole('combobox', { name: '分组' }).selectOption('model');
  const pager = dash(page).locator('.dash-pager');
  const counts: number[] = [];
  for (let page_ = 0; page_ < 5; page_++) {
    for (const text of await list(page).locator('.dash-group th').allInnerTexts()) {
      const [, name, n] = /^模型：(.+) · (\d+) 张$/.exec(text)!;
      if (!counts.some((_, index) => index === ['Claude Code · claude-opus-5-5', 'Pi · glm-5.3', '未上报'].indexOf(name!))) counts[['Claude Code · claude-opus-5-5', 'Pi · glm-5.3', '未上报'].indexOf(name!)] = Number(n);
    }
    if (await pager.getByRole('button', { name: '下一页' }).isDisabled()) break;
    await pager.getByRole('button', { name: '下一页' }).click();
  }
  expect(counts.reduce((sum, n) => sum + (n ?? 0), 0)).toBe(112);
  expect(counts[2]).toBe(28);
  await dash(page).getByRole('combobox', { name: '分组' }).selectOption('none');
  // the rows the live view marks, and a machine that sends no summary
  await dash(page).getByRole('combobox', { name: '机器' }).selectOption('ci-2');
  await dash(page).getByRole('combobox', { name: '步骤' }).selectOption('审查');
  await expect(listRows(page)).toHaveCount(9);
  await dash(page).getByRole('combobox', { name: '步骤' }).selectOption('');
  await dash(page).getByRole('combobox', { name: '机器' }).selectOption('mac-test');
  await expect(list(page).locator('td[data-label="步骤"]').first()).toContainText('该机器版本不上报（0.3.0-dev.29）');
  await expect(list(page).locator('td[data-label="harness · 模型"]').filter({ hasNotText: '—' })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('aihub-active-live.png'), fullPage: true });
  // 限流中 from 运行态势 narrows 执行 to the rate-limited ones
  await tab(page, '运行态势').click();
  await metric(page, '限流中').locator('.dash-metric-value').click();
  await expect(dash(page).locator('.dash-chip')).toContainText('仅看：限流中');
  await expect(listRows(page)).toHaveCount(6);
  await expect(listRows(page).locator('.dash-tag', { hasText: '限流中' })).toHaveCount(6);
});

test('dev.31 模型与 harness · 现在在跑: per model, its running and rate-limited jobs; a model opens 执行 filtered by it', async ({ page }) => {
  const requests = await openDashboard(page, dashState(), { clientState: { dashboardTab: 'models' } });
  const now = dash(page).getByRole('region', { name: '现在在跑' });
  await expect(now.locator('tbody tr')).toHaveCount(2);
  await expect(now.getByRole('row', { name: /^Pi · glm-5.3/ }).locator('td')).toHaveText(['56', '4']);
  await expect(now.getByRole('row', { name: /^Claude Code · claude-opus-5-5/ }).locator('td')).toHaveText(['28', '2']);
  await expect(dash(page)).toContainText('v0.4 M1 起提供 · 要派发记录');
  expect(requests.filter(call => call.path === '/api/dashboard/live').at(-1)?.params).toEqual({ profile: 'default', lens: 'ops' });
  await now.getByRole('button', { name: 'Claude Code · claude-opus-5-5' }).click();
  await expect(tab(page, '执行')).toHaveAttribute('aria-current', 'page');
  await expect(dash(page).getByRole('combobox', { name: '模型' })).toHaveValue('Claude Code · claude-opus-5-5');
  await expect(list(page).locator('td[data-label="harness · 模型"]').filter({ hasNotText: 'Claude Code · claude-opus-5-5' })).toHaveCount(0);
});

test('dev.31 an AIHub before the live view: running\'s step and model columns read — and say why, its numbers too; nothing made up', async ({ page }) => {
  await openDashboard(page, dashState({ oldHub: true }));
  await expect(metric(page, '限流中').locator('.dash-metric-value')).toHaveText('—');
  await expect(metric(page, '限流中')).toContainText('此 AIHub 版本不提供');
  await expect(metric(page, '运行中')).toContainText('槽位此 AIHub 版本不提供');
  await tab(page, '执行').click();
  await expect(dash(page).locator('.dash-banner')).toContainText('此 AIHub 版本不提供实时数据');
  await expect(list(page).locator('td[data-label="harness · 模型"]').filter({ hasNotText: /^—$/ })).toHaveCount(0);
  await expect(list(page).locator('td[data-label="步骤"]').first()).toContainText('此 AIHub 版本不提供实时数据');
  await tab(page, '模型与 harness').click();
  await expect(dash(page).getByRole('region', { name: '现在在跑' })).toContainText('此 AIHub 版本不提供实时数据');
});

// Owner 2026-12-24: the title was squeezed to one character a line. With long titles, machine and step names it keeps a
// readable width with and without a detail beside the list, takes three lines at most, and nothing is cut off at the right.
test('执行: a work item\'s title stays readable beside the other columns and beside a detail', async ({ page }, info) => {
  const state = dashState();
  const long = '工作流改成每台主机一份，项目里选用哪一条；去掉工作空间选择框和内置工作流的安装按钮，升级主机就跟着更新';
  for (const row of state.rows.running) {
    row.goal = long;
    row.machine = 'ip-172-31-20-114';
    row.startedAt = new Date(Date.now() - 95 * 60_000).toISOString();
    if (row.live) { row.live.step = 'pre-submit-analysis'; row.live.round = 2; row.live.stepStartedAt = new Date(Date.now() - 80 * 60_000).toISOString(); row.live.throttled = true; }
  }
  await openDashboard(page, state);
  await tab(page, '执行').click();
  const titles = list(page).locator('tbody .dash-title');
  const card = dash(page).locator('.dash-table-card');
  const readable = async (width: number, what: string) => {
    await page.setViewportSize({ width, height: 900 });
    await expect(listRows(page)).toHaveCount(25);
    for (const title of (await titles.all()).slice(0, 5)) {
      expect(await lines(title), `${what} at ${width}`).toBeLessThanOrEqual(3);
      expect(await title.evaluate(element => element.getBoundingClientRect().width), `${what} at ${width}`).toBeGreaterThan(110);
    }
    expect(await card.evaluate(element => element.scrollWidth - element.clientWidth), `${what} at ${width}`).toBeLessThanOrEqual(0);
    await page.screenshot({ path: info.outputPath(`aihub-active-${width}-${what.replaceAll(' ', '-')}.png`) });
  };
  await expect(listRows(page).first().getByRole('button')).toHaveAttribute('title', long);
  for (const width of [1920, 1440, 1280]) await readable(width, 'the list');
  await page.setViewportSize({ width: 1440, height: 900 });
  await listRows(page).first().getByRole('button').first().click();
  await expect(dash(page).getByRole('region', { name: '工单详情' })).toBeVisible();
  // 1280 has no room for both: there the detail takes the list's place.
  for (const width of [2560, 1920, 1440]) await readable(width, 'beside the detail');
});
