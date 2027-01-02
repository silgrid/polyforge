// carries: packages/ui/src/workflow/page/workflow-runs.tsx, packages/ui/src/workflow/page/workflow-detail.tsx, packages/ui/src/workflow/page/WorkflowPage.tsx, packages/ui/src/workflow/page/workflow-view.css, packages/ui/src/workflow/workflow-run-client.ts, packages/ui/src/execution/RunPane.tsx, packages/ui/src/execution/RunCards.tsx, packages/ui/src/execution/RunFilter.tsx, packages/ui/src/execution/TicketConversation.tsx, packages/ui/src/execution/RunTalk.tsx, packages/ui/src/execution/cards.ts, packages/ui/src/execution/PrepReady.tsx, packages/ui/src/execution/QueueTab.tsx, packages/ui/src/session/TicketInput.tsx, packages/ui/src/session/ticket-input.ts, packages/ui/src/session/StartedSessions.tsx, packages/ui/src/session/SessionRunningList.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/test/butler-fixture.mjs, apps/desktop/test/run-world.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { letterText } from '@polyforge/contract';
import { ask, asks, cardOf, change, composer, conversation, dagDevelopHeader, filterOf, lanes, openPane, openWorkflow, pane, panelTitle, queueWorld, stepCell, stepFlyout, steps, thread, tool, toQueue, toRunning, withRuns, world, writes } from './run-world.ts';

test.use({ viewport: { width: 1440, height: 900 } });
test.describe.configure({ timeout: 60_000 });

const ticket = { wi: 'wi_a', slug: 'polyforge#500', goal: '登录页修复' };
const question = '这份周报按什么排？', options = [{ id: 'by-time', label: '按时间排', recommended: true }, { id: 'by-person', label: '按人排' }];
const red = (page: Page, name?: '工单队列') => tool(page, name).locator('.shell-tool-attention-count');
const waiting = (page: Page) => pane(page).getByRole('region', { name: '卡住了，等你' });
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const session = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const dialog = (page: Page) => page.getByRole('dialog', { name: '开一次「note」' });
const history = (page: Page) => page.getByRole('region', { name: '运行记录' });

test.beforeEach(({ page }) => {
  page.on('request', request => expect(request.url()).not.toMatch(/\/api\/polyforge\/override\?.*wi=run_/));
});

test('运行和票并排，筛得出只看哪一种；在问时红色数字对，问题和选项在输入框正上方；答了再停住，不说话点「接着跑」也行', async ({ page }) => {
  const prompts = await openPane(page, withRuns(world(ticket), { wi: 'run_7', title: '周报', state: 'waiting', changes: [asks(question, options)] }));
  await expect(cardOf(page, 'polyforge#500')).toBeVisible();
  await expect(waiting(page).getByRole('button')).toHaveAccessibleName(/^note，等你答复，这份周报按什么排？，周报$/);
  await expect(red(page)).toHaveText('1');
  await filterOf(pane(page)).getByRole('button', { name: /^其他工作流/ }).click();
  await expect(cardOf(page, 'polyforge#500')).toHaveCount(0);
  await expect(cardOf(page, 'note · run_7')).toBeVisible();
  await filterOf(pane(page)).getByRole('button', { name: /^全部/ }).click();
  await cardOf(page, 'note · run_7').click();
  const asked = ask(conversation(page), /这份周报按什么排/);
  await expect(asked.getByRole('button')).toHaveText(['按建议：按时间排', '按人排']);
  const [box, input] = await Promise.all([asked.boundingBox(), composer(page).boundingBox()]);
  expect(box!.y + box!.height).toBeLessThanOrEqual(input!.y);
  const moves = conversation(page).getByRole('button', { name: /^(暂停|继续)$/ });
  await expect(moves).toHaveCount(0);
  await change(page, { wi: 'run_7', decide: { why: '停住', held: true } });
  await expect(red(page)).toHaveText('1');
  await expect(asked).toBeVisible();
  await expect(moves).toHaveCount(0);
  await asked.getByRole('button', { name: '按人排' }).click();
  await expect(red(page)).toHaveCount(0);
  const stop = page.waitForRequest('**/api/polyforge/workflow-runs/run_7/stop');
  await conversation(page).getByRole('button', { name: '暂停' }).click();
  expect((await stop).headers()['content-type']).toContain('application/json');
  expect((await stop).postDataJSON()).toEqual({});
  await conversation(page).getByRole('button', { name: '继续' }).click();
  await expect(conversation(page).getByRole('button', { name: '暂停' })).toBeVisible();
  expect((await writes(page)).map(({ action }) => action)).toEqual(['say', 'stop', 'continue']);
  expect(prompts).toEqual(['按人排']);
});

test('没关联 AIHub 也看得到在跑的，不拿去关联的提示挡住它', async ({ page }) => {
  await page.route(/\/api\/polyforge\/cards$/, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), unconfigured: true } });
  });
  await openPane(page, withRuns(world(), { wi: 'run_7', title: '周报' }));
  await expect(cardOf(page, 'note · run_7')).toBeVisible();
  await expect(pane(page).getByText('尚未关联 AIHub · 项目')).toHaveCount(0);
  await page.getByRole('button', { name: /^工单队列/ }).click();
  await expect(pane(page).getByText('尚未关联 AIHub · 项目')).toBeVisible();
});

test('打开会话是同一段对话，左侧栏没有它，从会话回得到这次运行', async ({ page }) => {
  await openPane(page, withRuns(world(ticket), { wi: 'run_7', title: '周报' }));
  await cardOf(page, 'note · run_7').click();
  await expect(thread(page).getByText('智能体在推进。')).toBeVisible();
  await conversation(page).getByRole('button', { name: '打开会话' }).click();
  await expect(session(page).getByText('智能体在推进。')).toBeVisible();
  await expect(rail(page).getByText(/run_7|「note」/)).toHaveCount(0);
  await cardOf(page, 'polyforge#500').click();
  await session(page).getByRole('button', { name: '看这次运行' }).click();
  await expect(conversation(page).getByRole('heading', { name: '周报' })).toBeVisible();
});

test('提前醒着的步骤不转圈；等子 agent 从 2 个到 1 个再到没有', async ({ page }) => {
  await openPane(page, withRuns(world(ticket), { wi: 'run_7', title: '周报', changes: [{ kind: 'step.started', session: 'step-write', step: 'write', model: 'claude:claude-opus-5-5' }],
    members: { waits: 2, woken: { check: { session: 'step-check', live: true } } } }));
  await cardOf(page, 'note · run_7').click();
  await expect(stepCell(page, 'write')).toContainText('等 2 个子代理');
  await expect(stepCell(page, 'check')).toHaveAttribute('data-state', 'awake');
  expect(await stepCell(page, 'check').locator('.run-step-dot').evaluate(dot => [dot, ...dot.querySelectorAll('*')].map(node => getComputedStyle(node).animationName))).not.toContain('session-spin');
  await change(page, { wi: 'run_7', members: { waits: 1 } });
  await expect(stepCell(page, 'write')).toContainText('等 1 个子代理');
  await change(page, { wi: 'run_7', members: { waits: 0, woken: {} } });
  await expect(stepCell(page, 'write')).not.toContainText('子代理');
});

test('只有子 agent 等确认：那次运行算一张红的，两个在等也只算一张，在步骤浮框里点得了', async ({ page }) => {
  const child = (id: string, name: string) => ({ id, name, harness: 'pi', cwd: '/fixture/work', context: [], startedBy: 'step-write', running: true, awaiting: true,
    fromStep: { run: 'note · run_7', step: 'write', hub: '@runs', wi: 'run_7' } });
  await openPane(page, withRuns(world(ticket), { wi: 'run_7', title: '周报', changes: [{ kind: 'step.started', session: 'step-write', step: 'write', model: 'claude:claude-opus-5-5' }] }), [], undefined,
    { sessions: [{ id: 'step-write', kind: 'step', harness: 'pi', cwd: '/fixture/work', context: [], running: true }, child('by-1', '查上周的票'), child('by-2', '查会议记录')] });
  for (const id of ['by-1', 'by-2']) await page.request.post('/__fixture/dialog', { data: { id, dialog: { id: `d-${id}`, method: 'confirm', title: '运行这条命令？', message: `npm run ${id}` } } });
  await expect(red(page)).toHaveText('1', { timeout: 15_000 });
  await expect(waiting(page).getByRole('button')).toHaveCount(1);
  await expect(waiting(page)).toContainText('子代理等你确认');
  await cardOf(page, 'note · run_7').click();
  await stepCell(page, 'write').click();
  const asked = stepFlyout(page).locator('.session-dialog').filter({ hasText: '子代理「查上周的票」' });
  const answered = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/agent/by-1'));
  await asked.getByRole('button', { name: '允许' }).click();
  await answered;
  await expect(asked).toHaveCount(0);
});

async function startOne(page: Page, starting: object, bindings: object[] = []) {
  await openPane(page, { ...withRuns(world(ticket)), starting }, [], undefined, { lanes, workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] },
    { path: '/fixture/docs', name: '说明书', bindings }, { path: '/fixture/old', name: '旧后台', bindings: [], disabled: true }] } });
  await (await openWorkflow(page)).getByRole('button', { name: '开一次' }).click();
}

test('开一次：右侧打开它，先写正在启动，起来后进它的会话，要做的和参数都在里面；没有绑项目的工作空间也能开', async ({ page }) => {
  await startOne(page, { session: null });
  const where = dialog(page).getByRole('combobox', { name: '运行工作空间' });
  await expect(where.locator('option')).toHaveText(['work', '说明书']);
  await where.selectOption('说明书');
  await expect(dialog(page).getByRole('combobox', { name: '哪个项目' })).toHaveCount(0);
  await dialog(page).getByRole('textbox', { name: '这次要做什么' }).fill('写第 52 周的周报');
  await dialog(page).getByRole('textbox', { name: 'audience' }).fill('老板');
  await dialog(page).getByRole('textbox', { name: 'audience' }).fill('全组');
  await dialog(page).getByRole('button', { name: '开始' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(conversation(page).getByRole('heading', { name: '写第 52 周的周报' })).toBeVisible();
  await expect(conversation(page).getByRole('status').filter({ hasText: '「note」的启动智能体正在启动…' })).toBeVisible();
  const [{ start }] = await writes(page) as [{ start: { name: string; cwd: string } }];
  expect(start).toEqual({ name: 'note', cwd: '/fixture/docs', text: '写第 52 周的周报', params: { audience: '全组' } });
  await change(page, { wi: 'run_21', ticket: { state: 'running', sessionId: 'agent-new' } });
  await expect(composer(page)).toBeEnabled();
  await expect(history(page).getByRole('listitem')).toContainText(['run_21']);
});

test('开一次：绑了两个项目的多出「哪个项目」，选了就带过去；起不来时写原因', async ({ page }) => {
  await startOne(page, { session: null, reason: '没有可用的模型' }, [{ profile: 'default', projects: ['docs'] }, { profile: 'lab', projects: ['site'] }]);
  await dialog(page).getByRole('combobox', { name: '运行工作空间' }).selectOption('说明书');
  const project = dialog(page).getByRole('combobox', { name: '哪个项目' });
  await expect(project.locator('option')).toHaveText(['不指定（用默认设置）', 'default/docs', 'lab/site']);
  await expect(dialog(page).getByText('未修改的参数按此项目单独设置生效')).toBeVisible();
  await project.selectOption('lab/site');
  await dialog(page).getByRole('button', { name: '开始' }).click();
  await expect(conversation(page).getByRole('alert').filter({ hasText: '「note」的启动智能体没起来' })).toContainText('没有可用的模型');
  expect(await writes(page)).toEqual([{ start: { name: 'note', cwd: '/fixture/docs', text: '', project: 'lab/site', params: {} } }]);
});

test('要有票才能跑的工作流写明原因，「去票队列」打开右侧票队列；不要票的照旧有「开一次」和「运行记录」', async ({ page }) => {
  await openPane(page, withRuns(world(ticket)), [], undefined, { lanes });
  const detail = await openWorkflow(page, 'ship');
  await expect(detail.getByRole('button', { name: '试跑' })).toBeVisible();
  await expect(detail.getByRole('button', { name: '开一次' })).toHaveCount(0);
  await expect(history(page)).toHaveCount(0);
  const reason = detail.getByText('需要工单才能执行');
  const queue = detail.getByRole('button', { name: '去工单队列' });
  const close = page.getByRole('button', { name: '关闭工单队列' });
  await expect(reason).toBeVisible();
  for (let i = 0; i < 2; i++) {
    await queue.focus();
    await Promise.all([
      page.waitForRequest('**/api/polyforge/cards*', { timeout: 5000 }),
      queue.click(),
    ]);
    await expect(panelTitle(page, '工单队列')).toBeVisible();
    await expect(close).toBeFocused();
  }
  await close.click();
  await page.getByRole('button', { name: /^note/ }).first().click();
  await expect(detail.getByRole('button', { name: '开一次' })).toBeVisible();
  await expect(history(page)).toBeVisible();
  await expect(detail).not.toContainText('需要验收');
  await expect(detail).not.toContainText('返工');
  await expect(reason).toHaveCount(0);
  await expect(queue).toHaveCount(0);
});

test('没工单的运行退回到上限时写「退回已经到上限」，不出现「返工」', async ({ page }) => {
  const limited = { ...world(), header: { ...withRuns(world()).header, max_rework: 1 }, open: [{
    wi: 'run_9', title: '每周资料汇总', state: 'waiting',
    header: { ...withRuns(world()).header, max_rework: 1 },
    changes: [
      { kind: 'step.started', session: 's1', step: 'write' },
      { kind: 'step.handed_off', session: 's1' },
      { kind: 'decision', action: 'rework', target: 'write', why: '补齐来源' },
      { kind: 'step.started', session: 's2', step: 'write' },
      { kind: 'step.handed_off', session: 's2' },
      { kind: 'decision', action: 'rework', target: 'write', why: '格式仍需调整' },
    ],
  }] };
  await openPane(page, limited);
  await cardOf(page, 'note · run_9').click();
  const limitAsk = ask(conversation(page), /退回已经到上限，还想退回 write：格式仍需调整/);
  await expect(limitAsk).toBeVisible();
  await expect(conversation(page)).not.toContainText('返工');
});

test('打开右侧栏时工作流保持两栏并可横向滚动；窗口收窄到不足 700px 时收起列表并可「返回列表」', async ({ page }) => {
  await openPane(page, withRuns(world(ticket)), [], undefined, { lanes });
  const detail = await openWorkflow(page, 'ship');
  const list = page.getByRole('navigation', { name: '工作流列表' });
  const title = detail.getByRole('heading', { name: 'ship' });
  await expect(list).toBeVisible();
  await tool(page, '工单队列').click();
  await expect(list).toBeVisible();
  await expect(title).toBeVisible();
  expect(await page.locator('.shell-center-scroll').evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
  await tool(page, '工单队列').click();

  await page.getByRole('separator', { name: '调整会话导航宽度', exact: true }).press('End');
  await page.setViewportSize({ width: 1020, height: 900 });
  await expect(list).toBeHidden();
  await expect(title).toBeVisible();
  expect(await detail.evaluate(node => node.clientWidth === node.parentElement!.clientWidth)).toBe(true);
  await expect(page.locator('.wf-page').getByRole('button', { name: '新建' })).toBeVisible();
  await expect(detail.getByRole('button', { name: '复制一份' })).toBeVisible();
  await detail.getByRole('button', { name: '返回列表' }).click();
  await expect(list).toBeVisible();
  await expect(detail).toBeHidden();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(title).toBeVisible();
  await expect(list).toBeVisible();
  await detail.getByRole('button', { name: '去工单队列' }).click();
  await expect(page.getByRole('complementary', { name: '工单队列', exact: true })).toBeVisible();
  await expect(list).toBeVisible();
  await expect(title).toBeVisible();
});

test('打开一次做完的：看得到结果，刷新卡片后还停在它上面', async ({ page }) => {
  const at = new Date(Date.now() - 600_000).toISOString();
  await openPane(page, withRuns(world(ticket), { wi: 'run_7', title: '本周待确认', state: 'waiting', at },
    { wi: 'run_6', title: '上周的周报', state: 'done', at, more: { why: '齐了', result: '写好了，在 **weekly.md**。', endedAt: new Date().toISOString(), openerName: '发版' } },
    { wi: 'run_5', title: '上上周的', state: 'failed', at, session: null, more: { why: '连续 5 次没能拉起', endedAt: new Date().toISOString() } }), [], undefined, { lanes });
  await openWorkflow(page);
  await expect(history(page).getByRole('listitem')).toHaveText([/run_7.*等你答复/, /run_6.*完成.*会话「发版」开的/, /run_5.*失败.*从「工作流」页开的.*用了 10 分/]);
  await expect(history(page)).not.toContainText('waiting');
  await history(page).getByRole('listitem').filter({ hasText: 'run_6' }).getByRole('button', { name: '打开' }).click();
  const result = conversation(page).locator('.run-result');
  await expect(result).toHaveText(/^结果齐了最后一次交接写好了，在 weekly.md。$/);
  await pane(page).getByRole('button', { name: '刷新运行中的工作流' }).click();
  await change(page, { wi: 'run_6' });
  await expect(cardOf(page, 'polyforge#500')).toHaveAttribute('aria-pressed', 'false');
  await expect(result).toBeVisible();
  await expect(composer(page)).toBeEnabled();
  await history(page).getByRole('listitem').filter({ hasText: 'run_5' }).getByRole('button', { name: '打开' }).click();
  await expect(result).toHaveText('失败连续 5 次没能拉起');
});

test('没工单的运行设了跳过步骤时，从一开始就显示「跳过」，没设跳过的仍是「未开始」', async ({ page }) => {
  const threeSteps = {
    format: 1, lane: 'note', summary: '写周报', description: '收集材料，写一份周报', ticket: 'none',
    steps: [
      { id: 'write', run: 'session', budget: '30m' },
      { id: 'check', run: 'session', budget: '15m' },
      { id: 'send', run: 'session', budget: '10m' },
    ],
  };
  await openPane(page, withRuns(
    world(ticket),
    {
      wi: 'run_11', title: '跳过核对的周报', header: threeSteps,
      settings: { step: { check: { skip: true } } },
      changes: [{ kind: 'step.started', session: 'step-write-11', step: 'write' }],
    },
    {
      wi: 'run_12', title: '全部都跑的周报', header: threeSteps,
      changes: [{ kind: 'step.started', session: 'step-write-12', step: 'write' }],
    },
  ));
  await cardOf(page, 'note · run_11').click();
  await expect(stepCell(page, 'check').locator('small')).toHaveText('跳过');
  await expect(stepCell(page, 'check')).toHaveAccessibleName('check，已跳过，看这一步的会话');
  await expect(stepCell(page, 'send').locator('small')).toHaveText('未开始');
  await cardOf(page, 'note · run_12').click();
  await expect(stepCell(page, 'check').locator('small')).toHaveText('未开始');
  await expect(stepCell(page, 'send').locator('small')).toHaveText('未开始');
});

test('运行结果的小标题在深浅主题下都使用 --muted 颜色', async ({ page }, testInfo) => {
  const at = new Date(Date.now() - 600_000).toISOString();
  await openPane(page, withRuns(world(ticket), {
    wi: 'run_16', title: '上周的周报', state: 'done', at,
    more: { why: '齐了', result: '写好了，在 **weekly.md**。', endedAt: new Date().toISOString(), openerName: '发版' },
  }), [], undefined, { lanes });
  await openWorkflow(page);
  await history(page).getByRole('listitem').filter({ hasText: 'run_16' }).getByRole('button', { name: '打开' }).click();
  const result = conversation(page).locator('.run-result');
  const subheading = result.locator('h5');
  await expect(composer(page)).toBeEnabled();
  await expect(subheading).toHaveText('最后一次交接');
  await result.scrollIntoViewIfNeeded();
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate(value => document.documentElement.setAttribute('data-theme', value), theme);
    const colors = await subheading.evaluate(node => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--muted)';
      node.parentElement!.append(probe);
      const muted = getComputedStyle(probe).color;
      probe.remove();
      return { actual: getComputedStyle(node).color, muted };
    });
    expect(colors.actual, `${theme} theme .run-result h5 color`).toBe(colors.muted);
    if (process.env.CLIENT_SHOTS === '1') {
      await conversation(page).screenshot({
        path: testInfo.outputPath(`run-result-h5-${theme}.png`),
        animations: 'disabled',
      });
    }
  }
});

const text = (id: string, source: string, words: string) => ({ role: 'user', requestId: id, content: [{ type: 'text', text: letterText({ id, from: 'session:2faf1898-ea66-41bb-8a09-6fa48381bdee', source }, words) }] });

test('结果信：点「看这次运行」各自打开对的那个，没能开跑的打开工单，子 agent 的回信没有链接；「后台」里有会话开的运行和票', async ({ page }) => {
  const ended = { wi: 'wi_b', slug: 'sandbox#600', goal: '备份提醒' }, open = world({ ...ticket, card: { opener: 'boss' } }, ended);
  Object.assign(open.runs.wi_b!.run, { status: 'done', awaiting: null });
  open.cards.pop();
  await page.route(/\/api\/polyforge\/work-items\/wi_b\?/, route => route.fulfill({ json: { item: { ...ended, id: ended.wi, project: 'sandbox', profile: 'default', status: 'done', displayStatus: 'done' } } }));
  await openPane(page, withRuns(open, { wi: 'run_7', title: '周报', more: { opener: 'boss', openerName: '主会话' } }), [], undefined,
    { sessions: [{ id: 'boss', name: '主会话', harness: 'claude', cwd: '/fixture/work', context: [text('result:run_7', 'system', 'note · run_7 做完了。'), text('result:wi_b:9', 'system', 'sandbox#600 做完了。'),
      text('start:wi_a:2026-12-30T01:02:03Z', 'system', 'polyforge#500 启动失败。'), text('result:letter-1', 'agent', '看完了，没有问题。')] }] });
  await rail(page).getByRole('button', { name: /^主会话/ }).click();
  const letters = session(page).getByRole('article');
  await expect(letters.filter({ hasText: '看完了，没有问题。' }).getByRole('button', { name: /看这次运行|打开工单/ })).toHaveCount(0);
  await letters.filter({ hasText: 'sandbox#600 做完了' }).getByRole('button', { name: '看这次运行' }).click();
  await expect(conversation(page).getByRole('heading', { name: '备份提醒' })).toBeVisible();
  await expect(conversation(page).locator('.run-conv-who')).toContainText('完成');
  await pane(page).getByRole('button', { name: '刷新运行中的工作流' }).click();
  await change(page, { wi: 'wi_a' });
  await expect(cardOf(page, 'polyforge#500')).toHaveAttribute('aria-pressed', 'false');
  await expect(conversation(page).getByRole('heading', { name: '备份提醒' })).toBeVisible();
  await letters.filter({ hasText: 'run_7 做完了' }).getByRole('button', { name: '看这次运行' }).click();
  await expect(conversation(page).getByRole('heading', { name: '周报' })).toBeVisible();
  await expect(letters.filter({ hasText: '启动失败' }).getByRole('button', { name: '打开工单' })).toBeVisible();
  const background = session(page).locator('.session-background');
  await expect(background).toHaveAccessibleName('后台：2 个子代理、任务或工作流在运行');
  await background.click();
  const list = page.getByRole('list', { name: '运行中的子代理和任务' });
  await expect(list.getByRole('button')).toHaveText([/note · run_7 周报/, /polyforge#500 登录页修复/]);
  await list.getByRole('button', { name: /polyforge#500/ }).click();
  await expect(conversation(page).getByRole('heading', { name: '登录页修复' })).toBeVisible();
  await expect(conversation(page).getByText('会话「主会话」开的')).toBeVisible();
});

test('票队列：红色数字对，已开跑的能「去看」，在排队的留在原处；刷新页面后还是原来那个面板', async ({ page }) => {
  await openPane(page, { ...queueWorld(), cards: [...queueWorld().cards, ...world(ticket).cards], runs: world(ticket).runs });
  await expect(red(page)).toHaveCount(0);
  await expect(red(page, '工单队列')).toHaveText('4');
  await toQueue(page);
  const start = (ref: string) => pane(page).getByRole('listitem').filter({ hasText: ref }).getByRole('button', { name: /执行/ });
  await page.route('**/api/polyforge/prep', route => route.fulfill({ json: { ok: true, action: 'submit', state: 'queued', queuedReason: 'waiting for a free execution slot' } }), { times: 1 });
  await start('polyforge#612').click();
  await expect(page.getByText('polyforge#612 已提交，排队中')).toBeVisible();
  await expect(panelTitle(page, '工单队列')).toBeVisible();
  await start('polyforge#633').click();
  const started = page.locator('.desktop-toast').filter({ hasText: 'polyforge#633 已开始执行' });
  await expect(started).toBeVisible();
  await page.route('**/api/polyforge/cards**', async route => {
    const reply = await (await route.fetch()).json();
    await new Promise(resolve => setTimeout(resolve, 1_500));
    await route.fulfill({ json: { ...reply, cards: reply.cards.map((card: { wi: string }) => card.wi === 'wi_ask' ? { ...card, status: 'running', group: 'running' } : card) } });
  });
  await started.getByRole('button', { name: '查看' }).click();
  await expect(panelTitle(page, '运行中的工作流')).toBeVisible();
  await expect(cardOf(page, 'polyforge#633')).toHaveAttribute('aria-pressed', 'true');
  await toQueue(page);
  const saved = page.waitForRequest(request => request.url().endsWith('/api/client-state') && request.method() === 'PATCH');
  await toRunning(page);
  await saved;
  await page.reload();
  await expect(panelTitle(page, '运行中的工作流')).toBeVisible();
  await toQueue(page);
  await page.waitForTimeout(500);
  await page.reload();
  await expect(panelTitle(page, '工单队列')).toBeVisible();
});

test('无票运行带条件支路与流水线进度时展示淡显支路与可展开单元进度', async ({ page }) => {
  const customHeader = {
    ...dagDevelopHeader,
    lane: 'review-flow',
    steps: dagDevelopHeader.steps.map(step => step.run.startsWith('tool:') ? { ...step, run: 'session' } : step),
  };
  await openPane(page, withRuns(world(ticket), {
    wi: 'run_9',
    workflow: 'review-flow',
    title: '文档巡检',
    header: customHeader,
    changes: [
      { kind: 'step.started', step: 'build', session: 'step-write' },
      { kind: 'step.handed_off', session: 'step-write' },
      { kind: 'step.started', step: 'publish', session: 'step-pub' },
    ],
    pipelines: [{
      progress: 'artifacts/build/units.json',
      steps: ['build', 'review'],
      status: 'ok',
      units: [{ id: 'u1', label: '章节 1', step: 'review', state: 'done', note: '已合入' }],
    }],
  } as never));
  await cardOf(page, 'review-flow · run_9').click();
  await expect(steps(page)).toBeVisible();
  await expect(stepCell(page, '诊断')).toHaveAttribute('data-untriggered', 'true');
  await expect(stepCell(page, '诊断')).toContainText('没过才走');
  await conversation(page).locator('.run-pipe-toggle').click();
  await expect(conversation(page).locator('.wf-pipe-grid')).toContainText('章节 1');
});
