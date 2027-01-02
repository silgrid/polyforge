// carries: packages/ui/src/execution/**, packages/ui/src/workflow/**, packages/ui/src/session/**, packages/ui/src/workitem/WorkItemsView.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/pages/work-execution.tsx, apps/desktop/test/butler-fixture.mjs
import { letterText } from '@polyforge/contract';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { bare, ink } from './finger-target.ts';
import { contrasts } from './contrast.ts';
import { signIn } from './page-fixture.ts';
import { cardOf, conversation, longHistory, pane, queueCard, routeHistory, shot, stepCell, stepFlyout, steps as panelSteps, tool, toQueue, toRunning, wake, wokenRun } from './run-world.ts';
import { chooseTheme } from './theme-mist-fixture.ts';

const catalogs = {
  pi: [
    { id: 'glm-5.3', name: 'GLM 5.3', provider: 'zai', efforts: ['off', 'low', 'medium', 'high'] },
    { id: 'deepseek-flash', name: 'DeepSeek Flash', provider: 'deepseek', efforts: ['off'] },
  ],
  claude: [{ id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: ['low', 'medium', 'high'] }],
};
const work = (page: Page) => page.getByRole('region', { name: '工单详情', exact: true });
const ticketButler = (page: Page) => work(page).getByRole('region', { name: '启动智能体', exact: true });
const flyout = (page: Page) => page.getByRole('dialog', { name: /^运行详情/ });
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const header = (maxRework?: number) => ({
  format: 1, lane: 'develop', summary: '开发', ...(maxRework === undefined ? {} : { max_rework: maxRework }),
  steps: [
    { id: 'build', run: 'session', budget: '60m' },
    { id: 'review', run: 'session', budget: '30m', back: ['build'] },
    { id: 'verification', run: 'session' },
    { id: 'publish', run: 'tool:publish' },
  ],
});
const opened = (seq: number, at: string, maxRework?: number) => ({
  seq, at, change: { kind: 'run.opened', lane: { project: 'polyforge', header: header(maxRework) }, settings: {} },
});
const started = (seq: number, at: string, step: string, session: string, model?: string) => ({
  seq, at, change: { kind: 'step.started', step, session, ...(model ? { model } : {}) },
});
const handed = (seq: number, at: string, session: string) => ({ seq, at, change: { kind: 'step.handed_off', session } });
const decision = (seq: number, at: string, action: string, why: string, extra: Record<string, unknown> = {}) => ({
  seq, at, change: { kind: 'decision', action, why, ...extra },
});
const ticket = (wi = 'wi_run473', project = 'polyforge') => ({
  wi, cell: 'default', project, state: 'running', generation: 1, sessionId: 'ticket-butler-473', harness: 'claude', cwd: '/fixture/work',
});
const rowsWith = (pending: unknown[] = [], withTicket = true) => [
  { cell: 'default', project: 'polyforge', pending, ...(withTicket ? { ticket: ticket() } : {}) },
  { cell: 'default', project: 'sandbox', pending: [] },
];
type LedgerRow = { seq: number; at: string; change: Record<string, unknown> };
const defaultRun = (): { run: Record<string, unknown>; ledger: LedgerRow[]; hub: string; project: string } => ({
  hub: 'default', project: 'polyforge',
  run: { wi: 'wi_run473', step: 'review', round: 2, session: 'step-review', lane: { project: 'polyforge', header: header() }, status: 'active', awaiting: 'session' },
  ledger: [
    opened(1, ago(42)),
    started(2, ago(40), 'build', 'step-build-1', 'claude:claude-opus-5-5:high'),
    handed(3, ago(25), 'step-build-1'),
    started(4, ago(24), 'review', 'step-review-1', 'pi:zai/glm-5.3:medium'),
    handed(5, ago(14), 'step-review-1'),
    decision(6, ago(13), 'rework', '3 个阻断问题', { target: 'build', evidence: ['review.md'] }),
    started(7, ago(12), 'build', 'step-build-2', 'claude:claude-opus-5-5:high'),
    handed(8, ago(11), 'step-build-2'),
    started(9, ago(10), 'review', 'step-review', 'claude:claude-opus-5-5:high'),
  ],
});
const workItem = () => ({ id: 'wi_run473', slug: 'polyforge#473', project: 'polyforge', profile: 'default', status: 'running',
  goal: '车道改到本地', bundle_name: 'develop', currentStep: 'review', updatedAt: new Date().toISOString() });

async function resetHost(page: Page, butler: Record<string, unknown> | true = true, extra: Record<string, unknown> = {}) {
  const reset = {
    workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] }],
      cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }] },
    settings: { cells: [], harnessCatalogs: catalogs },
    butler,
    ...extra,
  };
  expect((await page.request.post('/__fixture/reset', { data: reset })).ok()).toBe(true);
}
async function connect(page: Page) {
  await signIn(page);
  await expect(page.getByRole('button', { name: '工单入口', exact: true })).toBeVisible({ timeout: 15_000 });
}
async function openPane(page: Page) {
  if (await tool(page).getAttribute('aria-expanded') !== 'true') await tool(page).click();
  await expect(pane(page)).toBeVisible();
}
async function openConversation(page: Page) {
  await openPane(page);
  await cardOf(page, 'polyforge#473').click();
  await expect(conversation(page).getByRole('heading', { name: /车道改到本地/ })).toBeVisible();
  return conversation(page);
}
async function routeWorkItem(page: Page, row = workItem()) {
  await page.route('**/api/polyforge/work-items**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/polyforge/work-items') {
      return route.fulfill({ json: { pairs: [{ profile: row.profile, project: row.project }], items: [row] } });
    }
    if (url.pathname === `/api/polyforge/work-items/${encodeURIComponent(row.id)}` || url.pathname === `/api/polyforge/work-items/${encodeURIComponent(row.slug)}`) {
      return route.fulfill({ json: { item: { ...row, content: '# 工单\n\n正文。' } } });
    }
    return route.fulfill({ json: { pairs: [], items: [] } });
  });
}
async function openWorkItem(page: Page) {
  if (await tool(page).getAttribute('aria-expanded') === 'true') await tool(page).click();
  await page.getByRole('button', { name: '工单入口', exact: true }).click();
  await page.getByRole('region', { name: '工单列表', exact: true }).getByRole('button', { name: /#473/ }).click();
  const detail = work(page);
  await expect(detail.getByRole('region', { name: '执行步骤', exact: true }).getByRole('tablist', { name: '步骤', exact: true })).toBeVisible();
  return detail;
}
async function refreshRun(page: Page) {
  const streams = await (await page.request.get('/__fixture/streams')).json() as Record<string, { topics?: string[] }>[];
  for (const pageStream of streams) for (const [name, channel] of Object.entries(pageStream)) {
    if (channel.topics?.some(topic => topic.startsWith('run/') || topic.startsWith('butler/'))) {
      expect((await page.request.post('/__fixture/broadcast', { data: { channel: name, event: { epoch: 'e', seq: Math.floor(Math.random() * 1e6) } } })).ok()).toBe(true);
    }
  }
}
const meter = (root: Locator) => root.locator('.session-context-meter');
test.describe.configure({ timeout: 90_000 });
test.use({ viewport: { width: 1440, height: 980 } });

test('步骤条: 默认选中正在跑的步骤并跟随前进，手动点选后不再跟随；四块从上到下，模型不在流程里', async ({ page }) => {
  const initial = defaultRun();
  const state = { current: initial };
  await routeWorkItem(page);
  await resetHost(page, { rows: rowsWith(), runs: { wi_run473: state.current } });
  await page.route('**/api/polyforge/runs/wi_run473?*', route => route.fulfill({ json: { run: state.current.run, ledger: state.current.ledger } }));
  await connect(page);
  const detail = await openWorkItem(page);
  const steps = detail.getByRole('tablist', { name: '步骤', exact: true });
  const review = steps.getByRole('tab', { name: /^审查/ });
  await expect(review).toHaveAttribute('aria-selected', 'true');
  await expect(review).toHaveAttribute('data-state', 'running');
  await expect(review).toContainText(/10 分/);
  const build = steps.getByRole('tab', { name: /^构建/ });
  await expect(build).toHaveAttribute('data-state', 'done');
  await expect(build).toContainText('退回 1 次');
  const pending = steps.getByRole('tab', { name: /^验证/ });
  await expect(pending).toHaveAttribute('data-state', 'pending');
  await expect(pending).toContainText('未开始');
  await expect(pending).not.toContainText('模型未知');
  await expect(steps).not.toContainText('Opus 5.5');
  await expect(detail.getByRole('region', { name: '选中步骤' })).toContainText('Opus 5.5');

  const order = await Promise.all([
    steps.boundingBox(), detail.getByRole('region', { name: '选中步骤' }).boundingBox(),
    detail.locator('.ticket-butler-session').boundingBox(), detail.locator('button.run-running-row').boundingBox(),
    ticketButler(page).getByLabel('消息', { exact: true }).boundingBox(),
  ]);
  for (let index = 1; index < order.length; index++) expect(order[index]!.y).toBeGreaterThan(order[index - 1]!.y + 10);

  state.current = {
    ...initial,
    run: { ...initial.run, step: 'verification', session: 'step-verification' },
    ledger: [
      ...initial.ledger,
      handed(10, ago(9), 'step-review'),
      decision(11, ago(8), 'next', '进入验证', { target: 'verification' }),
      started(12, ago(7), 'verification', 'step-verification', 'pi:zai/glm-5.3:high'),
    ],
  };
  await refreshRun(page);
  const verification = steps.getByRole('tab', { name: /^验证/ });
  await expect(verification).toHaveAttribute('aria-selected', 'true');
  await expect(verification).toHaveAttribute('data-state', 'running');
  await expect(detail.getByRole('region', { name: '选中步骤' })).toContainText('验证');

  await build.click();
  await expect(build).toHaveAttribute('aria-selected', 'true');
  state.current = {
    ...state.current,
    run: { ...state.current.run, step: 'publish', session: '' },
    ledger: [
      ...state.current.ledger,
      handed(13, ago(6), 'step-verification'),
      decision(14, ago(5), 'next', '进入发布', { target: 'publish' }),
      { seq: 15, at: ago(4), change: { kind: 'tool.started', tool: 'publish' } },
    ],
  };
  await refreshRun(page);
  const publish = steps.getByRole('tab', { name: /^发布/ });
  await expect(publish).toHaveAttribute('data-state', 'running');
  await expect(build).toHaveAttribute('aria-selected', 'true');
  await expect(publish).toHaveAttribute('aria-selected', 'false');
  await expect(detail.getByRole('region', { name: '选中步骤' })).toContainText('构建');
});

test('单步设置: 只显示选中步骤，四条 override 写入与原格式相同，Esc 只关内部层', async ({ page }) => {
  await routeWorkItem(page);
  await resetHost(page);
  await connect(page);
  const detail = await openWorkItem(page);
  const steps = detail.getByRole('tablist', { name: '步骤', exact: true });
  await steps.getByRole('tab', { name: /^验证/ }).click();
  const settings = detail.getByRole('region', { name: '步骤设置', exact: true });
  await settings.getByRole('button', { name: /^下一轮/ }).click();
  await expect(settings.getByRole('table')).toHaveCount(0);
  await expect(settings.locator('[data-step]')).toHaveCount(1);
  const verification = settings.locator('[data-step="verification"]');
  await expect(verification).toBeVisible();

  await verification.getByRole('button', { name: '选择 Harness', exact: true }).click();
  await page.getByRole('option', { name: 'Claude Code', exact: true }).click();
  await expect(verification.getByRole('button', { name: '选择 Harness', exact: true })).toHaveText('Claude Code');
  await steps.getByRole('tab', { name: /^构建/ }).click();
  await steps.getByRole('tab', { name: /^审查/ }).click();
  await steps.getByRole('tab', { name: /^验证/ }).click();
  await settings.getByRole('button', { name: /^下一轮/ }).click();
  await expect(verification.getByRole('button', { name: '选择 Harness', exact: true })).toHaveText('Pi');
  await verification.getByRole('button', { name: '选择模型', exact: true }).click();
  await expect(page.locator('.session-option-menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.session-option-menu')).toHaveCount(0);
  await expect(detail).toBeVisible();
  await verification.getByRole('button', { name: '添加备用模型', exact: true }).click();
  await expect(page.getByRole('group', { name: '添加备用模型', exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('desktop-run-view-menu.png') });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('group', { name: '添加备用模型', exact: true })).toHaveCount(0);
  await expect(detail).toBeVisible();

  await verification.getByRole('button', { name: '选择 Harness', exact: true }).click();
  await page.getByRole('option', { name: 'Claude Code', exact: true }).click();
  await verification.getByRole('button', { name: '选择模型', exact: true }).click();
  await page.getByRole('option', { name: /Opus 5\.5/ }).click();
  await expect(verification.getByRole('status')).toHaveText('已保存，下一次派发起生效');
  await expect(verification.getByRole('button', { name: '选择模型', exact: true })).toContainText('Opus 5.5');
  const effort = verification.getByRole('button', { name: '选择 Effort', exact: true });
  await effort.click();
  await page.getByRole('option', { name: '高', exact: true }).click();
  await expect(effort).toHaveText('Effort 高');
  await verification.getByRole('button', { name: '添加备用模型', exact: true }).click();
  await page.getByRole('group', { name: '添加备用模型', exact: true }).getByRole('checkbox', { name: /^GLM 5\.3/ }).check();
  await page.keyboard.press('Enter');
  await expect(verification).toContainText('备用');
  await verification.getByRole('switch', { name: '跳过 验证' }).check();
  await expect(verification.getByRole('status')).toHaveText('已设为跳过');
  const saved = (await (await page.request.get('/__fixture/butler')).json() as Record<string, unknown>[])
    .filter(write => write.wi === 'wi_run473');
  expect(saved.map(({ step, action, models }) => ({ step, action, models }))).toEqual([
    { step: 'verification', action: 'models', models: [{ harness: 'claude', model: 'claude-opus-5-5' }] },
    { step: 'verification', action: 'models', models: [{ harness: 'claude', model: 'claude-opus-5-5', effort: 'high' }] },
    { step: 'verification', action: 'models', models: [{ harness: 'claude', model: 'claude-opus-5-5', effort: 'high' }, { harness: 'pi', model: 'zai/glm-5.3' }] },
    { step: 'verification', action: 'skip', models: undefined },
  ]);
  await verification.getByRole('button', { name: /^删除 GLM 5\.3/ }).click();
  await expect(page.getByRole('dialog', { name: '删除模型？' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: '删除模型？' })).toHaveCount(0);
  await expect(detail).toBeVisible();
  await expect(detail.getByRole('region', { name: '选中步骤' })).toContainText('未设上限');
});

test('票管家输入框: 输入只发到票管家会话；步骤浮框只读，Esc 只关一层并归还焦点', async ({ page }) => {
  await routeWorkItem(page);
  await resetHost(page);
  await connect(page);
  const detail = await openWorkItem(page);
  const butler = ticketButler(page);
  await expect(butler).toContainText('票管家正在推进。');
  const input = butler.getByLabel('消息', { exact: true });
  await expect(input).toBeVisible();
  const sent: { id: string; message: string }[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (request.method() === 'POST' && /^\/api\/agent\/[^/]+$/.test(url.pathname)) {
      const body = request.postDataJSON() as { type?: string; message?: string };
      if (body.type === 'prompt') sent.push({ id: decodeURIComponent(url.pathname.split('/').at(-1)!), message: body.message ?? '' });
    }
  });
  await input.fill('先别合并');
  await input.press('Enter');
  await expect.poll(() => sent).toEqual([{ id: 'ticket-butler-473', message: '先别合并' }]);

  const runningRow = detail.getByRole('button', { name: /正在运行的步骤/ });
  await runningRow.click();
  const popover = page.locator('.run-step-popover:visible');
  await expect(popover).toBeVisible();
  const record = popover.getByRole('region', { name: '步骤记录', exact: true });
  await expect(record).toContainText('正在写 syncFactory 的测试。');
  await expect(popover.locator('textarea')).toHaveCount(0);
  await meter(record).click();
  await expect(page.locator('.session-context-detail[popover]:popover-open')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('desktop-run-view-popover.png') });
  await page.keyboard.press('Escape');
  await expect(page.locator('.session-context-detail[popover]:popover-open')).toHaveCount(0);
  await expect(popover).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(popover).toBeHidden();
  await expect(detail).toBeVisible();
  await expect(runningRow).toBeFocused();
});

test('步骤浮框: 它派出去的子 agent 要你确认时，在只读的浮框里答', async ({ page }) => {
  await routeWorkItem(page);
  await resetHost(page, true, { sessions: [{ id: 'by-step', name: '核对两处说法', harness: 'pi', cwd: '/fixture/work', context: [], startedBy: 'step-review',
    fromStep: { run: 'polyforge#473', step: 'review' }, running: true }] });
  await connect(page);
  expect((await page.request.post('/__fixture/dialog', { data: { id: 'by-step', dialog: { id: 'lint', method: 'confirm', title: '运行这条命令？', message: 'npm run lint' } } })).ok()).toBe(true);
  await (await openWorkItem(page)).getByRole('button', { name: /正在运行的步骤/ }).click();
  const popover = page.locator('.run-step-popover:visible'), asked = popover.locator('.session-dialog').filter({ hasText: '子代理「核对两处说法」' });
  await expect(asked).toContainText('npm run lint', { timeout: 15_000 });
  await expect(popover.locator('textarea')).toHaveCount(0);
  const answered = page.waitForRequest(request => request.method() === 'POST' && request.url().includes('by-step'));
  await asked.getByRole('button', { name: '允许' }).click();
  await answered;
  await expect(asked).toHaveCount(0);
});

test('票管家输入框: 没有票管家会话时写明尚未开始且无输入框；工具步骤的运行行不可点', async ({ page }) => {
  const runs = {
    wi_run473: {
      hub: 'default', project: 'polyforge',
      run: { wi: 'wi_run473', step: 'publish', round: 1, lane: { project: 'polyforge', header: header() }, status: 'active', awaiting: 'tool' },
      ledger: [
        opened(1, ago(20)),
        started(2, ago(19), 'build', 'step-build-1', 'claude:claude-opus-5-5:high'),
        handed(3, ago(10), 'step-build-1'),
        decision(4, ago(9), 'next', '进入发布', { target: 'publish' }),
        { seq: 5, at: ago(8), change: { kind: 'tool.started', tool: 'publish' } },
      ],
    },
  };
  await routeWorkItem(page);
  await resetHost(page, { rows: rowsWith([], false), runs });
  await connect(page);
  const detail = await openWorkItem(page);
  const butler = ticketButler(page);
  await expect(butler).toContainText('启动智能体会话还没开始');
  await expect(butler.getByLabel('消息', { exact: true })).toHaveCount(0);
  await expect(detail.getByRole('button', { name: /正在运行的步骤/ })).toHaveCount(0);
  await expect(detail.locator('.run-running-row')).toContainText('正在运行的步骤 发布');
});

test('上下文用量: 未上报时两种嵌入会话都可见「用量未报告」', async ({ page }) => {
  await routeWorkItem(page);
  await resetHost(page);
  await connect(page);
  const detail = await openWorkItem(page);
  const butler = ticketButler(page);
  await expect(butler.getByText('用量未报告')).toBeVisible();
  await detail.getByRole('button', { name: /正在运行的步骤/ }).click();
  const record = page.locator('.run-step-popover:visible').getByRole('region', { name: '步骤记录', exact: true });
  await expect(record.getByText('用量未报告')).toBeVisible();
});

test('上下文用量: 两种嵌入会话上报 1,200 / 100,000 时显示 1.2%', async ({ page }) => {
  const usage = { usedTokens: 1200, contextWindow: 100000 };
  await routeWorkItem(page);
  await resetHost(page, { rows: rowsWith(), usage: {
    'ticket-butler-473': usage, 'step-review': usage,
  } });
  await connect(page);
  const detail = await openWorkItem(page);
  const butler = ticketButler(page);
  await detail.getByRole('button', { name: /正在运行的步骤/ }).click();
  const record = page.locator('.run-step-popover:visible').getByRole('region', { name: '步骤记录', exact: true });
  for (const meter of [butler.locator('.session-composer .session-context-meter'), record.locator('.session-context-meter')]) {
    await expect(meter).toContainText('1.2%');
    await expect(meter).toContainText('1,200 / 100,000');
  }
});

function rejectedRun() {
  return {
    hub: 'default', project: 'polyforge',
    run: { wi: 'wi_run473', step: 'build', round: 1, lane: { project: 'polyforge', header: header(0) }, status: 'needs_owner', awaiting: 'owner' },
    ledger: [
      opened(1, ago(30), 0),
      started(2, ago(28), 'build', 'step-review', 'claude:claude-opus-5-5:high'),
      handed(3, ago(15), 'step-review'),
      decision(4, ago(14), 'accept', '送验'),
      decision(5, ago(13), 'rework', '缺证据', { target: 'build', evidence: ['report.txt'], perOwner: '再看一遍' }),
    ],
  };
}
const pendingAsk = [{ id: 'q473', at: new Date().toISOString(), slug: 'polyforge#473', step: 'build', title: '发布前要跑冒烟测试吗？',
  body: '步骤搁置并留言。', options: [{ id: 'yes', label: '跑一遍', recommended: true }] }];

async function preserved(detail: Locator, page: Page) {
  const selected = detail.getByRole('region', { name: '选中步骤' });
  await expect(selected.getByRole('list', { name: '整张工单决定' })).toContainText('送验');
  await expect(selected.getByRole('list', { name: '决定台账' })).toContainText('缺证据');
  await expect(selected.getByRole('list', { name: '决定台账' })).toContainText('report.txt');
  await expect(selected.getByRole('list', { name: '决定台账' })).toContainText('再看一遍');
  const startFact = selected.locator('.run-step-fact', { hasText: '开始' });
  await expect(startFact.locator('time')).toHaveText(/\d{2}-\d{2} \d{2}:\d{2}/);
  const waitingTab = detail.getByRole('tablist', { name: '步骤', exact: true }).getByRole('tab', { name: /^构建/ });
  await expect(waitingTab).toContainText('等你答复');
  await expect(waitingTab.locator('.run-step-dot')).toHaveText('!');
  await expect(selected).toContainText('最多 1 小时');
  await expect(selected).toContainText('第 1 轮');
  await expect(detail).not.toContainText('执行人');
  await expect(detail.getByRole('button', { name: '打开运行工单' })).toBeVisible();
  await selected.getByRole('button', { name: '查看会话', exact: true }).click();
  const popover = page.locator('.run-step-popover:visible');
  await expect(popover).toBeVisible();
  await expect(popover.getByRole('region', { name: '步骤记录', exact: true })).toContainText('正在写 syncFactory 的测试。');
  await page.keyboard.press('Escape');
  await expect(popover).toBeHidden();
  await expect(detail.getByText('active', { exact: true })).toHaveCount(0);
  await expect(detail.getByText(/· build · 第 1 轮$/)).toHaveCount(0);
  await expect(detail.getByRole('button', { name: /查看 .* 会话/ })).toHaveCount(0);
}

test('保留的信息: 工单页显示整票决定、时间预算与历次会话', async ({ page }) => {
  await routeWorkItem(page);
  await resetHost(page, { rows: rowsWith(pendingAsk), runs: { wi_run473: rejectedRun() } });
  await connect(page);
  const detail = await openWorkItem(page);
  await preserved(detail, page);
});

test('整票决定里，用户自己按的暂停写「暂停」，停下来问人的写「停下问你」', async ({ page }) => {
  await routeWorkItem(page);
  const run = rejectedRun();
  await resetHost(page, { runs: { wi_run473: { ...run, ledger: [
    ...run.ledger.slice(0, 3),
    decision(4, ago(14), 'park', '要你定范围'),
    decision(5, ago(13), 'park', 'owner 暂停', { held: true }),
  ] } } });
  await connect(page);
  const whole = (await openWorkItem(page)).getByRole('list', { name: '整张工单决定' });
  await expect(whole.locator('strong')).toHaveText(['暂停', '停下问你']);
  await expect(whole.locator('p')).toHaveText(['用户暂停', '要你定范围']);
});

test('停下等人的步骤：圆点和小字同色，超时的进度条也是；提问只有一层框；执行步骤的标题没有底色横线，和正文左边对齐', async ({ page }) => {
  await routeWorkItem(page);
  await resetHost(page, { rows: rowsWith(pendingAsk), runs: { wi_run473: { ...rejectedRun(),
    ledger: [opened(1, ago(6100), 0), started(2, ago(6000), 'build', 'step-review', 'claude:claude-opus-5-5:high')] } } });
  await connect(page);
  const detail = await openWorkItem(page);
  const tab = detail.getByRole('tab', { name: /^构建/ });
  await expect(tab).toContainText('等你答复');
  const colour = (target: Locator, name: 'color' | 'backgroundColor' = 'color') => target.evaluate((node, key) => getComputedStyle(node)[key], name);
  const amber = await colour(tab.locator('.run-step-dot'));
  expect(await colour(tab.locator('small'))).toBe(amber);
  expect(await colour(detail.locator('.run-step-progress i'), 'backgroundColor')).toBe(amber);
  const ask = detail.locator('.butler-ask');
  await expect(ask.getByRole('button', { name: /跑一遍/ })).toBeVisible();
  expect(await bare(ask)).toBe(false);
  expect(await bare(ask.locator('xpath=..'))).toBe(true);
  expect(await ask.getByRole('button', { name: /跑一遍/ }).evaluate(node => getComputedStyle(node).borderTopStyle)).toBe('solid');
  const section = detail.getByRole('region', { name: '执行步骤', exact: true });
  expect(await bare(section.locator(':scope > header'))).toBe(true);
  expect((await ink(section.getByRole('heading', { name: '执行步骤' }))).left).toBeCloseTo((await section.locator('.work-execution-body').evaluate(node =>
    node.getBoundingClientRect().left + parseFloat(getComputedStyle(node).paddingLeft))), 0);
});

test('接手中的卡片: 依次显示正在开跑和排队中，开跑后换成一张正常卡片并可打开工单', async ({ page }) => {
  type Card = { key: string; wi: string; profile: string; workspace: string; project: string; slug: string;
    status: string; group: string; waiting?: 'taking' | 'waiting'; goal: string; step?: string };
  const submitted = (marker: 'taking' | 'waiting'): Card[] => [{
    key: 'wi:default:wi_take', wi: 'wi_take', slug: 'polyforge#477', profile: 'default', workspace: '/fixture/work',
    project: 'polyforge', status: 'queued', group: 'queue', waiting: marker, goal: '接手票',
  }];
  const running: Card = { key: 'wi:default:wi_take', wi: 'wi_take', slug: 'polyforge#477', profile: 'default',
    workspace: '/fixture/work', project: 'polyforge', status: 'running', group: 'running', goal: '接手票', step: 'review' };
  let cards: Card[] = submitted('taking');
  await routeWorkItem(page, { id: 'wi_take', slug: 'polyforge#477', project: 'polyforge', profile: 'default', status: 'ready',
    goal: '接手票', bundle_name: 'develop', currentStep: 'review', updatedAt: new Date().toISOString() });
  await resetHost(page, { rows: rowsWith(), cards: [], analyses: [] });
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards, failures: [] } }));
  await page.route('**/api/polyforge/runs/wi_take?*', route => route.fulfill({ status: 404, json: { error: 'Run not open: wi_take' } }));
  await connect(page);
  await openPane(page);
  await toQueue(page);
  const card = pane(page).getByRole('button', { name: /polyforge#477/ });
  const refresh = pane(page).getByRole('button', { name: /^刷新/ });
  await expect(card).toHaveCount(1);
  await expect(queueCard(page, 'polyforge#477')).toContainText('正在启动');
  await page.screenshot({ path: test.info().outputPath('desktop-taking-cards.png') });
  await card.click();
  let detail = flyout(page);
  await expect(detail.getByText('正在启动', { exact: true })).toBeVisible();
  await expect(detail.getByRole('alert')).toHaveCount(0);
  await expect(detail.getByRole('button', { name: '打开工单' })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('desktop-taking-flyout.png') });
  await detail.getByRole('button', { name: '打开工单' }).click();
  await expect(page.getByRole('region', { name: '工单详情', exact: true })).toContainText('#477 接手票');
  await openPane(page);
  await toQueue(page);
  if (await flyout(page).count()) await flyout(page).getByRole('button', { name: '关闭运行详情' }).click();
  cards = submitted('waiting');
  await refresh.click();
  await expect(card).toHaveCount(1);
  await expect(queueCard(page, 'polyforge#477')).toContainText('排队中');
  await card.click();
  detail = flyout(page);
  await expect(detail.getByRole('status')).toHaveText('排队中');
  await expect(detail.getByRole('button', { name: '打开工单' })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('desktop-waiting-flyout.png') });
  await detail.getByRole('button', { name: '关闭运行详情' }).click();
  cards = [running];
  await refresh.click();
  await expect(card).toHaveCount(0);
  await toRunning(page);
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('运行中');
  await expect(card).toContainText('审查');
  await expect(card).not.toContainText('正在启动');
  await expect(card).not.toContainText('排队中');
  await expect(pane(page).getByRole('button', { name: /polyforge#477/ })).toHaveCount(1);
});


const bodyRow = (ticketRow?: unknown, ended?: unknown[]) => ({ rows: [{ cell: 'default', project: 'polyforge', pending: [],
  ...(ticketRow ? { ticket: ticketRow } : {}), ...(ended ? { ended } : {}) }], handoverThreshold: 600000 });

test('票管家会话在开始时出现，票结束后标成已归档，还能接着聊', async ({ page }) => {
  await routeWorkItem(page);
  await resetHost(page, true, { sessions: [{ id: 'ticket-archive', harness: 'claude', name: '票管家的会话', cwd: '/fixture/work' }] });
  let phase: 'none' | 'taking' | 'ended' = 'none';
  await page.route(/\/api\/butler\?.*wi=/, route => route.fulfill({ json: bodyRow(
    phase === 'taking' ? ticket() : undefined,
    phase === 'ended' ? [{ wi: 'wi_run473', sessionId: 'ticket-archive', harness: 'claude', cwd: '/fixture/work' }] : undefined,
  ) }));
  await connect(page);
  await openWorkItem(page);
  await expect(ticketButler(page)).toContainText('启动智能体会话还没开始');
  phase = 'taking';
  await refreshRun(page);
  await expect(ticketButler(page).getByLabel('消息', { exact: true })).toBeVisible({ timeout: 6000 });
  phase = 'ended';
  await refreshRun(page);
  await expect(ticketButler(page)).toContainText('已归档');
  await expect(ticketButler(page).getByRole('region', { name: '启动智能体会话', exact: true })).toBeVisible();
  await expect(ticketButler(page).getByLabel('消息', { exact: true })).toBeEnabled();
  await expect(ticketButler(page).getByRole('button', { name: '重启启动智能体', exact: true })).toHaveCount(0);
});

test('票管家重启被拒时保留会话并单独显示主机原因', async ({ page }) => {
  await routeWorkItem(page);
  await resetHost(page);
  await page.route('**/api/butler/default/polyforge/restart', route => route.fulfill({ status: 409, json: { error: '管家正忙' } }));
  await connect(page);
  await openWorkItem(page);
  await expect(ticketButler(page).getByLabel('消息', { exact: true })).toBeVisible();
  await ticketButler(page).getByRole('button', { name: '重启启动智能体', exact: true }).click();
  await expect(ticketButler(page).getByRole('alert')).toContainText('无法重启启动智能体：管家正忙');
  await expect(ticketButler(page).getByLabel('消息', { exact: true })).toBeVisible();
});

test('票管家重读失败时保留已打开的会话和输入框，成功后清掉错误', async ({ page }) => {
  await routeWorkItem(page);
  await resetHost(page);
  await connect(page);
  const detail = await openWorkItem(page);
  const butler = ticketButler(page);
  const input = butler.getByLabel('消息', { exact: true });
  await expect(input).toBeVisible();
  await input.fill('还没发出去的文字');
  let fail = true;
  await page.route(/\/api\/butler\?.*wi=wi_run473/, route => fail
    ? route.fulfill({ status: 503, json: { error: '读不到' } })
    : route.continue());
  await refreshRun(page);
  await expect(butler.getByRole('alert')).toContainText('无法读取启动智能体：读不到');
  await expect(butler).toContainText('票管家正在推进。');
  await expect(input).toBeVisible();
  await expect(input).toHaveValue('还没发出去的文字');
  await expect(detail.locator('.run-running-row')).toHaveCount(1);
  fail = false;
  await refreshRun(page);
  await expect(butler.getByRole('alert')).toHaveCount(0);
  await expect(input).toBeVisible();
  await expect(input).toHaveValue('还没发出去的文字');
});

test('票管家读取失败时正在运行的步骤仍可点且只显示一份', async ({ page }) => {
  await routeWorkItem(page);
  await resetHost(page);
  await page.route(/\/api\/butler\?.*wi=/, route => route.fulfill({ status: 503, json: { error: '读不到' } }));
  await connect(page);
  const detail = await openWorkItem(page);
  await expect(ticketButler(page).getByRole('alert')).toBeVisible();
  await expect(detail.locator('.run-running-row')).toHaveCount(1);
  const running = detail.getByRole('button', { name: /正在运行的步骤/ });
  await expect(running).toBeVisible({ timeout: 3000 });
  await running.click();
  await expect(page.locator('.run-step-popover:visible')).toBeVisible();
});

test('步骤浮框点外面关闭且同时只开一个', async ({ page }) => {
  await routeWorkItem(page);
  await resetHost(page);
  await connect(page);
  const detail = await openWorkItem(page);
  await detail.getByRole('button', { name: /正在运行的步骤/ }).click();
  await expect(page.locator('.run-step-popover:visible')).toBeVisible();
  await page.mouse.click(20, 400);
  await expect(page.locator('.run-step-popover:visible')).toHaveCount(0, { timeout: 2000 });
  const selected = detail.getByRole('region', { name: '选中步骤' });
  await selected.locator('summary', { hasText: '历次会话' }).click();
  await selected.getByRole('button', { name: /^第 1 次 · (\d{4}-)?\d{2}-\d{2} \d{2}:\d{2}$/ }).click();
  await expect(page.locator('.run-step-popover:visible')).toHaveCount(1);
  await expect(page.locator('.run-step-popover:visible').getByRole('region', { name: '步骤记录', exact: true })).toBeVisible();
});

test('步骤设置随正在运行或当前步骤变化重读', async ({ page }) => {
  const initial = defaultRun();
  const state: { current: typeof initial; status: 'pending' | 'in_progress' } = { current: initial, status: 'pending' };
  await routeWorkItem(page);
  await resetHost(page, { rows: rowsWith(), runs: { wi_run473: initial } });
  await page.route('**/api/polyforge/runs/wi_run473?*', route => route.fulfill({ json: { run: state.current.run, ledger: state.current.ledger } }));
  let overrideReads = 0;
  await page.route('**/api/polyforge/override?*', route => {
    overrideReads++;
    return route.fulfill({ json: { view: { wi: 'wi_run473', posture: 'running', steps: [
      { id: 'review', status: state.status === 'pending' ? 'in_progress' : 'done', skippable: false, canOverrideModels: true,
        effective: ['claude:claude-opus-5-5:high'], source: 'bundle develop' },
      { id: 'verification', status: state.status, skippable: true, canOverrideModels: true,
        effective: ['pi:zai/glm-5.3:medium'], source: 'host.default_models' },
    ] } } });
  });
  await connect(page);
  const detail = await openWorkItem(page);
  const reviewRow = detail.locator('[data-step="review"]');
  await expect(reviewRow).toHaveAttribute('aria-current', 'step');
  state.status = 'in_progress';
  state.current = { ...initial, run: { ...initial.run, step: 'verification' }, ledger: [...initial.ledger,
    handed(10, ago(9), 'step-review'), decision(11, ago(8), 'next', '进入验证', { target: 'verification' }),
    started(12, ago(7), 'verification', 'step-verification')] };
  await refreshRun(page);
  const row = detail.locator('[data-step="verification"]');
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute('aria-current', 'step');
  await row.getByRole('button', { name: /^下一轮/ }).click();
  await expect(row.getByRole('switch')).toBeDisabled({ timeout: 4000 });
  expect(overrideReads).toBeLessThanOrEqual(2);
});

test('票结束时已打开的详情跟着变：run 主题的 ticket.removed 事件触发重读，详情保持打开，输入框还在', async ({ page }) => {
  await routeWorkItem(page);
  await resetHost(page, true, { sessions: [{ id: 'ticket-archive', harness: 'claude', name: '票管家的会话', cwd: '/fixture/work' }] });
  let ended = false;
  await page.route(/\/api\/butler\?.*wi=wi_run473/, route => route.fulfill({ json: ended
    ? bodyRow(undefined, [{ wi: 'wi_run473', sessionId: 'ticket-archive', harness: 'claude', cwd: '/fixture/work' }])
    : bodyRow(ticket()) }));
  await connect(page);
  const detail = await openWorkItem(page);
  const butler = ticketButler(page);
  await expect(butler.getByLabel('消息', { exact: true })).toBeVisible();
  ended = true;
  const streams = await (await page.request.get('/__fixture/streams')).json() as Record<string, { topics?: string[] }>[];
  let sent = 0;
  for (const pageStream of streams) for (const [name, channel] of Object.entries(pageStream)) {
    if (!channel.topics?.includes('run/default/wi_run473')) continue;
    sent++;
    expect((await page.request.post('/__fixture/broadcast', { data: { channel: name,
      event: { epoch: 'e', seq: 900 + sent, topic: 'run/default/wi_run473', kind: 'ticket.removed', data: { wi: 'wi_run473' } } } })).ok()).toBe(true);
  }
  expect(sent).toBeGreaterThan(0);
  await expect(butler).toContainText('已归档');
  await expect(butler.getByLabel('消息', { exact: true })).toBeEnabled();
  await expect(detail).toBeVisible();
});


test('步骤条: 六步在 780 宽不横向滚动，键盘左右切换步骤，退回过的步骤只写退回次数', async ({ page }) => {
  const sixHeader = { format: 1, lane: 'develop', summary: '开发', steps: [
    { id: 'build', run: 'session', budget: '60m' },
    { id: 'review', run: 'session', budget: '30m', back: ['build'] },
    { id: 'sync', run: 'session' },
    { id: 'verification', run: 'session' },
    { id: 'publish', run: 'tool:publish' },
    { id: 'merge', run: 'tool:merge' },
  ] };
  const run = {
    hub: 'default', project: 'polyforge',
    run: { wi: 'wi_run473', step: 'review', round: 1, session: 'step-review', lane: { project: 'polyforge', header: sixHeader },
      status: 'active', awaiting: 'session' },
    ledger: [
      { seq: 1, at: ago(20), change: { kind: 'run.opened', lane: { project: 'polyforge', header: sixHeader }, settings: {} } },
      { seq: 2, at: ago(18), change: { kind: 'step.started', session: 'step-build-1', step: 'build', model: 'claude:claude-opus-5-5:high' } },
      { seq: 3, at: ago(17), change: { kind: 'step.handed_off', session: 'step-build-1' } },
      { seq: 4, at: ago(16), change: { kind: 'decision', action: 'rework', target: 'build', why: '补证据' } },
      { seq: 5, at: ago(15), change: { kind: 'step.started', session: 'step-build-2', step: 'build', model: 'claude:claude-opus-5-5:high' } },
      { seq: 6, at: ago(14), change: { kind: 'step.handed_off', session: 'step-build-2' } },
      { seq: 7, at: ago(13), change: { kind: 'decision', action: 'next', target: 'review', why: '进入审查' } },
      { seq: 8, at: ago(12), change: { kind: 'step.started', session: 'step-review', step: 'review', model: 'claude:claude-opus-5-5:high' } },
    ],
  };
  await routeWorkItem(page);
  await resetHost(page, { rows: rowsWith(), runs: { wi_run473: run } });
  await page.route('**/api/polyforge/runs/wi_run473?*', route => route.fulfill({ json: { run: run.run, ledger: run.ledger } }));
  await connect(page);
  const detail = await openWorkItem(page);
  const steps = detail.getByRole('tablist', { name: '步骤', exact: true });
  const tabs = steps.getByRole('tab');
  await expect(tabs).toHaveCount(6);
  const widths = await tabs.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().width));
  for (const width of widths) expect(Math.abs(width - widths[0]!)).toBeLessThanOrEqual(0.5);
  expect(await steps.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await expect(steps).not.toContainText('Opus 5.5');
  await expect(steps).not.toContainText('GLM 5.3');
  const build = steps.getByRole('tab', { name: /^构建/ });
  await expect(build).toContainText('退回 1 次');
  const review = steps.getByRole('tab', { name: /^审查/ });
  await expect(review).toHaveAttribute('aria-selected', 'true');
  await review.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(build).toHaveAttribute('aria-selected', 'true');
  await expect(build).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(review).toHaveAttribute('aria-selected', 'true');
  await expect(review).toBeFocused();
  await expect(detail.getByRole('region', { name: '选中步骤' })).toContainText('实际模型');
});

test('步骤卡片: 已中断加用时与超时、跳过、未设上限、模型未知；没有步骤在运行时不显示运行行', async ({ page }) => {
  const stateHeader = { format: 1, lane: 'develop', summary: '开发', steps: [
    { id: 'build', run: 'session', budget: '30s' },
    { id: 'review', run: 'session', budget: '60m' },
    { id: 'verification', run: 'session' },
    { id: 'publish', run: 'tool:publish' },
  ] };
  const run = {
    hub: 'default', project: 'polyforge',
    run: { wi: 'wi_run473', step: 'build', round: 1, session: '', lane: { project: 'polyforge', header: stateHeader },
      status: 'active', awaiting: 'session' },
    ledger: [
      { seq: 1, at: ago(20), change: { kind: 'run.opened', lane: { project: 'polyforge', header: stateHeader }, settings: {} } },
      { seq: 2, at: ago(5), change: { kind: 'step.started', session: 'step-build-old', step: 'build' } },
      { seq: 3, at: ago(4), change: { kind: 'step.ended', session: 'step-build-old', cause: 'station_restart' } },
      { seq: 4, at: ago(3), change: { kind: 'step.started', session: 'step-review-old', step: 'review', model: 'pi:zai/glm-5.3:medium' } },
      { seq: 5, at: ago(2), change: { kind: 'step.handed_off', session: 'step-review-old' } },
    ],
  };
  await routeWorkItem(page);
  await resetHost(page, { rows: rowsWith(), runs: { wi_run473: run } });
  await page.route('**/api/polyforge/runs/wi_run473?*', route => route.fulfill({ json: { run: run.run, ledger: run.ledger } }));
  await connect(page);
  const detail = await openWorkItem(page);
  const selected = detail.getByRole('region', { name: '选中步骤' });
  const steps = detail.getByRole('tablist', { name: '步骤', exact: true });
  await steps.getByRole('tab', { name: /^构建/ }).click();
  await expect(selected).toContainText('已中断');
  await expect(selected).toContainText('模型未知');
  await expect(detail.getByRole('tablist', { name: '步骤', exact: true }).getByRole('tab', { name: /^构建/ }).locator('.run-step-dot'))
    .toHaveText('✕');
  await expect(detail).not.toContainText('下次：');
  await expect(selected).toContainText('已超时');
  await expect(selected).toContainText('最多 30 秒');
  expect(await selected.locator('.run-step-progress i').evaluate(el => (el as HTMLElement).style.width)).toBe('100%');
  await expect(detail.locator('.run-running-row')).toHaveCount(0);
  await expect(ticketButler(page).getByLabel('消息', { exact: true })).toBeVisible();
  await steps.getByRole('tab', { name: /^验证/ }).click();
  await expect(selected).toContainText('未开始');
  await expect(selected).toContainText('未设上限');
  await expect(selected.locator('.run-step-progress')).toHaveCount(0);
  await expect(selected).not.toContainText('模型未知');
  await steps.getByRole('tab', { name: /^发布/ }).click();
  await expect(steps.getByRole('tab', { name: /^发布/ })).toHaveAttribute('data-state', 'skipped');
  await expect(selected).toContainText('已跳过');
  await expect(selected.locator('.run-step-progress')).toHaveCount(0);
  await expect(selected.getByRole('button', { name: /^下一轮/ })).toContainText('跳过');
  await steps.getByRole('tab', { name: /^审查/ }).click();
  await expect(selected).toContainText('GLM 5.3');
  await expect(selected).not.toContainText('模型未知');
  await expect(detail.getByText('实际模型', { exact: true })).toHaveCount(1);
});

test('返工后跑过的步骤写着等第 2 轮，仍能打开它上一次的会话', async ({ page }) => {
  const reworkHeader = { format: 1, lane: 'develop', summary: '开发', steps: [
    { id: 'build', run: 'session', budget: '60m' },
    { id: 'review', run: 'session', budget: '30m' },
    { id: 'verification', run: 'session' },
  ] };
  const run = {
    hub: 'default', project: 'polyforge',
    run: { wi: 'wi_run473', step: 'build', round: 1, session: '', lane: { project: 'polyforge', header: reworkHeader },
      status: 'active', awaiting: 'owner' },
    ledger: [
      { seq: 1, at: ago(10), change: { kind: 'run.opened', lane: { project: 'polyforge', header: reworkHeader }, settings: {} } },
      { seq: 2, at: ago(8), change: { kind: 'step.started', session: 'step-review', step: 'build', model: 'claude:claude-opus-5-5:high' } },
      { seq: 3, at: ago(6), change: { kind: 'step.handed_off', session: 'step-review' } },
      { seq: 4, at: ago(5), change: { kind: 'decision', action: 'rework', target: 'build', why: '缺证据' } },
    ],
  };
  await routeWorkItem(page);
  await resetHost(page, { rows: rowsWith(), runs: { wi_run473: run } });
  await page.route('**/api/polyforge/runs/wi_run473?*', route => route.fulfill({ json: { run: run.run, ledger: run.ledger } }));
  await connect(page);
  const detail = await openWorkItem(page);
  const steps = detail.getByRole('tablist', { name: '步骤', exact: true });
  await steps.getByRole('tab', { name: /^构建/ }).click();
  const selected = detail.getByRole('region', { name: '选中步骤' });
  await expect(selected).toContainText('等第 2 轮');
  await expect(steps.getByRole('tab', { name: /^审查/ })).toHaveAccessibleName('审查 未开始');
  await selected.getByRole('button', { name: '查看会话', exact: true }).click();
  const popover = page.locator('.run-step-popover:visible');
  await expect(popover).toBeVisible();
  await expect(popover.getByRole('region', { name: '步骤记录', exact: true })).toContainText('正在写 syncFactory 的测试。');
});

test('等待管家不单独占需要人处理块，整票决定收在步骤卡片下面', async ({ page }) => {
  const run = {
    hub: 'default', project: 'polyforge',
    run: { wi: 'wi_run473', step: 'build', round: 1, session: 'step-review', lane: { project: 'polyforge', header: header() },
      status: 'active', awaiting: 'butler' },
    ledger: [
      { seq: 1, at: ago(10), change: { kind: 'run.opened', lane: { project: 'polyforge', header: header() }, settings: {} } },
      { seq: 2, at: ago(9), change: { kind: 'step.started', session: 'step-review', step: 'build', model: 'claude:claude-opus-5-5:high' } },
      { seq: 3, at: ago(8), change: { kind: 'step.handed_off', session: 'step-review' } },
      { seq: 4, at: ago(7), change: { kind: 'decision', action: 'accept', why: '送验' } },
    ],
  };
  await routeWorkItem(page);
  await resetHost(page, { rows: rowsWith(), runs: { wi_run473: run } });
  await page.route('**/api/polyforge/runs/wi_run473?*', route => route.fulfill({ json: { run: run.run, ledger: run.ledger } }));
  await connect(page);
  const detail = await openWorkItem(page);
  await expect(detail.getByRole('region', { name: '需要人处理' })).toHaveCount(0);
  await expect(detail.getByText('等待管家', { exact: true })).toHaveCount(0);
  const selected = detail.getByRole('region', { name: '选中步骤' });
  await expect(selected.getByRole('list', { name: '整张工单决定' })).toContainText('送验');
  const [card, whole] = await Promise.all([
    selected.locator('.run-step-card').boundingBox(),
    selected.locator('.run-step-more', { hasText: '整张工单决定' }).boundingBox(),
  ]);
  expect(whole!.y).toBeGreaterThanOrEqual(card!.y + card!.height);
});

const reviewer = '0faf1898-ea66-41bb-8a09-6fa48381bdee';
const addresses = `## 地址簿\n\n| 成员 | 地址 | 职责 |\n| --- | --- | --- |\n| review | agent:${reviewer}@localhost | 审查代码 |`;
const from = (root: Locator, who: string) => root.locator('.session-message[data-role="user"]').filter({ has: root.page().getByRole('heading', { name: who, exact: true }) });

test('票管家会话: 左边是 AI，右边每条输入写明是谁；系统的写成一句话，点开看原文、复制、收起；你发的写「你」', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const at = Date.now() - 60_000;
  const handed = wake('step.handed_off', { step: 'build', round: 1, seq: 3, status: 'active' });
  const handbook = `---\nname: butler-ticket\n---\n\n# 票管家手册\n\n${addresses}`;
  await routeWorkItem(page);
  await resetHost(page);
  await routeHistory(page, 'ticket-butler-473', [
    { role: 'user', text: `${handbook}\n\n${handed}`, timestamp: at },
    { role: 'assistant', text: '核对过交接，派审查。' },
    { role: 'user', requestId: 'm-1', timestamp: at, text: letterText({ id: 'm-1', from: `session:${reviewer}`, source: 'step' }, '缺一条测试，已退回。') },
    { role: 'user', requestId: 'r-1', timestamp: at, text: '审查还要多久？' },
    { role: 'user', text: '主机换了写法的内容' },
  ]);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/agent/ticket-butler-473', async route => {
    const body = route.request().method() === 'POST' ? route.request().postDataJSON() as { type?: string } : {};
    if (body.type === 'prompt') await gate;
    await route.continue();
  });
  await connect(page);
  const butler = await openConversation(page);
  const event = from(butler, '系统 · 步骤交接');
  await expect(event.locator('.session-message-text')).toHaveText('构建第 1 轮交接完成。');
  await expect(event.locator('time')).toHaveText(/^\d\d:\d\d$/);
  await expect(from(butler, '系统 · 启动智能体手册')).toContainText('手册和通讯录');
  await expect(from(butler, '审查').locator('.session-markdown')).toHaveText('缺一条测试，已退回。');
  await expect(from(butler, '你').locator('.session-message-text')).toHaveText('审查还要多久？');
  await expect(from(butler, '系统 · 输入').locator('.session-message-text')).toHaveText('主机换了写法的内容');
  await expect(from(butler, '系统 · 输入').locator('time')).toHaveCount(0);
  await expect(butler.getByText(/系统通知|派发说明/)).toHaveCount(0);

  await expect(butler).not.toContainText('"kind"');
  await event.getByRole('button', { name: '查看原文' }).click();
  await expect(event.locator('pre')).toHaveText(handed);
  await event.getByRole('button', { name: '复制', exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(handed);
  await event.getByRole('button', { name: '收起' }).click();
  await expect(event.locator('pre')).toHaveCount(0);

  const box = async (root: Locator) => (await root.boundingBox())!;
  const reply = butler.locator('.session-message[data-role="assistant"]').first();
  const column = await box(butler.locator('.session-transcript').first());
  expect((await box(reply)).x - column.x).toBeLessThanOrEqual(24);
  const colours = [];
  for (const who of ['系统 · 步骤交接', '审查', '你']) {
    const bubble = from(butler, who).locator('.session-message-body'), { x, width } = await box(bubble);
    expect(column.x + column.width - x - width).toBeLessThanOrEqual(24);
    expect(x - column.x).toBeGreaterThan(24);
    colours.push(await bubble.evaluate(el => getComputedStyle(el).backgroundColor));
  }
  expect(new Set(colours).size).toBe(3);

  const input = butler.getByLabel('消息', { exact: true });
  await input.fill('还没回的提问');
  await input.press('Enter');
  const pending = butler.locator('.session-message[data-pending]');
  await expect(pending).toContainText('还没回的提问');
  await expect(pending.getByRole('heading', { name: '你', exact: true })).toBeVisible();
  release();
});

test('a long letter shows its start until 展开全文, whoever wrote it; a short one has no such button', async ({ page }) => {
  const long = `要改\n第二行\n\n${Array.from({ length: 20 }, (_, at) => `- \`packages/${'long-folder-name/'.repeat(4)}file-${at}.ts\` 第 ${at} 处`).join('\n')}\n\n最后一行`;
  const letter = (head: Partial<Parameters<typeof letterText>[0]>, text: string) => ({ role: 'user', text: letterText({ id: 'm-1', from: 'session:s-2', source: 'agent', ...head }, text) });
  await routeWorkItem(page);
  await resetHost(page);
  await routeHistory(page, 'seed-pi', [letter({ sender: { own: false, owner: '张三', name: '代码审查' } }, long), letter({ sender: { own: true, name: '部署' } }, long),
    letter({ from: 'station', source: 'system' }, long), letter({ sender: { own: true, name: '部署' } }, '部署好了')]);
  await connect(page);
  await page.getByRole('complementary', { name: '会话导航', exact: true }).getByRole('button', { name: /^Pi 历史/ }).click();
  const bodies = page.locator('.session-message[data-from] .session-message-body');
  await expect(bodies).toHaveCount(4);
  const more = (body: Locator) => body.getByRole('button', { name: '展开全文', exact: true }), end = (body: Locator) => body.getByText('最后一行');
  const hidden = (body: Locator) => body.evaluate(node => [node, ...node.querySelectorAll('.folded-markdown-text')].map(part => part.scrollHeight - part.clientHeight > 1));
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(bodies.nth(3).getByRole('button')).toHaveCount(0);
    for (const at of [0, 1, 2]) {
      const body = bodies.nth(at), before = (await body.boundingBox())!.height;
      expect(await hidden(body)).toEqual([false, true]);
      expect(await body.locator('.folded-markdown-text').evaluate(node => getComputedStyle(node).overflowY)).toMatch(/^(hidden|clip)$/);
      await more(body).click();
      await end(body).scrollIntoViewIfNeeded();
      await expect(end(body)).toBeInViewport();
      expect(await hidden(body)).toEqual([false, false]);
      expect(await body.locator('p').first().evaluate(node => Math.round(node.clientHeight / parseFloat(getComputedStyle(node).lineHeight)))).toBe(2);
      expect(await body.evaluate(node => [node.scrollWidth - node.clientWidth, document.documentElement.scrollWidth - innerWidth])).toEqual([0, 0]);
      await body.getByRole('button', { name: '收起正文', exact: true }).click();
      await expect(more(body)).toBeVisible();
      expect((await body.boundingBox())!.height).toBe(before);
    }
  }
});

test('what the host sums up of a ticket stays as written', async ({ page }) => {
  const answers = ['改 src/*.ts 和 test/*.ts\n- 先跑 `一遍', '再跑` 一遍'];
  await routeWorkItem(page);
  await resetHost(page);
  await routeHistory(page, 'ticket-butler-473', [{ role: 'user', text: [wake('step.handed_off', { step: 'build', round: 1, seq: 3, status: 'active' }),
    ...answers.map((answer, at) => `# 正式答复 build-${at} — polyforge#473\n${answer}\n冻结车道：develop`)].join('\n\n') }]);
  await connect(page);
  const butler = await openConversation(page), said = butler.locator('.session-message[data-from="system"] .session-message-body');
  await expect(said).toBeVisible();
  expect(await said.evaluate(node => (node.firstElementChild as HTMLElement).innerText)).toBe(['构建第 1 轮交接完成。', ...answers.map(answer => `你的正式答复：${answer}`)].join('\n'));
});

test('what you, another session and the system say each have their own colour', async ({ page }) => {
  const words = '缺一条测试，`login.ts` 已退回。\n\n> 见 [说明](https://example.com)，`src/login.ts` 也看';
  await routeWorkItem(page);
  await resetHost(page);
  await routeHistory(page, 'ticket-butler-473', [
    { role: 'user', text: `---\nname: butler-ticket\n---\n\n${addresses}\n\n${wake('step.handed_off', { step: 'build', round: 1, seq: 3, status: 'active' })}` },
    { role: 'user', requestId: 'm-1', text: letterText({ id: 'm-1', from: `session:${reviewer}`, source: 'step' }, words) },
    { role: 'user', requestId: 'm-2', text: letterText({ id: 'm-2', from: 'station', source: 'system' }, words) },
    { role: 'user', requestId: 'r-1', text: '审查还要多久？' },
  ]);
  await connect(page);
  const filled = (target: Locator) => target.evaluate(node => getComputedStyle(node).backgroundColor);
  const themes = ['浅色', '雾青', '深色'] as const, plain: string[] = [];
  await page.getByRole('complementary', { name: '会话导航', exact: true }).getByRole('button', { name: /^Pi 历史/ }).click();
  const own = page.locator('.session-message[data-role="user"] .session-message-body').first();
  for (const theme of themes) {
    await chooseTheme(page, theme);
    plain.push(await filled(own));
  }
  const butler = await openConversation(page);
  for (const [at, theme] of themes.entries()) {
    await chooseTheme(page, theme);
    const bubbles = ['你', '审查', '系统 · 通知', '系统 · 步骤交接'].map(who => from(butler, who).locator('.session-message-body'));
    const colours = await Promise.all([...bubbles, butler.locator('.session-view')].map(filled));
    expect(colours[0], theme).toBe(plain[at]);
    expect(colours[3], theme).toBe(colours[2]);
    expect(new Set(colours).size, `${theme} ${colours}`).toBe(4);
    for (const bubble of bubbles) for (const { text, ratio } of await contrasts(bubble)) expect(ratio, `${theme}：${text}`).toBeGreaterThanOrEqual(4.5);
  }
});

test('步骤浮框: 三个入口位置相同、和运行详情同宽且至少 320 高，Esc 归还焦点', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await routeWorkItem(page);
  await resetHost(page);
  await connect(page);
  const detail = await openWorkItem(page);
  // The popover sits where the run is on screen: hold every entry in view, so that no click scrolls.
  await detail.locator('.run-view').evaluate(node => node.scrollIntoView({ block: 'start' }));
  const runBox = (await detail.locator('.run-view').boundingBox())!;
  const runningRow = detail.getByRole('button', { name: /正在运行的步骤/ });
  await runningRow.click();
  let popover = page.locator('.run-step-popover:visible');
  await expect(popover).toBeVisible();
  const first = (await popover.boundingBox())!;
  expect(Math.abs(first.width - runBox.width)).toBeLessThanOrEqual(2);
  expect(Math.abs(first.x - runBox.x)).toBeLessThanOrEqual(2);
  expect(first.height).toBeGreaterThanOrEqual(320);
  await page.keyboard.press('Escape');
  await expect(popover).toBeHidden();
  await expect(runningRow).toBeFocused();
  const openSession = detail.getByRole('button', { name: '查看会话', exact: true });
  await openSession.click();
  popover = page.locator('.run-step-popover:visible');
  await expect(popover).toBeVisible();
  const second = (await popover.boundingBox())!;
  for (const [a, b] of [[first.x, second.x], [first.y, second.y], [first.width, second.width], [first.height, second.height]]) {
    expect(Math.abs(a - b)).toBeLessThanOrEqual(2);
  }
  await page.keyboard.press('Escape');
  await expect(popover).toBeHidden();
  await expect(openSession).toBeFocused();
  const selected = detail.getByRole('region', { name: '选中步骤' });
  await selected.locator('summary', { hasText: '历次会话' }).click();
  const historical = selected.getByRole('button', { name: /^第 1 次 · / });
  await historical.click();
  popover = page.locator('.run-step-popover:visible');
  await expect(popover).toBeVisible();
  const third = (await popover.boundingBox())!;
  for (const [a, b] of [[first.x, third.x], [first.y, third.y], [first.width, third.width]]) {
    expect(Math.abs(a - b)).toBeLessThanOrEqual(2);
  }
  expect(third.height).toBeGreaterThanOrEqual(320);
  await page.keyboard.press('Escape');
  await expect(popover).toBeHidden();
  await expect(historical).toBeFocused();
});

test('面板: 窗口高 900、720、600，两组卡片都在时，对话留够高度，提问卡和输入框完整可见，卡片区自己滚动', async ({ page }) => {
  await resetHost(page, { rows: rowsWith(pendingAsk) });
  await connect(page);
  for (const [height, history] of [[900, 125], [720, 110], [600, 30]] as const) {
    await page.setViewportSize({ width: 1280, height });
    const talk = await openConversation(page);
    await expect(talk.getByLabel('消息', { exact: true })).toBeEnabled();
    await expect(talk.getByRole('article', { name: /冒烟测试/ })).toBeVisible();
    const [panel, box, thread, question, input, cards] = await Promise.all([pane(page), talk, talk.getByRole('region', { name: '会话历史' }),
      talk.getByRole('article', { name: /冒烟测试/ }), talk.getByLabel('消息', { exact: true }), pane(page).getByRole('region', { name: '运行卡片' })].map(async part => (await part.boundingBox())!));
    await expect(pane(page).getByRole('region', { name: '卡住了，等你' })).toBeAttached();
    expect(Math.abs(panel!.y + panel!.height - (box!.y + box!.height))).toBeLessThanOrEqual(1);
    expect(box!.height).toBeGreaterThanOrEqual(440);
    expect(thread!.height + question!.height).toBeGreaterThanOrEqual(history);
    expect(thread!.height).toBeGreaterThanOrEqual(30);
    expect(question!.y).toBeGreaterThanOrEqual(thread!.y + thread!.height);
    expect(question!.y + question!.height).toBeLessThanOrEqual(input!.y);
    expect(input!.y + input!.height).toBeLessThanOrEqual(height);
    expect(cards!.height).toBeGreaterThanOrEqual(75);
    await page.screenshot({ path: test.info().outputPath(`desktop-low-${height}.png`) });
  }
  const cards = pane(page).getByRole('region', { name: '运行卡片' });
  expect(await cards.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
  await cardOf(page, 'sandbox#88').scrollIntoViewIfNeeded();
  await expect(cardOf(page, 'sandbox#88')).toBeInViewport();
});

test('面板: 运行记录读取失败时仍有票号、标题和唯一的打开工单，写出原因', async ({ page }) => {
  await resetHost(page, { rows: rowsWith(), runs: {} });
  await page.route('**/api/polyforge/runs/wi_run473?*', route => route.fulfill({ status: 503, json: { error: '读不到运行记录' } }));
  await connect(page);
  const detail = await openConversation(page);
  await expect(detail.getByRole('alert')).toContainText('读不到运行记录');
  await expect(detail.locator('header')).toContainText('polyforge#473');
  await expect(detail.getByRole('heading', { name: /车道改到本地/ })).toBeVisible();
  await expect(detail.getByRole('button', { name: '打开工单', exact: true })).toHaveCount(1);
  await expect(detail.getByLabel('消息', { exact: true })).toBeEnabled();
});

test('面板: 重启被拒、票管家重读失败时会话和字都在，另写原因', async ({ page }) => {
  await resetHost(page);
  await page.route('**/api/butler/default/polyforge/restart', route => route.fulfill({ status: 409, json: { error: '管家正忙' } }));
  let fail = false;
  await page.route(/\/api\/butler\?.*wi=wi_run473/, route => fail ? route.fulfill({ status: 503, json: { error: '读不到' } }) : route.continue());
  await connect(page);
  const detail = await openConversation(page);
  const input = detail.getByLabel('消息', { exact: true });
  await input.fill('还没发出去的文字');
  await detail.getByLabel('更多操作', { exact: true }).first().click();
  await detail.getByRole('menuitem', { name: '重启启动智能体', exact: true }).click();
  await expect(detail.getByRole('alert')).toHaveText('无法重启启动智能体：管家正忙');
  fail = true;
  await refreshRun(page);
  await expect(detail.getByRole('alert').filter({ hasText: '无法读取启动智能体：读不到' })).toBeVisible();
  await expect(detail).toContainText('票管家正在推进。');
  await expect(input).toHaveValue('还没发出去的文字');
  fail = false;
  await refreshRun(page);
  await expect(detail.getByRole('alert').filter({ hasText: '读不到' })).toHaveCount(0);
  await expect(input).toHaveValue('还没发出去的文字');
});

test('面板的步骤浮框: 点一步弹出它的会话和模型设置，没有台账；再点一次、Esc、✕、换票都关掉，焦点还给那一格', async ({ page }) => {
  await resetHost(page);
  await connect(page);
  const detail = await openConversation(page);
  await expect(panelSteps(page).getByRole('button')).toHaveCount(5);
  const review = stepCell(page, '审查'), build = stepCell(page, '构建');
  await expect(review).toHaveAccessibleName('审查，运行中，看这一步的会话');
  await expect(build).toHaveAccessibleName('构建，已完成，第 2 轮·审查退回，看这一步的会话');
  await expect(build.locator('small')).toHaveText('第 2 轮·审查退回');
  await expect(stepCell(page, '发布 PR')).toHaveAccessibleName('发布 PR，已跳过，看这一步的会话');
  await expect(stepCell(page, '发布 PR').locator('small')).toHaveText('跳过');
  const input = detail.getByLabel('消息', { exact: true });
  await input.fill('打了一半');
  const box = stepFlyout(page);
  await review.click();
  await expect(box).toHaveAccessibleName('审查 · 第 2 轮');
  await expect(review).toHaveAttribute('aria-expanded', 'true');
  await expect(box.getByRole('region', { name: '步骤记录', exact: true })).toContainText('正在写 syncFactory 的测试。');
  await expect(box.locator('.session-state')).toHaveText('只读');
  await expect(box.getByLabel('消息', { exact: true })).toHaveCount(0);
  await expect(box.getByRole('button', { name: /^下一轮/ })).toContainText('Opus 5.5 · 思考 高');
  await expect(page.getByRole('list', { name: '决定台账' })).toHaveCount(0);
  const [fly, side] = await Promise.all([box.boundingBox(), pane(page).boundingBox()]);
  expect(fly!.x + fly!.width).toBeLessThanOrEqual(side!.x);
  expect((await page.request.post('/__fixture/emit', { data: { id: 'step-review',
    event: { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '新的步骤行' }] } } } })).ok()).toBe(true);
  await expect(box.locator('.session-message').last()).toContainText('新的步骤行');
  await review.click();
  await expect(box).toHaveCount(0);
  await expect(review).toBeFocused();
  await build.click();
  await expect(box).toContainText('用时 10 分钟');
  await box.getByRole('button', { name: '关闭步骤浮框' }).click();
  await expect(box).toHaveCount(0);
  await expect(build).toBeFocused();
  await build.click();
  await box.getByRole('button', { name: '第 1 轮' }).focus();
  await page.keyboard.press('Escape');
  await expect(box).toHaveCount(0);
  await expect(build).toBeFocused();
  await build.click();
  await input.focus();
  await input.dispatchEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true });
  await expect(box).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(box).toHaveCount(0);
  await expect(pane(page)).toBeVisible();
  await expect(build).toBeFocused();
  await expect(input).toHaveValue('打了一半');
  await build.click();
  await cardOf(page, 'sandbox#88').click();
  await expect(box).toHaveCount(0);
});

test('面板的步骤浮框: 能换看第几轮、改下次的模型、给没开始的步骤设跳过；左右键在步骤条里移动；步骤随票前进', async ({ page }) => {
  const initial = defaultRun();
  const state = { ledger: initial.ledger };
  await resetHost(page, { rows: rowsWith(), runs: { wi_run473: initial } });
  await page.route('**/api/polyforge/runs/wi_run473?*', route => route.fulfill({ json: { run: initial.run, ledger: state.ledger } }));
  await connect(page);
  await openConversation(page);
  const box = stepFlyout(page);
  await stepCell(page, '审查').click();
  await box.getByRole('group', { name: '看哪一轮' }).getByRole('button', { name: '第 1 轮' }).click();
  await expect(box).toHaveAccessibleName('审查 · 第 1 轮');
  await expect(box).toContainText('上一轮审查提出了 3 个阻断问题。');
  await stepCell(page, '验证').click();
  await expect(box).toHaveAccessibleName('验证');
  await expect(box).toContainText('这一步还没开始，没有会话。');
  await box.getByRole('button', { name: /^下一轮/ }).click();
  await box.getByRole('button', { name: '选择 Harness', exact: true }).click();
  await page.getByRole('option', { name: 'Claude Code', exact: true }).click();
  await box.getByRole('button', { name: '选择模型', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(box).toBeVisible();
  await box.getByRole('button', { name: '选择模型', exact: true }).click();
  await page.getByRole('option', { name: /Opus 5\.5/ }).click();
  await expect(box.getByRole('status').filter({ hasText: '已保存，下一次派发起生效' })).toBeVisible();
  await box.getByRole('switch', { name: '跳过 验证' }).check();
  await expect(stepCell(page, '验证').locator('small')).toHaveText('跳过');
  const saved = (await (await page.request.get('/__fixture/butler')).json() as Record<string, unknown>[]).filter(write => write.wi === 'wi_run473');
  expect(saved.map(({ step, action }) => [step, action])).toEqual([['verification', 'models'], ['verification', 'skip']]);
  await stepCell(page, '审查').focus();
  await page.keyboard.press('ArrowLeft');
  await expect(stepCell(page, '构建')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(stepCell(page, '验证')).toBeFocused();
  state.ledger = [...initial.ledger, handed(10, ago(9), 'step-review'), decision(11, ago(8), 'next', '进入发布', { target: 'publish' }),
    { seq: 12, at: ago(7), change: { kind: 'tool.started', tool: 'publish', step: 'publish' } },
    { seq: 13, at: ago(6), change: { kind: 'tool.done', tool: 'publish', result: { repos: [{ name: 'polyforge', head: '8c07d5e1111', status: 'published', pr: 'https://example.com/pr/7' }] } } }];
  await refreshRun(page);
  await expect(stepCell(page, '审查')).toHaveAttribute('data-state', 'done');
  await stepCell(page, '发布 PR').click();
  await expect(box).toContainText('不用模型，由程序执行');
  await expect(box).toContainText('PR 已建好。');
  await box.getByRole('button', { name: /^下一轮/ }).click();
  await expect(box.getByRole('dialog', { name: '下一轮设置' }).getByRole('switch', { name: '跳过 发布 PR' })).toBeVisible();
  await expect(box.locator('.pf-settings-candidates')).toHaveCount(0);
});

test('票结束后，步骤浮框和工单页的步骤卡片都没有「下一轮」；工单页的面板开着按 Esc 只关面板', async ({ page }) => {
  const initial = defaultRun();
  let { run } = initial;
  await routeWorkItem(page);
  await resetHost(page, { rows: rowsWith(), runs: { wi_run473: initial } });
  await page.route('**/api/polyforge/runs/wi_run473?*', route => route.fulfill({ json: { run, ledger: initial.ledger } }));
  await connect(page);
  await openConversation(page);
  const box = stepFlyout(page);
  await stepCell(page, '审查').click();
  await expect(box.getByRole('button', { name: /^下一轮/ })).toBeVisible();
  run = { ...run, status: 'done' };
  await refreshRun(page);
  await expect(box.getByRole('button', { name: /^下一轮/ })).toHaveCount(0);
  await expect(box.getByText(/^本轮/)).toBeVisible();
  run = initial.run;
  const detail = await openWorkItem(page);
  const card = detail.getByRole('region', { name: '选中步骤' });
  const next = card.getByRole('button', { name: /^下一轮/ });
  await next.click();
  await expect(card.getByRole('dialog', { name: '下一轮设置' })).toBeVisible();
  await expect(card.getByRole('switch', { name: '跳过 审查' })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await expect(card.getByRole('dialog', { name: '下一轮设置' })).toHaveCount(0);
  await expect(next).toBeFocused();
  await expect(detail).toBeVisible();
  run = { ...run, status: 'fail' };
  await refreshRun(page);
  await expect(next).toHaveCount(0);
  await expect(card).toContainText('实际模型');
});

test('面板的步骤条: 步骤多时打开就滚到当前步骤，会话浮框里的弹层先收 Esc', async ({ page }) => {
  const many = { format: 1, lane: 'develop', summary: '开发', steps: Array.from({ length: 14 }, (_, index) => ({ id: index === 12 ? 'review' : `s${index}`, run: 'session' })) };
  await resetHost(page, { rows: rowsWith(), runs: { wi_run473: { hub: 'default', project: 'polyforge', run: { wi: 'wi_run473', step: 'review', round: 1,
    session: 'step-review', lane: { project: 'polyforge', header: many }, status: 'active', awaiting: 'session' },
  ledger: [{ seq: 1, at: ago(9), change: { kind: 'run.opened', lane: { project: 'polyforge', header: many }, settings: {} } }, started(2, ago(8), 'review', 'step-review')] } } });
  await connect(page);
  await openConversation(page);
  await expect(stepCell(page, '审查')).toBeInViewport({ ratio: 1 });
  expect(await panelSteps(page).evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  await stepCell(page, '审查').click();
  await meter(stepFlyout(page)).click();
  const usage = page.locator('.session-context-detail[popover]:popover-open');
  await expect(usage).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await expect(usage).toHaveCount(0);
  await expect(stepFlyout(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(stepFlyout(page)).toHaveCount(0);
});

test('面板的步骤浮框: 长会话不伸出窗口，内部历史可滚动', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const longMessages = Array.from({ length: 60 }, (_, index) => ({
    role: 'assistant',
    content: [{ type: 'text', text: `长会话第 ${index + 1} 条：${'检查记录与证据。'.repeat(8)}` }],
  }));
  longMessages.push({ role: 'assistant', content: [{ type: 'text', text: '长会话最后一条' }] });
  await routeWorkItem(page);
  await resetHost(page);
  await page.route('**/api/sessions/step-review**', route => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'GET' && url.pathname === '/api/sessions/step-review') {
      return route.fulfill({ json: { sessionId: 'step-review', context: {
        messages: longMessages, entryIds: longMessages.map((_, index) => `m${index}`), hasMore: false } } });
    }
    return route.continue();
  });
  await connect(page);
  await openConversation(page);
  await stepCell(page, '审查').click();
  const popover = stepFlyout(page);
  await expect(popover).toBeVisible();
  await expect(popover.getByText('长会话最后一条')).toBeVisible();
  const box = (await popover.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(901);
  expect(box.height).toBeGreaterThanOrEqual(320);
  const thread = popover.locator('.session-thread');
  const metrics = await thread.evaluate(el => ({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }));
  expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight + 20);
  await thread.evaluate(el => { el.scrollTop = 0; });
  await thread.evaluate(el => { el.scrollTop = el.scrollHeight; });
  expect(await thread.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
});

test('面板的步骤浮框: 关掉再打开，停在上次读到的那条', async ({ page }) => {
  await resetHost(page);
  await longHistory(page, 'step-review');
  await connect(page);
  await openConversation(page);
  const box = stepFlyout(page), read = box.getByText('第 11 条记录', { exact: true });
  const fromTop = async () => (await read.boundingBox())!.y - (await box.locator('.session-thread').boundingBox())!.y;
  await stepCell(page, '审查').click();
  await expect(box.getByText('第 39 条记录', { exact: true })).toBeInViewport();
  await read.evaluate(node => node.scrollIntoView({ block: 'start' }));
  await expect(read).toBeInViewport();
  const place = await fromTop();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  await page.keyboard.press('Escape');
  await expect(box).toHaveCount(0);
  await stepCell(page, '审查').click();
  await expect(read).toBeInViewport();
  expect(Math.abs(await fromTop() - place)).toBeLessThanOrEqual(2);
});

async function fourRounds(page: Page) {
  const s = 'step-build', start = (seq: number, at: number) => started(seq, ago(at), 'build', s, 'claude:claude-opus-5-5:high');
  const ledger: LedgerRow[] = [opened(1, ago(60), 5), start(2, 59), handed(3, ago(50), s), decision(4, ago(49), 'rework', '退回', { target: 'build' }),
    start(5, 48), handed(6, ago(40), s), decision(7, ago(39), 'rework', '再退回', { target: 'build' }),
    start(8, 38), handed(9, ago(30), s), decision(10, ago(29), 'next', '再改一次', { target: 'build' }), start(11, 28)];
  const say = (role: string, text: string) => ({ role, content: [{ type: 'text', text }] });
  const rows = [1, 3, 5, 7].flatMap((turn, n) => [say('user', `Language: Chinese.\n\nwi_run473 · build@${turn}\n\n说明`),
    ...Array.from({ length: 40 }, (_, k) => say('assistant', `第 ${n + 1} 轮的第 ${k} 段`)), say('assistant', `${'检查记录。\n\n'.repeat(60)}第 ${n + 1} 轮写完了`)]);
  await page.route(new RegExp(`/api/sessions/${s}(?:/context)?\\?`), route => {
    const { searchParams: query } = new URL(route.request().url()), before = query.get('before'), from = query.get('from');
    const end = before ? Number(before.slice(1)) : rows.length, first = from ? Number(from.slice(1)) : Math.max(0, end - Number(query.get('tail')));
    return route.fulfill({ json: { sessionId: s, ...(before ? { before } : {}), context: { hasMore: first > 0, oldestEntryId: `m${first}`,
      entryIds: rows.slice(first, end).map((_, n) => `m${first + n}`), messages: rows.slice(first, end) },
    ...(before ? {} : { turns: rows.flatMap((row, n) => row.role === 'user' ? [{ entryId: `m${n}`, text: row.content[0]!.text }] : []) }) } });
  });
  const run = { ...defaultRun(), ledger };
  run.run = { ...run.run, step: 'build', session: s };
  await routeWorkItem(page);
  await resetHost(page, { rows: rowsWith(), runs: { wi_run473: run } });
  await page.route('**/api/polyforge/runs/wi_run473?*', route => route.fulfill({ json: run }));
  await connect(page);
  const top = (root: Locator, round: number) => from(root, '系统 · 派发任务').filter({ hasText: `第 ${round} 轮` })
    .evaluate(node => node.getBoundingClientRect().top - node.closest('.session-thread')!.getBoundingClientRect().top, undefined, { timeout: 1000 }).catch(() => 999);
  const atStart = async (root: Locator, round: number) => {
    await expect.poll(() => top(root, round), { timeout: 20_000 }).toBeLessThanOrEqual(12);
    expect(await top(root, round)).toBeGreaterThanOrEqual(0);
  };
  return { run, atStart, atEnd: (root: Locator) => expect(root.getByText('第 4 轮写完了')).toBeInViewport({ timeout: 20_000 }) };
}

test('面板的步骤浮框: 几轮用同一个会话时，点哪一轮就到哪一轮的开头，最新一轮到底部', async ({ page }) => {
  const { atStart, atEnd } = await fourRounds(page);
  await openConversation(page);
  await stepCell(page, '构建').click();
  const box = stepFlyout(page), pick = (round: number) => box.getByRole('group', { name: '看哪一轮' }).getByRole('button', { name: `第 ${round} 轮` }).click();
  await expect(box).toHaveAccessibleName('构建 · 第 4 轮');
  await atEnd(box);
  for (const round of [1, 3, 2]) {
    await pick(round);
    await atStart(box, round);
  }
  await box.locator('.session-thread').evaluate(node => { node.scrollTop += 900; });
  await pick(2);
  await atStart(box, 2);
  await pick(4);
  await atEnd(box);
});

test('工单页: 历次会话里的每一次打开在那一次的开头，最近一次在底部', async ({ page }) => {
  const { run, atStart, atEnd } = await fourRounds(page);
  const card = (await openWorkItem(page)).getByRole('region', { name: '选中步骤' }), popover = page.locator('.run-step-popover:visible');
  await card.getByText('历次会话').click();
  await card.getByRole('button', { name: /^第 1 次/ }).click();
  await expect(popover.locator('header b')).toHaveText('构建 · 第 1 轮');
  await atStart(popover, 1);
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
  await card.getByRole('button', { name: /^第 4 次/ }).click();
  await atEnd(popover);
  run.ledger.push(handed(12, ago(20), 'step-build'), decision(13, ago(19), 'next', '再改一次', { target: 'build' }), started(14, ago(18), 'build', 'step-build'));
  await refreshRun(page);
  await expect(card.getByRole('button', { name: /^第 5 次/ })).toBeAttached();
  await expect(card.locator('.run-step-fact').filter({ hasText: '轮次' }).locator('b')).toHaveText('第 5 轮');
  await atEnd(popover);
});

test('步骤会话: 派活只写步骤、轮次和票的标题，点开看全文；你的正式答复写「你」', async ({ page }) => {
  const brief = `Language: Simplified Chinese (zh-CN).\n\nwi_run473 · build@1\n\n主机派发的说明原文\n\n${addresses}`;
  await routeWorkItem(page);
  await resetHost(page);
  await routeHistory(page, 'step-review', [
    { role: 'user', text: brief },
    { role: 'assistant', text: '正在写 syncFactory 的测试。' },
    { role: 'user', requestId: 'm-2', text: '按建议：跑一遍' },
  ]);
  await connect(page);
  const detail = await openWorkItem(page);
  await detail.getByRole('button', { name: /正在运行的步骤/ }).click();
  const popover = page.locator('.run-step-popover:visible');
  const dispatch = from(popover, '系统 · 派发任务');
  await expect(dispatch.locator('.session-message-text')).toHaveText('构建 · 第 1 轮：车道改到本地');
  await expect(popover).not.toContainText('主机派发的说明原文');
  await dispatch.getByRole('button', { name: '查看全文' }).click();
  await expect(dispatch.getByRole('button', { name: '收起' })).toHaveAttribute('aria-expanded', 'true');
  await expect(dispatch.locator('pre')).toHaveText(brief);
  await expect(from(popover, '你').locator('.session-message-text')).toHaveText('按建议：跑一遍');
});

test('打开的步骤会话在票管家会话读到之后还开着，展开的也还展开', async ({ page }) => {
  await routeWorkItem(page);
  await resetHost(page);
  await routeHistory(page, 'step-review', [{ role: 'user', text: `wi_run473 · build@1\n\n主机派发的说明原文\n\n${addresses}` }]);
  const answer = Promise.withResolvers<void>();
  await page.route('**/api/butler?wi=*', async route => { await answer.promise; await route.fallback(); });
  await connect(page);
  const detail = await openWorkItem(page);
  await detail.getByRole('button', { name: /正在运行的步骤/ }).click();
  const popover = page.locator('.run-step-popover:visible');
  await from(popover, '系统 · 派发任务').getByRole('button', { name: '查看全文' }).click();
  answer.resolve();
  await expect(detail.locator('.ticket-butler-session .run-running-row')).toBeVisible();
  await expect(popover.getByRole('button', { name: '收起' })).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
  await expect(detail).toBeVisible();
});

test('票管家会话: 地址簿不在读到的那一页里，步骤的来信照样写步骤名；步骤会话的回复写实际的 Harness', async ({ page }) => {
  const initial = defaultRun(), butlerId = '1faf1898-ea66-41bb-8a09-6fa48381bdee';
  const members = { agents: { review: reviewer }, butler: butlerId };
  await routeWorkItem(page);
  await resetHost(page, { rows: rowsWith(), runs: { wi_run473: { ...initial, members } } });
  const letter = (id: string, by: string, source: string) => ({ role: 'user', requestId: id, text: letterText({ id, from: `session:${by}`, source }, '缺一条测试，已退回。') });
  await routeHistory(page, 'ticket-butler-473', [letter('m-1', reviewer, 'step'), { role: 'assistant', text: '收到。' }]);
  await routeHistory(page, 'step-review', [letter('m-2', butlerId, 'agent'), { role: 'assistant', text: '正在补测试。' }]);
  await connect(page);
  const butler = await openConversation(page);
  await expect(from(butler, '审查').locator('.session-markdown')).toHaveText('缺一条测试，已退回。');
  await stepCell(page, '审查').click();
  const box = stepFlyout(page);
  await expect(from(box, '启动智能体')).toBeVisible();
  await expect(box.locator('.session-turn-head')).toHaveText('Claude Code');
  await expect(page.locator('body')).not.toContainText(reviewer);
});

test('普通会话的消息不写是谁发的', async ({ page }) => {
  await routeWorkItem(page);
  await resetHost(page);
  await connect(page);
  await page.getByRole('complementary', { name: '会话导航', exact: true }).getByRole('button', { name: /^Pi 历史/ }).click();
  await expect(page.getByText('历史提问')).toBeVisible();
  await expect(page.locator('.session-input-who, .session-message[data-from]')).toHaveCount(0);
});

test('票管家和步骤会话: 被完成通知唤醒后的过程收成一行，来信和派活照样写明是谁', async ({ page }) => {
  const tool = (n: number, isError = false) => ({ type: 'tool', toolKey: `00000000-0000-4000-8000-0000000009${10 + n}`, toolName: 'Read', args: { file_path: `part-${n}.md` },
    ended: true, isError, output: 'ok' });
  const say = (role: string, text: string, more = {}) => ({ role, content: [{ type: 'text', text }], ...more });
  const done = { role: 'notice', source: 'subagent', content: [{ type: 'text', text: 'Background agent `a41f0e22c7` completed: 核对交接' }] };
  const letter = say('user', letterText({ id: 'm-1', from: `session:${reviewer}`, source: 'step' }, '缺一条测试，已退回。'), { requestId: 'm-1' });
  const woken = (first: object) => [first, tool(1), say('assistant', '交给子 agent 核对。'), done, tool(2), tool(3)];
  const sessions = { 'ticket-butler-473': woken(letter), 'step-review': woken(say('user', `wi_run473 · build@1\n\n主机派发的说明原文\n\n${addresses}`)) };
  await routeWorkItem(page);
  await resetHost(page);
  for (const [session, messages] of Object.entries(sessions)) {
    await page.route(`**/api/sessions/${session}?**`, route => route.fulfill({ json: { sessionId: session,
      context: { hasMore: false, entryIds: messages.map((_, index) => `m${index}`), messages } } }));
  }
  await connect(page);
  const butler = await openConversation(page);
  const patient = expect.configure({ timeout: 20_000 });
  const check = async (root: Locator, who: string, running: boolean) => {
    await patient(from(root, who)).toBeVisible();
    await patient(root.getByText('交给子 agent 核对。')).toBeVisible();
    const line = root.locator('.session-process[data-wake] .session-process-toggle');
    if (running) {
      await patient(line).toHaveCount(0);
      await patient(root.locator('details.session-tool')).toHaveCount(2);
      await patient(root.locator('.session-notice-row')).toHaveCount(1);
      await patient(root.locator('.session-working')).toBeVisible();
      return;
    }
    await patient(line).toHaveAccessibleName(/^过程详情：\s*核对交接 · 子代理已完成 · 2 次工具调用$/);
    await patient(root.locator('details.session-tool, .session-notice-row')).toHaveCount(0);
    await line.click();
    await patient(root.locator('details.session-tool')).toHaveCount(2);
    await patient(root.locator('.session-notice-row')).toHaveCount(1);
    await line.click();
  };
  await check(butler, '其他步骤', false);
  await shot(page, '票管家');
  await stepCell(page, '审查').click();
  await check(stepFlyout(page), '系统 · 派发任务', true);
  await shot(page, '步骤浮框');
});

test('票管家会话和步骤记录: 没加载的轮次只写第几轮，点了再读', async ({ page }) => {
  const patient = expect.configure({ timeout: 20_000 });
  const say = (role: string, text: string, more = {}) => ({ role, content: [{ type: 'text', text }], ...more });
  const input = (id: string, words: string) => say('user', letterText({ id, from: `session:${reviewer}`, source: 'step' }, words), { requestId: id });
  const rows = [say('user', `wi_run473 · build@1\n\n主机派发的说明原文\n\n${addresses}`), say('assistant', '开工。'), input('m-1', '缺一条测试，已退回。'),
    ...Array.from({ length: 60 }, (_, n) => say('assistant', `第 ${n} 段`)), input('m-2', '测试补上了。'),
    say('assistant', '收到。\n\n'.repeat(80))];
  const starts: string[] = [];
  await routeWorkItem(page);
  await resetHost(page, { rows: rowsWith(), runs: { wi_run473: { ...defaultRun(), members: { agents: { review: reviewer }, butler: 'ticket-butler-473' } } } });
  for (const session of ['ticket-butler-473', 'step-review']) {
    await page.route(new RegExp(`/api/sessions/${session}(?:/context)?\\?`), route => {
      const { searchParams: query } = new URL(route.request().url()), before = query.get('before'), from = query.get('from');
      if (from) starts.push(`${session} ${from}`);
      const end = before ? Number(before.slice(1)) : rows.length, start = from ? Number(from.slice(1)) : Math.max(0, end - Number(query.get('tail')));
      return route.fulfill({ json: { sessionId: session, ...(before ? { before } : {}), context: { hasMore: start > 0, oldestEntryId: `m${start}`,
        entryIds: rows.slice(start, end).map((_, n) => `m${start + n}`), messages: rows.slice(start, end) },
      ...(before ? {} : { turns: rows.flatMap((row, n) => row.role === 'user' ? [{ entryId: `m${n}`, text: row.content[0]!.text.slice(0, 300) }] : []) }) } });
    });
  }
  await connect(page);
  const check = async (root: Locator, session: string) => {
    const markers = root.getByRole('navigation', { name: '会话轮次' }).getByRole('button');
    const said = () => markers.evaluateAll(items => items.map(item => [item.getAttribute('aria-label'), item.getAttribute('title')]));
    const twice = (...labels: string[]) => labels.map(label => [label, label]);
    await patient.poll(said).toEqual(twice('第 1 轮', '第 2 轮', '第 3 轮：审查：测试补上了。'));
    await markers.nth(1).click();
    await patient(markers.nth(1)).toHaveAttribute('aria-current', 'location');
    await patient(from(root, '审查').first()).toBeFocused();
    expect(starts).toContain(`${session} m2`);
    await patient.poll(async () => (await said()).slice(1)).toEqual(twice('第 2 轮：审查：缺一条测试，已退回。', '第 3 轮：审查：测试补上了。'));
    await markers.nth(0).click();
    await patient.poll(async () => (await said())[0]![0]).toMatch(/^第 1 轮：系统 · 派发任务：构建 · 第 1 轮：车道改到本地/);
    await patient(markers).toHaveCount(3);
  };
  await check(await openConversation(page), 'ticket-butler-473');
  await stepCell(page, '审查').click();
  await check(stepFlyout(page), 'step-review');
});

test('票管家和步骤会话: 来信或派活开始的 1500 步照原样展开，不自己把历史读完', async ({ page }) => {
  const patient = expect.configure({ timeout: 20_000 });
  const tool = (n: number) => ({ type: 'tool', toolKey: `00000000-0000-4000-8000-${String(5000 + n).padStart(12, '0')}`, toolName: 'Read', args: { file_path: `part-${n}.md` },
    ended: true, isError: false, output: 'ok' });
  const input = (text: string, more = {}) => ({ role: 'user', content: [{ type: 'text', text }], ...more });
  const starts = { 'ticket-butler-473': input(letterText({ id: 'm-1', from: `session:${reviewer}`, source: 'step' }, '缺一条测试，已退回。'), { requestId: 'm-1' }),
    'step-review': input(`wi_run473 · build@1\n\n主机派发的说明原文\n\n${addresses}`) };
  const reads: Record<string, number> = {};
  await routeWorkItem(page);
  await resetHost(page);
  for (const [session, first] of Object.entries(starts)) {
    const all: object[] = [first, ...Array.from({ length: 1500 }, (_, n) => tool(n))];
    await page.route(new RegExp(`/api/sessions/${session}(?:/context)?\\?`), route => {
      const url = new URL(route.request().url()), before = url.searchParams.get('before');
      if (before) reads[session] = (reads[session] ?? 0) + 1;
      const end = before ? Number(before.slice(1)) : all.length, from = Math.max(0, end - Number(url.searchParams.get('tail') ?? 50));
      return route.fulfill({ json: { sessionId: session, ...(before ? { before } : {}), context: { hasMore: from > 0, oldestEntryId: `m${from}`,
        entryIds: all.slice(from, end).map((_, n) => `m${from + n}`), messages: all.slice(from, end) } } });
    });
  }
  await connect(page);
  const check = async (root: Locator, session: string) => {
    await patient(root.locator('details.session-tool').first()).toBeAttached();
    let seen = -1;
    await patient.poll(async () => {
      const same = reads[session] === seen;
      seen = reads[session]!;
      await page.waitForTimeout(400);
      return same && reads[session] === seen;
    }).toBe(true);
    expect(reads[session] ?? 0).toBeLessThanOrEqual(1);
    await patient(root.locator('.session-process[data-wake]')).toHaveCount(0);
  };
  await check(await openConversation(page), 'ticket-butler-473');
  await stepCell(page, '审查').click();
  await check(stepFlyout(page), 'step-review');
});

test('工单页: 审单元时两个步骤都在运行，各有一行', async ({ page }) => {
  const reviewing = (live: boolean) => wokenRun('wi_run473', [{ kind: 'step.started', step: 'build', session: 'step-build', model: 'claude:claude-opus-5-5:high' }],
    { review: { session: 'step-review', live, model: 'pi:zai/glm-5.3:medium' } });
  let run = reviewing(true);
  await page.route('**/api/polyforge/runs/wi_run473?*', route => route.fulfill({ json: run }));
  await routeWorkItem(page);
  await resetHost(page, { rows: rowsWith() });
  await connect(page);
  const detail = await openWorkItem(page);
  const tab = (name: string) => detail.getByRole('tab', { name: new RegExp(`^${name}`) });
  for (const name of ['构建', '审查']) await expect(tab(name)).toHaveAttribute('data-state', 'running');
  await expect(tab('构建')).toHaveAttribute('aria-selected', 'true');
  await expect(tab('审查').locator('small')).toHaveText('在审单元');
  const rows = detail.locator('.run-running-row');
  await expect(rows.locator('b')).toHaveText(['构建正在运行', '审查在审单元']);
  await expect(rows.nth(0).locator('.run-running-meta')).toHaveText(/^\d+ 分 .* · Opus 5\.5/);
  await expect(rows.nth(1).locator('.run-running-meta')).toHaveText(/^GLM 5\.3/);
  await rows.nth(1).scrollIntoViewIfNeeded();
  await shot(page, 'page-1-two-rows');
  await rows.nth(1).click();
  const popover = page.locator('.run-step-popover:visible');
  await expect(popover.locator('header b')).toHaveText('审查');
  await expect(popover.getByRole('region', { name: '步骤记录', exact: true })).toContainText('正在写 syncFactory 的测试。');
  await expect(popover.locator('.session-turn-head')).toHaveText('pi');
  await page.keyboard.press('Escape');

  await tab('审查').click();
  const card = detail.getByRole('region', { name: '选中步骤' });
  await expect(card.locator('.run-step-time b')).toHaveText('在审单元');
  await shot(page, 'page-2-review-card');
  run = reviewing(false);
  await refreshRun(page);
  await expect(card.locator('.run-step-time b')).toHaveText('等下一块');
  await expect(rows).toHaveCount(1);
  await card.getByRole('button', { name: '查看会话', exact: true }).click();
  await expect(popover.locator('header b')).toHaveText('审查');
  await expect(popover).toContainText('正在写 syncFactory 的测试。');
});

test('票管家的会话同时开在工单页和在跑的工作流: 两边都有实时输出、都能发，每条只发一次', async ({ page }) => {
  await routeWorkItem(page);
  await resetHost(page);
  await connect(page);
  const sent: string[] = [];
  page.on('request', request => {
    if (request.method() !== 'POST' || !/^\/api\/agent\/[^/]+$/.test(new URL(request.url()).pathname)) return;
    const body = request.postDataJSON() as { type?: string; message?: string };
    if (body.type === 'prompt') sent.push(body.message ?? '');
  });
  await openWorkItem(page);
  const left = ticketButler(page);
  await left.getByLabel('消息', { exact: true }).fill('跑起来');
  await left.getByRole('button', { name: '发送', exact: true }).click();
  await expect(left.locator('.session-state')).toHaveText('运行中');
  const right = await openConversation(page);
  await expect(right.locator('.session-state')).toHaveText('运行中');
  await expect(right.locator('[data-streaming]')).toBeVisible();
  const delta = { type: 'text_delta', contentIndex: 0, delta: '两边都看得到' };
  expect((await page.request.post('/__fixture/emit', { data: { id: 'ticket-butler-473', event: { type: 'message_update', assistantMessageEvent: delta } } })).ok()).toBe(true);
  for (const side of [left, right]) await expect(side.locator('[data-streaming]')).toContainText('两边都看得到');

  for (const [side, text] of [[left, '左边发的'], [right, '右边发的']] as const) {
    await side.getByLabel('消息', { exact: true }).fill(text);
    await side.getByRole('button', { name: '引导', exact: true }).click();
    for (const each of [left, right]) await expect(each.getByRole('article').filter({ hasText: text })).toHaveCount(1);
  }
  await shot(page, 'both-running');
  await expect(page.getByText(/未送达/)).toHaveCount(0);
  expect(sent).toEqual(['跑起来', '左边发的', '右边发的']);
});

test('票管家的会话同时开在工单页和在跑的工作流: 空闲时从一边发，另一边 3 秒内有实时输出', async ({ page }) => {
  await routeWorkItem(page);
  await resetHost(page);
  await connect(page);
  await openWorkItem(page);
  const left = ticketButler(page);
  const right = await openConversation(page);
  await expect(right.locator('.session-state')).toHaveText('空闲');
  await expect(right.getByText('票管家正在推进。')).toBeVisible();
  await left.getByLabel('消息', { exact: true }).fill('空闲时发');
  await left.getByRole('button', { name: '发送', exact: true }).click();
  await expect(left.locator('[data-streaming]')).toContainText('流式');
  await expect(right.locator('[data-streaming]')).toContainText('流式', { timeout: 3_000 });
});
