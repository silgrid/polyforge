// carries: packages/ui/src/workitem/dashboard/*, packages/contract/src/dashboard.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/kit/Pager.tsx, packages/ui/src/kit/pager.css, packages/ui/src/kit/page-range.ts, packages/ui/src/kit/client-state.ts, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { hide, outage } from './page-requests.ts';
import { aihubRows, settingsPage as shownPage, settingsTabs } from './settings-nav.ts';
import { cursorOf, dashState, macTest, oldBox, routeDashboard, stepRows } from './aihub-dashboard-fixture.ts';
import type { DashRequest, DashState } from './aihub-dashboard-fixture.ts';
import { bare, ink } from './finger-target.ts';
import { expectArrows } from './scope-picker.ts';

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

async function expectReadOnly(page: Page) {
  await expect(dash(page).locator('.dash-op')).toHaveCount(0);
  await expect(dash(page).getByRole('button', { name: /保存|删除|添加|新建|编辑|修改|创建|提交/ })).toHaveCount(0);
  const text = await dash(page).innerText();
  for (const word of forbiddenWords) expect(text, word).not.toContain(word);
}

test.use({ viewport: { width: 1440, height: 1000 } });

test('the rail opens AIHub after 记忆; 运行态势 counts what it can, read-only', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const requests = await openDashboard(page);
  const links = rail(page).locator('.shell-rail-links .shell-button');
  await expect(links).toHaveText(['工单', '记忆', 'AIHub', '技能', '智能体', '工作流']);
  await expect(page.getByRole('link', { name: 'aihub' })).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: '面包屑' })).toHaveCount(0);
  await expect(dash(page).getByRole('heading', { level: 1 })).toHaveText('AIHub');
  await expect(dash(page).locator('.dash-head p')).toHaveCount(0);
  const hub = dash(page).locator('.dash-head').getByRole('combobox', { name: 'AIHub', exact: true });
  await expect(hub.locator('option')).toHaveText(['default', 'team']);
  await expect(dash(page).locator('.dash-bar').getByText(/^(AIHub|项目)$/)).toHaveCount(0);
  await expect(dash(page).locator('.dash-bar').getByRole('combobox', { name: '项目', exact: true }).locator('option').first()).toHaveText('全部项目');
  await expect(tabs(page).getByRole('button')).toHaveText(['运行态势', '执行', '执行池', 'Agent', '项目', '模型与 harness']);
  await expect(dash(page).getByText('以 林 身份（管理员）')).toBeVisible();
  await expect(dash(page).getByRole('group', { name: '视角' }).getByRole('button', { name: '运维视角' })).toHaveAttribute('aria-pressed', 'true');
  await expect(metric(page, '运行中').locator('.dash-metric-value')).toHaveText('112');
  await expect(metric(page, '排队深度').locator('.dash-metric-value')).toHaveText('37');
  await expect(metric(page, '排队已等待').locator('.dash-metric-value')).toHaveText('p50 39 分钟');
  await expect(metric(page, '排队已等待')).toContainText('p95 2 小时 34 分 · 按进入排队的时间近似');
  await expect(metric(page, '机器失联').locator('.dash-metric-value')).toHaveText('1');
  await expect(metric(page, '运行中')).toContainText('已用 / 总槽位 98/126 · 失联机器另持有 28 张');
  await expect(metric(page, '等待答复')).toHaveCount(0);
  await expect(metric(page, '限流中').locator('.dash-metric-value')).toHaveText('6');
  await expect(dash(page)).not.toContainText('dev.31 起提供');
  const attention = dash(page).getByRole('region', { name: /^需要关注/ });
  await expect(attention.getByRole('heading')).toHaveText('需要关注（12）');
  await expect(attention.locator('.dash-row .dash-ref')).toHaveText(['#302', '#700', '#420', '#313', '#701']);
  await expect(attention.locator('li').nth(3).locator('.pf-tag')).toHaveText(['限流中']);
  await expect(attention.locator('li').nth(1).locator('.pf-tag')).toHaveText(['持有机器已失联', '暂停']);
  await expect(attention.getByRole('button', { name: '去答复 ›' })).toHaveCount(0);
  await expect(attention.getByRole('button', { name: '还有 7 张，在「执行」中查看 ›' })).toBeVisible();
  const byProject = dash(page).getByRole('region', { name: '项目分布' });
  await expect(byProject.getByRole('row', { name: /^web/ })).toContainText('未绑定');
  await expect(byProject.getByRole('row', { name: /^legacy/ })).toContainText('已停用');
  await expectReadOnly(page);
  await page.screenshot({ path: info.outputPath('aihub-overview.png'), fullPage: true });
  for (const name of ['执行', '执行池', 'Agent', '项目', '模型与 harness']) {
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
  await expect(lens.getByRole('button', { name: '只看我的' })).toHaveAccessibleDescription('我提的、指派给我的、在我的机器上跑的。');
  await expect(dash(page).locator('.dash-banner')).toHaveCount(0);
  await expect(metric(page, '我的运行中').locator('.dash-metric-value')).toHaveText('40');
  await expect(metric(page, '我的就绪').locator('.dash-metric-value')).toHaveText('8');
  await expect(dash(page)).not.toContainText('摘要行不带提单人');
  await expect(dash(page).getByRole('region', { name: /^我的执行/ }).locator('.dash-row')).toHaveCount(8);
  expect(overviewReads(requests).at(-1)?.params.lens).toBe('mine');
  await metric(page, '我的就绪').locator('.dash-metric-value').click();
  await expect(tab(page, '执行')).toHaveAttribute('aria-current', 'page');
  await expect(dash(page).getByRole('group', { name: '状态' }).getByRole('button', { name: /^就绪/ })).toHaveText('就绪（可执行） 8');
  await expect(listRows(page)).toHaveCount(8);
  await expect(dash(page).locator('.pf-pager span')).toHaveText('第 1–8 条，共 8 条');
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
  const toolbar = dash(page).locator('.dash-toolbar');
  await expect(toolbar.locator('label')).toHaveCount(0);
  for (const [name, all] of [['工作流', '全部工作流'], ['步骤', '全部步骤'], ['harness', '全部 harness'], ['模型', '全部模型'], ['机器', '全部机器'], ['分组', '不分组']]) {
    await expect(toolbar.getByRole('combobox', { name, exact: true }).locator('option').first()).toHaveText(all);
  }
  await expectArrows(page);
  await expect(toolbar.getByRole('combobox', { name: '分组', exact: true }).locator('option')).toHaveText(
    ['不分组', '按项目分组', '按工作流分组', '按机器分组', '按步骤分组', '按 harness 分组', '按模型分组']);
  expect((await toolbar.boundingBox())!.height, 'one line at 1440').toBeLessThan(40);
  const pager = dash(page).locator('.pf-pager');
  await expect(pager.locator('span')).toHaveText('第 1–25 条，共 112 条');
  await dash(page).getByRole('combobox', { name: '机器' }).selectOption('本机');
  await expect(listRows(page)).toHaveCount(1);
  await expect(list(page).getByRole('row', { name: /#286/ })).toContainText('审查');
  await expect(list(page).getByRole('row', { name: /#286/ })).toContainText('Claude Code · claude-opus-5-5');
  await dash(page).getByRole('combobox', { name: '机器' }).selectOption('');
  await expect(list(page)).not.toContainText('点开读取');
  await page.screenshot({ path: info.outputPath('aihub-active.png'), fullPage: true });
  const active = () => requests.filter(call => call.path === '/api/dashboard/active');
  const reads = active().length;
  await pager.getByRole('button', { name: '下一页' }).click();
  await expect(pager.locator('span')).toHaveText('第 26–50 条，共 112 条');
  await pager.getByRole('button', { name: '下一页' }).click();
  await expect(pager.locator('span')).toHaveText('第 51–75 条，共 112 条');
  await pager.getByRole('button', { name: '上一页' }).click();
  await expect(pager.locator('span')).toHaveText('第 26–50 条，共 112 条');
  expect(active().slice(reads - 1).every(call => call.params.cursor === undefined && call.params.status === 'running')).toBe(true);
  await dash(page).getByRole('combobox', { name: '工作流' }).selectOption('epic');
  await expect(pager.locator('span')).toHaveText('第 1–25 条，共 37 条');
  expect(active().at(-1)?.params).toEqual({ profile: 'default', status: 'running', bundle: 'epic', lens: 'ops' });
  await expect(list(page).locator('tbody td[data-label="项目 · 工作流"] small')).toHaveText(Array(25).fill('epic'));
  await dash(page).getByRole('combobox', { name: '分组' }).selectOption('machine');
  await expect(list(page).locator('.dash-group th').first()).toHaveText(/^机器：\S+ · \d+ 张$/);
  await expect(list(page)).not.toContainText('本页');
  await dash(page).getByRole('combobox', { name: '分组' }).selectOption('none');
  await dash(page).getByRole('combobox', { name: '项目', exact: true }).selectOption('web');
  await expect.poll(() => active().at(-1)?.params.project).toBe('web');
  expect(overviewReads(requests).at(-1)?.params.project).toBe('web');
  await expect(list(page).locator('tbody td[data-label="项目 · 工作流"] > span').filter({ hasNotText: 'web' })).toHaveCount(0);
  await expect(listRows(page)).not.toHaveCount(0);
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

const middles = (locators: Locator[]) => Promise.all(locators.map(locator =>
  locator.evaluate(element => { const { top, height } = element.getBoundingClientRect(); return Math.round(top + height / 2); })));
const lines = (locator: Locator) => locator.evaluate(element => {
  const style = getComputedStyle(element);
  const height = element.getBoundingClientRect().height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  return Math.round(height / parseFloat(style.lineHeight));
});

test('one row where it fits: 执行\'s statuses and filters, 执行池\'s rows, a member\'s role, a detail\'s back and title (owner 12-05)', async ({ page }, info) => {
  await openDashboard(page);
  await tab(page, '执行').click();
  const status = dash(page).getByRole('group', { name: '状态' });
  const combo = (name: string) => dash(page).getByRole('combobox', { name, exact: true });
  await status.getByRole('button', { name: /^就绪/ }).click();
  await expect(listRows(page)).toHaveCount(25);
  expect(new Set(await middles([status, combo('工作流'), combo('分组')])).size).toBe(1);
  await page.screenshot({ path: info.outputPath('aihub-active-one-row.png') });
  await status.getByRole('button', { name: /^运行中/ }).click();
  await expect(combo('步骤')).toBeVisible();
  const [statusRow, workflowRow] = await middles([status, combo('工作流')]);
  expect(workflowRow).toBe(statusRow);
  await tab(page, '执行池').click();
  const machines = dash(page).getByRole('table', { name: '机器' });
  for (const label of ['机器', '操作者', '角色', '启动方式', '版本', '心跳', '状态']) {
    expect(await lines(machines.getByRole('row', { name: /^dev-1 / }).locator(`[data-label="${label}"]`)), label).toBe(1);
  }
  await tab(page, '模型与 harness').click();
  const now = dash(page).getByRole('region', { name: '现在在跑' });
  const note = now.locator('.dash-foot');
  await expect(note).toBeVisible();
  const [card, foot] = await Promise.all([now, note].map(locator => locator.evaluate(element =>
    element.getBoundingClientRect().left + parseFloat(getComputedStyle(element).paddingLeft))));
  expect(foot - card).toBeGreaterThanOrEqual(12);
  await tab(page, '项目').click();
  await dash(page).getByRole('navigation', { name: '项目列表' }).getByRole('button', { name: /^polyforge/ }).click();
  const project = dash(page).getByRole('region', { name: '项目详情' });
  await expect(project.getByRole('button', { name: '返回列表' })).toBeHidden();
  for (const member of await project.locator('.dash-members li').all()) expect(await lines(member)).toBe(1);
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
  await expect(ran(/#904/)).toHaveText('5 小时 0 分');
  await expect(list(page).locator('td[data-tone="amber"]')).toHaveCount(2);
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
  const machines = dash(page).getByRole('table', { name: '机器' });
  await expect(machines.locator('tbody tr')).toHaveCount(5);
  await expect(machines.getByRole('row', { name: /^mac-test/ })).toContainText('失联 18 分钟');
  await expect(machines.getByRole('row', { name: /^ci-1/ }).locator('td[data-label="槽位"]')).toHaveText('28/28 · 等待 2');
  await expect(machines.getByRole('row', { name: /^gcp-a/ }).locator('td[data-label="状态"]')).toHaveText('已暂停接活');
  await expect(machines.getByRole('row', { name: /^ci-2/ }).locator('td[data-label="状态"]')).toHaveText('正常');
  await expect(machines.getByRole('row', { name: /^mac-test/ }).locator('td[data-label="槽位"]')).toHaveText('—');
  await expect(dash(page).locator('.dash-summary')).toContainText('槽位 83/112 · 已暂停接活 1');
  await machines.getByRole('row', { name: /^ci-1/ }).getByRole('button', { name: /张 ›$/ }).click();
  await expect(dash(page).locator('.dash-chip')).toContainText('仅看：机器：ci-1');
  await expect(listRows(page)).not.toHaveCount(0);
  await expect(machineCells(page).filter({ hasNotText: /^ci-1$/ })).toHaveCount(0);
});

test('执行池 for a member: only the machines that run what they may read, and why', async ({ page }) => {
  await openDashboard(page, dashState({ admin: false }), { clientState: { dashboardTab: 'pools' } });
  await expect(dash(page).getByText('执行池、心跳与槽位仅 AIHub 管理员可见；这里列出正在执行你可见工单的机器。')).toBeVisible();
  await expect(dash(page).getByRole('table', { name: '机器' }).locator('tbody tr')).toHaveCount(2);
  await expect(dash(page).getByRole('button', { name: /移除/ })).toHaveCount(0);
});

const removals = (requests: DashRequest[]) => requests.filter(call => call.method === 'POST');
const machineReads = (requests: DashRequest[]) => requests.filter(call => call.path === '/api/dashboard/machines').length;

test('an admin removes a lost machine from 执行池: asked first, gone at once, back once it reports', async ({ page }) => {
  const state = dashState({ lost: [macTest(), oldBox()] });
  const requests = await openDashboard(page, state);
  const marks = list(page).getByRole('row', { name: /#312/ }).locator('td[data-label="标记"]');
  await expect(metric(page, '机器失联').locator('.dash-metric-value')).toHaveText('2');
  await tab(page, '执行').click();
  await expect(marks).toContainText('失联');

  await tab(page, '执行池').click();
  const machines = dash(page).getByRole('table', { name: '机器' });
  const row = machines.getByRole('row', { name: /^old-box/ });
  const summary = dash(page).locator('.dash-summary');
  await expect(summary).toContainText('6 台机器 · 失联 2');
  await expect(machines.getByRole('button', { name: /移除/ })).toHaveCount(2);
  await expect(machines.locator('tr[data-stale]').getByRole('button', { name: /移除/ })).toHaveCount(2);
  const asked = page.getByRole('dialog', { name: '移除 old-box？' });
  await row.getByRole('button', { name: '移除 old-box' }).click();
  await expect(asked.locator('li')).toHaveText(['从执行池的列表和失联计数里去掉。', '它跑过的工单和历史都留着。', '它再上线，会自己回到列表。']);
  await asked.getByRole('button', { name: '取消' }).click();
  await expect(asked).toHaveCount(0);
  expect(removals(requests)).toHaveLength(0);

  const before = machineReads(requests);
  await row.getByRole('button', { name: '移除 old-box' }).click();
  await asked.getByRole('button', { name: '移除', exact: true }).click();
  await expect(asked).toHaveCount(0);
  await expect.poll(() => machineReads(requests)).toBe(before + 1);
  await expect(row).toHaveCount(0);
  await expect(summary).toContainText('5 台机器 · 失联 1');
  expect(removals(requests).map(call => call.body)).toEqual([{ action: 'machine-remove', profile: 'default', machine: 'old-box' }]);

  await tab(page, '项目').click();
  await tab(page, '执行池').click();
  await expect(summary).toContainText('5 台机器 · 失联 1');
  await expect(row).toHaveCount(0);
  await rail(page).getByRole('button', { name: '智能体', exact: true }).click();
  await expect(dash(page)).toHaveCount(0);
  await rail(page).getByRole('button', { name: 'AIHub', exact: true }).click();
  await expect(summary).toContainText('5 台机器 · 失联 1');
  await expect(row).toHaveCount(0);

  await tab(page, '运行态势').click();
  await expect(metric(page, '机器失联').locator('.dash-metric-value')).toHaveText('1');
  await tab(page, '执行').click();
  await expect(list(page).getByRole('row', { name: /#312/ })).toBeVisible();
  await expect(marks).not.toContainText('失联');

  state.lost = [macTest(), oldBox(6)];
  await tab(page, '执行池').click();
  await expect(row).toContainText('失联 6 分钟');
  await expect(summary).toContainText('6 台机器 · 失联 2');
});

test('a long list of held tickets is told whole, with what to do; the buttons stay in reach', async ({ page }) => {
  const held = Array.from({ length: 50 }, (_, index) => `${'long-project-name-'.repeat(2)}abcd#${1000 + index}`).join('、');
  const error = `这台机器手上还有工单：${held}。先强制接管（在会话里让 AI 做），再来移除。`;
  await openDashboard(page, dashState({ lost: [oldBox()], removal: { status: 409, json: { ok: false, outcome: 'refused', code: 'CORE-409', error } } }),
    { clientState: { dashboardTab: 'pools' } });
  await dash(page).getByRole('button', { name: '移除 old-box' }).click();
  const asked = page.getByRole('dialog', { name: '移除 old-box？' });
  await asked.getByRole('button', { name: '移除', exact: true }).click();
  await expect(asked.getByRole('alert').locator('p')).toHaveText(error);
  await expect(asked.getByRole('button', { name: '取消' })).toBeInViewport({ ratio: 1 });
});

test('a machine that cannot be removed stays, with the reason; the button is in reach at any width', async ({ page }) => {
  const error = '这台机器手上还有工单：web#212、web#214。先强制接管（在会话里让 AI 做），再来移除。';
  const requests = await openDashboard(page, dashState({ lost: [macTest(), oldBox()], removal: { status: 409, json: { ok: false, outcome: 'refused', code: 'CORE-409', error } } }),
    { clientState: { dashboardTab: 'pools' } });
  const button = dash(page).getByRole('button', { name: '移除 old-box' });
  await button.click();
  const asked = page.getByRole('dialog', { name: '移除 old-box？' });
  await asked.getByRole('button', { name: '移除', exact: true }).click();
  await expect(asked.getByRole('alert')).toContainText(error);
  expect(removals(requests)).toHaveLength(1);
  await asked.getByRole('button', { name: '取消' }).click();
  await expect(dash(page).locator('.dash-summary')).toContainText('6 台机器 · 失联 2');

  const card = dash(page).locator('.dash-table-card');
  await page.setViewportSize({ width: 1100, height: 900 });
  expect(await card.evaluate(element => element.scrollWidth - element.clientWidth)).toBeGreaterThan(0);
  const [inner, outer] = await Promise.all([button, card].map(locator => locator.evaluate(element => element.getBoundingClientRect().right)));
  expect(inner).toBeLessThanOrEqual(outer!);
  const state = dash(page).getByRole('row', { name: /^ci-1/ }).locator('td').last();
  expect(await state.evaluate(element => getComputedStyle(element).position)).toBe('static');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(button).toBeVisible();
  for (const element of [dash(page), card, page.locator('html')]) {
    expect(await element.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  }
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
  await expect(detail.locator('dl div').filter({ hasText: /^当前步骤/ })).toContainText('审查');
  await expect(detail.locator('dl div').filter({ hasText: /^harness · 模型/ })).toContainText('Claude Code · claude-opus-5-5');
  await expect(detail.locator('.dash-fields dd').filter({ hasText: /^—$/ })).toHaveCount(0);
  await expect(detail.locator('.dash-fields dt').filter({ hasText: /^(等待依赖|落地锁排位|子工单)$/ })).toHaveCount(0);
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
  await expect(dash(page).getByRole('combobox', { name: '项目', exact: true })).toHaveCount(0);
  await tab(page, '运行态势').click();
  await expect(dash(page).getByRole('combobox', { name: '项目', exact: true }).locator('option')).toHaveText(['全部项目', 'web']);
});

test('a member of no project: the empty state and 「去设置 › 项目」', async ({ page }) => {
  await openDashboard(page, dashState({ admin: false, noProjects: true }), { clientState: { dashboardTab: 'projects' } });
  await expect(dash(page).getByText('你在 AIHub default 上还不是任何项目的成员。')).toBeVisible();
  await dash(page).getByRole('button', { name: '去设置 › 项目' }).click();
  await expect(settingsPage(page)).toHaveAttribute('data-settings-page', 'projects');
});

test('「去设置 ›」 opens 设置 where it says: the AIHub, a project, 工作空间, 用户', async ({ page }) => {
  test.setTimeout(90_000);
  await openDashboard(page);
  await dash(page).getByRole('button', { name: '管理 AIHub 连接 ›' }).click();
  await expect(settingsPage(page)).toHaveAttribute('data-settings-page', 'cells');
  await expect(settingsTabs(page)).toHaveText(['项目', '连接', '高级']);
  await expect(aihubRows(page).filter({ hasText: /^default/ })).toHaveAttribute('aria-current', 'page');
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
  const projectPage = shownPage(page);
  await expect(projectPage.getByRole('heading', { name: 'polyforge', exact: true })).toBeVisible();
  await expect(projectPage.getByRole('tablist', { name: 'polyforge 设置', exact: true }).getByRole('tab', { name: '概况', exact: true }))
    .toHaveAttribute('aria-selected', 'true');
  await expect(settingsPage(page)).toHaveText('polyforge');
  await page.keyboard.press('Escape');
  await tab(page, '执行池').click();
  await dash(page).getByRole('button', { name: '去设置 › 用户' }).click();
  await expect(settingsPage(page)).toHaveAttribute('data-settings-page', 'cells');
  await expect(settingsTabs(page)).toHaveText(['项目', '连接', '高级']);
  await expect(settingsPage(page)).toHaveText(/^default/);
});

test('whole-read states: a refused key, an old AIHub, a failed read with 复制详情, then a part that failed', async ({ page }) => {
  test.setTimeout(90_000);
  const state = dashState({ issue: { reason: 'keyRejected', error: 'AIHub 拒绝了密钥', code: 'AUTH-401' } });
  await openDashboard(page, state);
  await expect(dash(page).getByText('AIHub 拒绝了此主机保存的密钥。')).toBeVisible();
  await dash(page).getByRole('button', { name: '去设置 › AIHub（更换密钥）' }).click();
  await expect(settingsPage(page)).toHaveAttribute('data-settings-page', 'cells');
  await expect(settingsTabs(page).filter({ hasText: '连接' })).toHaveAttribute('aria-selected', 'true');
  await expect(settings(page).locator('[data-settings-target="key"] input')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(settings(page).locator('[data-settings-target="key"] input')).toHaveCount(0);
  await page.keyboard.press('Escape');
  state.issue = undefined;
  await dash(page).getByRole('button', { name: '刷新' }).click();
  await expect(metric(page, '运行中').locator('.dash-metric-value')).toHaveText('112');
  state.issue = { reason: 'unavailable', error: 'default：pf 返回 CORE-503：hub busy', detail: 'queue --readable --summary --status running' };
  await dash(page).getByRole('button', { name: '刷新' }).click();
  await expect(dash(page).getByRole('alert').filter({ hasText: '无法读取 AIHub default 的工单。' })).toBeVisible();
  await expect(dash(page).getByText('default：pf 返回 CORE-503：hub busy')).toBeVisible();
  await expect(dash(page).getByRole('button', { name: '复制详情' })).toBeVisible();
  const bar = (await dash(page).locator('.dash-bar').boundingBox())!, failed = (await dash(page).locator('.dash-content > .dash-note').boundingBox())!;
  expect(failed.y - bar.y - bar.height).toBeCloseTo(14, 0);
  state.issue = undefined;
  state.gap = { unavailable: '无法读取搁置的工单。', reason: 'default：pf 返回 CORE-500', detail: 'queue --status parked' };
  await dash(page).getByRole('button', { name: '重试' }).click();
  await expect(metric(page, '运行中').locator('.dash-metric-value')).toHaveText('112');
  await expect(dash(page).getByRole('alert').filter({ hasText: '无法读取搁置的工单。' })).toBeVisible();
});

test('every tab: card titles stand over their text without a bar of their own, table heads are plain, and nothing speaks of a later release', async ({ page }) => {
  await openDashboard(page);
  for (const name of ['运行态势', '执行', '执行池', 'Agent', '项目', '模型与 harness']) {
    await tab(page, name).click();
    if (name === '项目') await dash(page).getByRole('button', { name: /^polyforge/ }).click();
    await expect(dash(page).locator('.dash-page').locator('table, .dash-card, .dash-metric').first()).toBeVisible();
    await expect(dash(page)).not.toContainText('起提供');
    await expect(dash(page)).not.toContainText('还没有执行池');
    for (const head of await dash(page).locator('.dash-card-head:visible').all()) {
      expect(await bare(head), `${name}: ${await head.innerText()}`).toBe(true);
      const card = head.locator('xpath=ancestor::*[contains(concat(" ", @class, " "), " dash-card ")][1]');
      const start = (await ink(head)).left, inner = card.locator('.dash-metric h3, tbody tr > :first-child, .dash-row, .dash-empty, dl > dt').first();
      if (await inner.count()) expect((await ink(inner)).left - start, `${name}: ${await head.innerText()}`).toBeLessThanOrEqual(12.5);
      if (await card.locator('tbody').count()) expect((await ink(card.locator('tbody tr > :first-child').first())).left, `${name}: ${await head.innerText()}`).toBeCloseTo(start, 0);
    }
    for (const cell of await dash(page).locator('thead th:visible').all()) expect(await cell.evaluate(node =>
      [node, node.parentElement!, node.closest('thead')!].every(part => getComputedStyle(part).backgroundColor === 'rgba(0, 0, 0, 0)')), name).toBe(true);
  }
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
  const settled = () => expect(dash(page).getByRole('button', { name: '刷新' })).toBeEnabled();
  await settled();
  const before = overviewReads(requests).length;
  await page.clock.fastForward('00:11');
  await expect.poll(() => overviewReads(requests).length).toBe(before + 1);
  await settled();
  await hide(page, true);
  const quiet = requests.length;
  await page.clock.fastForward('02:00');
  await page.waitForTimeout(200);
  expect(requests.length).toBe(quiet);
  await hide(page, false);
  await expect.poll(() => overviewReads(requests).length).toBe(before + 2);
  await settled();
  await page.clock.fastForward('00:11');
  await expect.poll(() => overviewReads(requests).length).toBe(before + 3);
});

test('dev.31 执行·运行中 from the live view: step, harness · 模型 and 限流中; filtered and grouped over all running work items', async ({ page }, info) => {
  await openDashboard(page);
  await tab(page, '执行').click();
  await expect(list(page).locator('thead th')).toHaveText(['工单', '项目 · 工作流', '机器', '已运行', '步骤', 'harness · 模型', '标记']);
  await dash(page).getByRole('combobox', { name: '模型' }).selectOption('Pi · glm-5.3');
  await expect(list(page).locator('td[data-label="harness · 模型"]').filter({ hasNotText: 'Pi · glm-5.3' })).toHaveCount(0);
  await expect(dash(page).locator('.pf-pager span')).toHaveText('第 1–25 条，共 56 条');
  await dash(page).getByRole('combobox', { name: '步骤' }).selectOption('构建');
  await expect(list(page).locator('td[data-label="步骤"]').filter({ hasNotText: /^构建/ })).toHaveCount(0);
  await dash(page).getByRole('combobox', { name: '步骤' }).selectOption('');
  await dash(page).getByRole('combobox', { name: '模型' }).selectOption('');
  await dash(page).getByRole('combobox', { name: '分组' }).selectOption('model');
  const pager = dash(page).locator('.pf-pager');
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
  await dash(page).getByRole('combobox', { name: '机器' }).selectOption('ci-2');
  await dash(page).getByRole('combobox', { name: '步骤' }).selectOption('审查');
  await expect(listRows(page)).toHaveCount(9);
  await dash(page).getByRole('combobox', { name: '步骤' }).selectOption('');
  await dash(page).getByRole('combobox', { name: '机器' }).selectOption('mac-test');
  await expect(list(page).locator('td[data-label="步骤"]').first()).toHaveText('—');
  await expect(list(page).locator('td[data-label="harness · 模型"]').filter({ hasNotText: '—' })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('aihub-active-live.png'), fullPage: true });
  await tab(page, '运行态势').click();
  await metric(page, '限流中').locator('.dash-metric-value').click();
  await expect(dash(page).locator('.dash-chip')).toContainText('仅看：限流中');
  await expect(listRows(page)).toHaveCount(6);
  await expect(listRows(page).locator('.pf-tag', { hasText: '限流中' })).toHaveCount(6);
});

test('dev.31 模型与 harness · 现在在跑: per model, its running and rate-limited jobs; a model opens 执行 filtered by it', async ({ page }) => {
  const requests = await openDashboard(page, dashState(), { clientState: { dashboardTab: 'models' } });
  const now = dash(page).getByRole('region', { name: '现在在跑' });
  await expect(now.locator('tbody tr')).toHaveCount(2);
  await expect(now.getByRole('row', { name: /^Pi · glm-5.3/ }).locator('td')).toHaveText(['56', '4']);
  await expect(now.getByRole('row', { name: /^Claude Code · claude-opus-5-5/ }).locator('td')).toHaveText(['28', '2']);
  expect(requests.filter(call => call.path === '/api/dashboard/live').at(-1)?.params).toEqual({ profile: 'default', lens: 'ops' });
  await now.getByRole('button', { name: 'Claude Code · claude-opus-5-5' }).click();
  await expect(tab(page, '执行')).toHaveAttribute('aria-current', 'page');
  await expect(dash(page).getByRole('combobox', { name: '模型' })).toHaveValue('Claude Code · claude-opus-5-5');
  await expect(list(page).locator('td[data-label="harness · 模型"]').filter({ hasNotText: 'Claude Code · claude-opus-5-5' })).toHaveCount(0);
});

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
  for (const width of [2560, 1920, 1440]) await readable(width, 'beside the detail');
});

test('工单详情断网时打开，恢复后自己接着读', async ({ page }) => {
  await openDashboard(page);
  await tab(page, '执行').click();
  await dash(page).getByRole('combobox', { name: '机器' }).selectOption('ci-2');
  const link = await outage(page, url => url.pathname === '/api/dashboard/item');
  await link.during(() => list(page).getByRole('row', { name: /#301/ }).getByRole('button').click());
  const detail = dash(page).getByRole('region', { name: '工单详情' });
  await expect(detail.getByRole('heading', { level: 3 })).toContainText('#301');
  await expect(detail.getByRole('alert')).toHaveCount(0);
  await expect(detail.getByRole('button', { name: '重试' })).toHaveCount(0);
  link.restore();
  await expect(detail).toContainText('的工单正文。', { timeout: 20_000 });
});

test('停着的票在别的主机上，也能读一次进度', async ({ page }) => {
  await openDashboard(page);
  await tab(page, '执行').click();
  await dash(page).getByRole('button', { name: /^暂停 3/ }).click();
  await list(page).getByRole('row', { name: /#700/ }).getByRole('button').click();
  const detail = dash(page).getByRole('region', { name: '工单详情' });
  await detail.getByRole('button', { name: '读取一次进度' }).click();
  await expect(detail.locator('.dash-steps li').first()).toBeVisible();
});

test('a work item\'s detail names its Jira issue, or why it is not filed or not written; one that is not synced says nothing of Jira', async ({ page }, info) => {
  const detail = dash(page).getByRole('region', { name: '工单详情' });
  const jira = detail.locator('dl div').filter({ hasText: /^Jira/ });
  const open = async (state?: DashState) => {
    await openDashboard(page, state);
    await tab(page, '执行').click();
    await dash(page).getByRole('combobox', { name: '机器' }).selectOption('本机');
    await list(page).getByRole('row', { name: /#286/ }).getByRole('button').click();
    await expect(detail).toContainText('的工单正文。');
  };
  await open();
  await expect(jira).toHaveCount(0);
  const url = 'https://example.atlassian.net/browse/PLAT-128';
  for (const [name, value, text] of [
    ['filed', { key: 'PLAT-128', url, error: '' }, 'PLAT-128 ↗'],
    ['filing', { key: '', url: '', error: '' }, '正在建…'],
    ['not-filed', { key: '', url: '', error: '张三的 Jira 登录失效了，要他在设置里重新连接' }, '还没建成：张三的 Jira 登录失效了，要他在设置里重新连接。'],
    ['not-written', { key: 'PLAT-128', url, error: '没有直接到「完成」类的流转' }, 'PLAT-128 ↗没写进去：没有直接到「完成」类的流转。会自动再试。'],
  ] as const) {
    await open(dashState({ jira: value }));
    await expect(jira.locator('dd')).toHaveText(text);
    await expect(jira.getByRole('link')).toHaveCount(value.key ? 1 : 0);
    await page.screenshot({ path: info.outputPath(`dash-jira-${name}.png`) });
  }
  await expect(jira.getByRole('link')).toHaveAttribute('href', url);
  await expect(jira.getByRole('link')).toHaveAttribute('target', '_blank');
});
