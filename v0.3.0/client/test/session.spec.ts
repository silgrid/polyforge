// carries: v0.3.0/client/src/renderer/**, v0.3.0/client/src/shared/**
import { test, expect } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';

type TraceEntry = { type?: string; answer?: unknown };
async function commandTrace(request: APIRequestContext): Promise<TraceEntry[]> {
  return (await request.get('/__fixture/trace')).json();
}

async function connect(page: Page, mode: 'cookie' | 'basic' = 'cookie') {
  await page.goto('/');
  await page.getByRole('button', { name: '设置工作站', exact: true }).click();
  await page.getByLabel('工作站地址').fill(new URL(page.url()).origin);
  await page.getByLabel('认证').selectOption(mode);
  await page.getByLabel('Pi Web 密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

test.beforeEach(async ({ request }) => { expect((await request.post('/__fixture/reset')).ok()).toBe(true); });

test('Cookie, both histories and a new Pi turn, reconciled once', async ({ page, request }) => {
  await connect(page);
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  await page.getByRole('button', { name: 'Claude 历史' }).click();
  await expect(page.getByText('Claude 历史回答')).toBeVisible();
  const beforeCreate = await (await request.get('/__fixture/trace')).json();
  expect(beforeCreate.some((entry: { pathname: string }) => entry.pathname.endsWith('/events'))).toBe(false);
  // 「+」 opens the new session's tab at once, in the workspace of the session the pane shows.
  const created = page.waitForRequest(request => new URL(request.url()).pathname === '/api/agent/new');
  await page.getByRole('button', { name: '新建标签', exact: true }).click();
  expect((await created).postDataJSON()).toEqual({ type: 'ensure_session', cwd: '/fixture/work', harness: 'pi' });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '新会话' })).toBeVisible();
  await page.getByLabel('消息', { exact: true }).fill('新的 Pi 提问');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  expect((await request.post('/__fixture/release', { data: { id: 'fixture-1' } })).ok()).toBe(true);
  const thread = page.getByRole('region', { name: '会话历史' });
  await expect(thread.getByText('流式回答完成', { exact: true })).toHaveCount(1);
  await expect(thread.getByText('新的 Pi 提问', { exact: true })).toHaveCount(1);
  await expect(page.getByText('空闲', { exact: true })).toBeVisible();
  await expect(page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '新的 Pi 提问' })).toBeVisible();
});

test.describe('composer facts', () => {
  test.use({ timezoneId: 'Asia/Shanghai' });

  test('the context meter, message times and queued texts follow the lease and the event stream', async ({ page, request }, testInfo) => {
    const timestamp = Date.parse('2026-11-25T14:51:00+08:00');
    await request.post('/__fixture/reset', { data: { usage: { usedTokens: 68_600, contextWindow: 272_000 }, timestamp } });
    await connect(page);
    await page.getByRole('button', { name: 'Pi 历史' }).click();
    const meter = page.locator('.session-context-meter');
    // An idle session has no event stream: the lease reports the last usage.
    await expect(meter).toHaveText('25.22%68,600 / 272,000');
    await expect(meter).toHaveAttribute('title', '上下文用量，25.22%，68,600 / 272,000 tokens · 查看详情');
    // The ring opens the usage detail.
    const detail = page.getByRole('dialog', { name: '上下文用量' });
    await meter.click();
    await expect(detail.locator('strong')).toHaveText('68,600 / 272,000 tokens · 25.22%');
    await expect(detail).toContainText('工作站在最近一次模型回复后报告用量。');
    await page.keyboard.press('Escape');
    await expect(detail).toBeHidden();
    const prompt = page.getByRole('region', { name: '会话历史' }).locator('article[data-role="user"]').first();
    await expect(prompt.locator('time')).toHaveText('11月25日 14:51');
    await expect(prompt.locator('time')).toHaveAttribute('datetime', new Date(timestamp).toISOString());
    await expect(page.getByRole('region', { name: '会话历史' }).locator('article[data-role="assistant"] time')).toHaveCount(0);

    await page.getByLabel('消息', { exact: true }).fill('继续');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.locator('[data-streaming]')).toContainText('流式');
    const emit = (event: object) => request.post('/__fixture/emit', { data: { id: 'seed-pi', event } });
    await emit({ type: 'context_usage', usedTokens: 1_000 });
    await expect(meter).toHaveText('—1,000 / —');
    // Esc closes the detail without stopping the running turn.
    await meter.click();
    await expect(detail.locator('strong')).toHaveText('1,000 tokens · 当前模型上限未知');
    await page.keyboard.press('Escape');
    await expect(detail).toBeHidden();
    await expect(page.locator('.session-state')).toHaveText('运行中');
    expect((await commandTrace(request)).filter(entry => entry.type === 'abort')).toEqual([]);
    await emit({ type: 'context_usage', usedTokens: 1_000, contextWindow: 200_000 });
    await expect(meter).toHaveText('0.5%1,000 / 200,000');
    await emit({ type: 'queue_update', steeringCount: 1, followUpCount: 2, steering: ['先停一下\n第二行'], followUp: ['补充测试', '更新文档'] });
    const queue = page.getByRole('list', { name: '等待投递的消息' });
    await expect(queue.getByRole('listitem')).toHaveText(['立即引导 · 先停一下', '排队后续 · 补充测试', '排队后续 · 更新文档']);
    await expect(page.getByText('等待投递 3 条')).toBeVisible();
    await page.locator('.session-dock').screenshot({ path: testInfo.outputPath('client-context-meter-queue.png') });
    expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
    await expect(page.getByText(/等待投递/)).toHaveCount(0);
    // Switching tabs remounts the session; the lease restores the last usage.
    await page.getByRole('button', { name: 'Claude 历史' }).click();
    await expect(meter).toHaveText('—用量未报告');
    await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
    await expect(meter).toHaveText('0.5%1,000 / 200,000');
  });
});

test('connected empty workstation keeps the desktop shell and starts a general conversation without a current session', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { empty: true } })).ok()).toBe(true);
  await connect(page);
  const jobs = page.getByRole('complementary', { name: '工单', exact: true });
  if (!(await jobs.isVisible())) await page.getByRole('button', { name: '工单', exact: true }).click();
  await expect(jobs.getByText('暂无活动工单', { exact: true })).toBeVisible();
  await jobs.getByRole('button', { name: '关闭工单栏' }).click();
  await expect(jobs).toHaveCount(0);
  await page.getByRole('button', { name: '工单', exact: true }).click();
  await expect(jobs).toBeVisible();
  const created = page.waitForRequest(request => new URL(request.url()).pathname === '/api/agent/new');
  await page.getByRole('main').getByRole('button', { name: '新建会话', exact: true }).click();
  expect((await created).postDataJSON()).toEqual({ type: 'ensure_session', cwd: '/fixture', harness: 'pi' });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.conversation-pane[data-session="fixture-1"]')).toBeVisible();
});

async function openWaitingJob(page: Page, request: APIRequestContext, jobMode: 'ack' | 'lost') {
  expect((await request.post('/__fixture/reset', { data: { jobMode } })).ok()).toBe(true);
  await connect(page);
  const jobs = page.getByRole('complementary', { name: '工单', exact: true });
  await jobs.getByRole('button', { name: /polyforge#999/ }).click();
  await expect(jobs.getByText('请确认下一步。', { exact: true })).toBeVisible();
  return jobs;
}

async function jobAnswerPosts(request: APIRequestContext) {
  const trace: { method: string; pathname: string; answer?: unknown }[] = await (await request.get('/__fixture/trace')).json();
  return trace.filter(entry => entry.method === 'POST' && entry.pathname === '/api/polyforge/answer').map(entry => entry.answer);
}

test('job pane sends the owner text verbatim through the selected Cell and shows the receipt', async ({ page, request }) => {
  const jobs = await openWaitingJob(page, request, 'ack');
  await expect(jobs.getByText('审查', { exact: true })).toBeVisible();
  const text = '  按现有计划继续。\n保留原文。 ';
  await jobs.getByRole('textbox').fill(text);
  await jobs.getByRole('button', { name: /提交答复/ }).click();
  await expect(jobs.getByText(/已记录/)).toBeVisible();
  await expect.poll(() => jobAnswerPosts(request)).toEqual([{ wi: 'wi_fixture1', profile: 'public', text }]);
});

test('job pane refreshes a changed question without submitting the stale reply', async ({ page, request }) => {
  const jobs = await openWaitingJob(page, request, 'ack');
  await jobs.getByRole('textbox').fill('答复原问题');
  await request.post('/__fixture/job-question');
  await jobs.getByRole('button', { name: /提交答复/ }).click();
  await expect(jobs.getByText('请回答更新后的问题。', { exact: true })).toBeVisible();
  await jobs.getByText('先前问题的草稿与提交记录', { exact: true }).click();
  await expect(jobs.getByText('待答问题已变化', { exact: true })).toBeVisible();
  await expect(jobs.getByText('答复原问题', { exact: true })).toBeVisible();
  expect(await jobAnswerPosts(request)).toEqual([]);
});

test('job pane keeps an unconfirmed reply and does not post it again on refresh', async ({ page, request }) => {
  const jobs = await openWaitingJob(page, request, 'lost');
  const reply = jobs.getByRole('textbox');
  await reply.fill('只发一遍');
  await jobs.getByRole('button', { name: /提交答复/ }).click();
  await expect(jobs.getByText(/结果未知/)).toBeVisible();
  await expect(reply).toHaveValue('只发一遍');
  await jobs.getByRole('button', { name: /刷新.*工单/ }).click();
  await expect(jobs.getByRole('button', { name: /提交答复/ })).toBeDisabled();
  expect(await jobAnswerPosts(request)).toEqual([{ wi: 'wi_fixture1', profile: 'public', text: '只发一遍' }]);
});

test('desktop session tabs open and close without starting idle runtimes', async ({ page, request }) => {
  await connect(page);
  const tabs = page.getByRole('tablist');
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  await expect(tabs.getByRole('tab', { name: 'Pi 历史' })).toHaveAttribute('aria-selected', 'true');
  await page.getByLabel('消息', { exact: true }).fill('保留 Pi 标签的草稿');
  await page.getByRole('button', { name: 'Claude 历史' }).click();
  await expect(tabs.getByRole('tab', { name: 'Claude 历史' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByLabel('消息', { exact: true })).toHaveValue('');
  await tabs.getByRole('tab', { name: 'Pi 历史' }).click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  await expect(page.getByLabel('消息', { exact: true })).toHaveValue('保留 Pi 标签的草稿');
  await page.getByRole('button', { name: '关闭 Pi 历史', exact: true }).click();
  await expect(tabs.getByRole('tab', { name: 'Pi 历史' })).toHaveCount(0);
  await expect(tabs.getByRole('tab', { name: 'Claude 历史' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('Claude 历史回答')).toBeVisible();
  const trace = await (await request.get('/__fixture/trace')).json();
  expect(trace.some((entry: { pathname: string }) => entry.pathname.endsWith('/events'))).toBe(false);
});

test('Basic and a Claude turn recover history and SSE without replaying the prompt', async ({ page, request }) => {
  await connect(page, 'basic');
  await page.getByRole('main').getByRole('button', { name: '新建会话', exact: true }).click();
  await expect(page.locator('.conversation-pane[data-session="fixture-1"]')).toBeVisible();
  // Before the first message the composer's Harness chip moves the tab to a Claude Code session (fixture-2).
  await page.getByRole('button', { name: '选择 Harness', exact: true }).click();
  await page.getByRole('option', { name: /^Claude Code/ }).click();
  await expect(page.locator('.conversation-pane[data-session="fixture-2"]')).toBeVisible();
  await page.getByLabel('消息', { exact: true }).fill('需要权限');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  await expect(page.getByText('等待权限或输入', { exact: true })).toBeVisible();
  await page.getByLabel('消息', { exact: true }).fill('保留下一条草稿');
  await request.post('/__fixture/drop', { data: { id: 'fixture-2', failures: 1, missedText: '断线期间完成的消息' } });
  await expect(page.getByText(/正在重新连接/)).toBeVisible();
  await expect(page.getByText(/实时事件已连接/)).toBeVisible();
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  await expect(page.getByText('断线期间完成的消息', { exact: true })).toHaveCount(1);
  await expect(page.getByText('需要权限', { exact: true })).toHaveCount(1);
  await expect(page.getByLabel('消息', { exact: true })).toHaveValue('保留下一条草稿');
  await expect(page.getByRole('button', { name: '未命名会话 Claude Code' })).toHaveAttribute('aria-current', 'true');
  await page.getByRole('button', { name: '停止', exact: true }).click();
  await expect(page.getByText('已暂停', { exact: true })).toBeVisible();
  const trace = await (await request.get('/__fixture/trace')).json();
  expect(trace.filter((entry: { type?: string }) => entry.type === 'prompt')).toHaveLength(1);
  expect(trace.filter((entry: { pathname: string }) => entry.pathname.endsWith('/events'))).toHaveLength(3);
  expect(trace).toEqual(expect.arrayContaining([
    expect.objectContaining({ pathname: '/api/agent/new', type: 'ensure_session', harness: 'claude' }),
    expect.objectContaining({ pathname: '/api/agent/fixture-2', type: 'abort' }),
  ]));
  // The workstation dialog opens from the station menu; once disconnected, from the empty state.
  await page.locator('.shell-station-menu summary').click();
  await page.getByRole('button', { name: '编辑当前连接', exact: true }).click();
  await page.getByRole('button', { name: '断开连接' }).click();
  await expect(page.getByRole('heading', { name: '连接工作站' })).toBeVisible();
  await page.getByRole('button', { name: '设置工作站', exact: true }).click();
  await expect(page.getByLabel('工作站地址')).toHaveValue(new URL(page.url()).origin);
  await expect(page.getByLabel('Pi Web 密码')).toHaveValue('');
});

test('foreground retry stops after three failed attempts and allows manual recovery', async ({ page, request }) => {
  await connect(page);
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  await page.getByLabel('消息', { exact: true }).fill('断线预算');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  await request.post('/__fixture/drop', { data: { id: 'seed-pi', failures: 3 } });
  await expect(page.getByRole('alert')).toContainText('请刷新历史以重试');
  const trace = await (await request.get('/__fixture/trace')).json();
  expect(trace.filter((entry: { pathname: string }) => entry.pathname.endsWith('/events'))).toHaveLength(4);
  expect(trace.filter((entry: { type?: string }) => entry.type === 'prompt')).toHaveLength(1);
  await page.getByRole('button', { name: '刷新历史' }).click();
  await expect(page.locator('[data-streaming]')).toContainText('流式');
});

test('idle history without SSE recovers after an API outage and retains its unsent draft', async ({ page, request }) => {
  await page.clock.install();
  await connect(page);
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  const composer = page.getByLabel('消息', { exact: true });
  const send = page.getByRole('button', { name: '发送', exact: true });
  await composer.fill('工作站重启期间保留的草稿');
  const trace = async () => (await (await request.get('/__fixture/trace')).json()) as { pathname: string; type?: string }[];
  const leases = async () => (await trace()).filter(entry => entry.pathname.endsWith('/lease')).length;
  await expect.poll(leases).toBe(1);
  await request.post('/__fixture/outage', { data: { offline: true } });
  await page.clock.fastForward(32_500);
  await expect(page.getByText(/正在重新连接/)).toBeVisible();
  await expect(send).toBeDisabled();
  // Initial lease, failed idle poll, and three failed recovery probes.
  await expect.poll(leases, { timeout: 7_000 }).toBeGreaterThanOrEqual(5);
  await expect(page.getByText(/正在重新连接/)).toBeVisible();
  await request.post('/__fixture/outage', { data: { offline: false, id: 'seed-pi', missedText: '恢复后读到的历史' } });
  await expect(page.getByText('恢复后读到的历史', { exact: true })).toHaveCount(1, { timeout: 8_000 });
  await expect(page.getByText('Pi 历史回答')).toHaveCount(1);
  await expect(composer).toHaveValue('工作站重启期间保留的草稿');
  await expect(send).toBeEnabled();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect((await trace()).filter(entry => entry.type === 'prompt' || entry.pathname.endsWith('/events'))).toHaveLength(0);
});

test('unknown capabilities remain read-only and failed send retains the draft', async ({ page, request }) => {
  await request.post('/__fixture/reset', { data: { claude: 'unknown', reject: true } });
  await connect(page);
  await page.getByRole('button', { name: 'Claude 历史' }).click();
  await expect(page.getByText(/无法确认工作站的 Claude/)).toBeVisible();
  await expect(page.getByLabel('消息', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '未知会话' }).click();
  await expect(page.getByText(/未知 Harness/)).toBeVisible();
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  await page.getByLabel('消息', { exact: true }).fill('请保留草稿');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Fixture rejected prompt');
  await expect(page.getByLabel('消息', { exact: true })).toHaveValue('请保留草稿');
});

test('Pi answers a native confirmation, pauses on stop, and resumes the same history by hand', async ({ page, request }) => {
  await connect(page);
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  const draft = page.getByLabel('消息', { exact: true });
  const resume = page.getByRole('button', { name: '恢复', exact: true });
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  await expect(resume).toHaveCount(0);
  await draft.fill('测试 Pi 会话');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toBeVisible();
  const data = { id: 'seed-pi', dialog: { id: 'pi-confirm', method: 'confirm', title: '确认操作？', message: '测试工作站的确认' } };
  expect((await request.post('/__fixture/dialog', { data })).ok()).toBe(true);
  await page.getByRole('button', { name: '拒绝', exact: true }).click();
  await expect(page.getByText('确认操作？')).toHaveCount(0);
  await page.getByRole('button', { name: '停止', exact: true }).click();
  await expect(page.getByText('已暂停', { exact: true })).toBeVisible();
  // 已暂停 and 恢复 survive the remount of a tab switch.
  await page.getByRole('button', { name: 'Claude 历史' }).click();
  await expect(page.getByText('Claude 历史回答')).toBeVisible();
  await page.getByRole('tab', { name: 'Pi 历史' }).click();
  await expect(page.getByText('已暂停', { exact: true })).toBeVisible();
  await expect(resume).toBeVisible();
  await draft.fill('恢复后手动发送');
  await resume.click();
  await expect(page.getByText(/实时事件已连接/)).toBeVisible();
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await expect(resume).toHaveCount(0);
  await expect(page.getByText('Pi 历史回答')).toHaveCount(1);
  await expect(draft).toHaveValue('恢复后手动发送');
  const trace = () => commandTrace(request);
  await expect.poll(async () => (await trace()).filter(entry => entry.type === 'resume').length).toBe(1);
  expect((await trace()).filter(entry => entry.type === 'prompt')).toHaveLength(1);
  expect((await trace()).filter(entry => entry.type === 'extension_ui_response').map(entry => entry.answer)).toEqual([
    { type: 'extension_ui_response', id: 'pi-confirm', confirmed: false },
  ]);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.getByRole('region', { name: '会话历史' }).getByText('恢复后手动发送', { exact: true })).toBeVisible();
  expect((await trace()).filter(entry => entry.type === 'prompt')).toHaveLength(2);
});

test('Claude replays a pending input and the desktop never repeats an answer with a lost response', async ({ page, request }) => {
  await request.post('/__fixture/reset', { data: { loseAnswer: true } });
  await connect(page);
  await page.getByRole('button', { name: 'Claude 历史' }).click();
  await page.getByLabel('消息', { exact: true }).fill('测试 Claude 会话');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toBeVisible();
  const post = (operation: string, data: object) => request.post(`/__fixture/${operation}`, { data: { id: 'seed-claude', ...data } });
  const dialog = { id: 'claude-permission:test:1', method: 'input', title: '输入参数', placeholder: '参数值' };
  await post('dialog', { dialog: { ...dialog, id: 'expired', expiresAt: Date.now() - 1_000 } });
  await expect(page.getByText('请求期限已过。')).toBeVisible();
  await expect(page.getByRole('button', { name: '提交答复' })).toBeDisabled();
  await post('dialog', { dialog });
  await post('drop', { failures: 0 });
  const input = page.getByPlaceholder('参数值');
  await expect(input).toBeEnabled();
  await input.fill('测试参数');
  await page.getByRole('button', { name: '提交答复' }).click();
  await expect(page.getByText(/命令结果未知/)).toBeVisible();
  await post('drop', { failures: 0 });
  await expect(page.getByText(/此请求此前已提交过答复/)).toBeVisible();
  await expect(page.getByRole('button', { name: '提交答复' })).toBeDisabled();
  const trace = await commandTrace(request);
  expect(trace.filter(entry => entry.type === 'extension_ui_response').map(entry => entry.answer)).toEqual([
    { type: 'extension_ui_response', id: dialog.id, value: '测试参数' },
  ]);
});

test('lost prompt response retains the draft for manual history reconciliation', async ({ page, request }) => {
  await request.post('/__fixture/reset', { data: { losePrompt: true } });
  await connect(page);
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  const text = '请求已到达但响应丢失';
  const draft = page.getByLabel('消息', { exact: true });
  await draft.fill(text);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.getByText(/发送结果未知/)).toBeVisible();
  await page.getByRole('button', { name: 'Claude 历史' }).click();
  await page.getByRole('tab', { name: 'Pi 历史' }).click();
  await expect(page.getByText(/发送结果未知/)).toBeVisible();
  await expect(draft).toHaveValue(text);
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: '刷新历史' }).click();
  await expect(page.getByRole('region', { name: '会话历史' }).getByText(text, { exact: true })).toHaveCount(1);
  await expect(page.getByRole('button', { name: '再次发送' })).toBeVisible();
  const trace = await commandTrace(request);
  expect(trace.filter(entry => entry.type === 'prompt')).toHaveLength(1);
});

test('Pi pages older transcript entries without starting the session or duplicating messages', async ({ page, request }) => {
  await request.post('/__fixture/reset', { data: { pagination: true } });
  await connect(page);
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  await page.getByRole('button', { name: '加载更早记录' }).click();
  const thread = page.getByRole('region', { name: '会话历史' });
  await expect(thread.getByText('更早的 Pi 记录')).toHaveCount(1);
  await expect(thread.getByRole('article').first()).toContainText('更早的 Pi 记录');
  await page.getByRole('button', { name: '刷新历史' }).click();
  await expect(thread.getByText('更早的 Pi 记录')).toHaveCount(1);
  await expect(thread.getByText('Pi 历史回答')).toHaveCount(1);
  await expect(page.getByRole('button', { name: '加载更早记录' })).toHaveCount(0);
  const trace: { pathname: string; type?: string }[] = await (await request.get('/__fixture/trace')).json();
  expect(trace.filter(entry => entry.pathname.endsWith('/context'))).toHaveLength(1);
  expect(trace.filter(entry => entry.pathname.endsWith('/events') || entry.type === 'prompt')).toHaveLength(0);
});

// A scroll event and the rAF that saves the reading position both land within two frames.
const nextFrames = (page: Page) => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const piText = (role: 'user' | 'assistant', text: string) => ({ role, content: [{ type: 'text', text }] });
async function longPiHistory(page: Page, turns = 30) {
  const messages = Array.from({ length: turns }, (_, turn) => [
    piText('user', `问题 ${turn + 1}`),
    piText('assistant', `回答 ${turn + 1}：${'这是一段用于滚动的历史内容。'.repeat(24)}`),
  ]).flat();
  await page.route(/\/api\/sessions\/seed-pi\?/, route => route.fulfill({
    json: { sessionId: 'seed-pi', context: { messages, entryIds: messages.map((_, index) => `entry-${index}`), hasMore: false } },
  }));
}

test('composer attachments show names, upload files without touching the draft, and render sent records', async ({ page, request }, info) => {
  await connect(page);
  const uploads: string[] = [];
  const stored = (name: string) => `.polyforge-attachments/0b5f1a2c-1d2e-4f3a-8b9c-0d1e2f3a4b5c-${name.replace(/[^\p{L}\p{M}\p{N}._-]/gu, '_')}`;
  await page.route(/\/api\/sessions\/seed-pi\/uploads\?/, route => {
    const name = new URL(route.request().url()).searchParams.get('name')!;
    uploads.push(name);
    return route.fulfill({ json: { path: stored(name) } });
  });
  await page.route(/\/api\/sessions\/seed-pi\/file-preview\?/, route => route.fulfill({
    json: { path: new URL(route.request().url()).searchParams.get('path'), text: 'attachment content\n', truncated: false },
  }));
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  const draft = page.getByLabel('消息', { exact: true });
  const pending = page.getByRole('list', { name: '待发送附件' });
  const files = page.locator('.session-attachments input[type=file]');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jTaUAAAAASUVORK5CYII=', 'base64');
  await expect(page.getByRole('button', { name: '添加附件', exact: true })).toHaveAttribute('title', /每条消息最多 8 个附件，合计不超过 20 MB。/);
  await files.setInputFiles([
    { name: 'pixel.png', mimeType: 'image/png', buffer: png },
    { name: 'review notes.txt', mimeType: 'text/plain', buffer: Buffer.from('attachment content\n') },
  ]);
  await expect(pending.getByRole('listitem')).toHaveCount(2);
  await expect(pending.getByRole('listitem').nth(0)).toContainText(`pixel.png${png.length} B`);
  await expect(pending.getByRole('listitem').nth(1)).toContainText('review notes.txt19 B');
  await page.screenshot({ path: info.outputPath('composer-attachments-1100x740.png'), animations: 'disabled' });
  await expect(draft).toHaveValue('');
  expect(uploads).toEqual(['review notes.txt']);
  await pending.getByRole('button', { name: '移除附件 pixel.png', exact: true }).click();
  await expect(pending.getByRole('listitem')).toHaveCount(1);
  await files.setInputFiles(Array.from({ length: 8 }, (_, index) => ({ name: `note-${index}.md`, mimeType: 'text/markdown', buffer: Buffer.from('#') })));
  await expect(page.getByRole('alert')).toHaveText('每条消息最多 8 个附件，合计不超过 20 MB。');
  await expect(pending.getByRole('listitem')).toHaveCount(1);
  expect(uploads).toEqual(['review notes.txt']);

  await draft.fill('请看附件');
  const prompt = page.waitForRequest(item => item.method() === 'POST' && item.url().endsWith('/api/agent/seed-pi') && item.postDataJSON()?.type === 'prompt');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  expect((await prompt).postDataJSON().message).toBe(`请看附件\n\n@${stored('review notes.txt')}`);
  await expect(pending).toHaveCount(0);
  await expect(draft).toHaveValue('');
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  const thread = page.getByRole('region', { name: '会话历史' });
  await expect(thread.getByText('请看附件', { exact: true })).toHaveCount(1);
  await expect(thread.getByText(/@\.polyforge-attachments/)).toHaveCount(0);
  const record = thread.getByRole('list', { name: '消息附件' }).locator('details');
  await expect(record.locator('summary')).toContainText('附件 · review_notes.txt文本');
  await record.locator('summary').click();
  await expect(record.getByLabel('附件预览 review_notes.txt')).toHaveText('attachment content\n');
  await page.screenshot({ path: info.outputPath('attachment-record-1100x740.png'), animations: 'disabled' });
});

test('switching tabs restores the reading position and keeps a bottom-following thread at the bottom', async ({ page }) => {
  await longPiHistory(page);
  await connect(page);
  const tabs = page.getByRole('tablist');
  const thread = page.getByRole('region', { name: '会话历史' });
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  await expect(thread.getByText('问题 30', { exact: true })).toBeVisible();
  const atBottom = () => thread.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight < 2);
  await expect.poll(atBottom).toBe(true);
  await thread.evaluate(el => { el.scrollTop = 1_200; });
  const top = await thread.evaluate(el => el.scrollTop);
  await nextFrames(page);
  await page.getByRole('button', { name: 'Claude 历史' }).click();
  await expect(page.getByText('Claude 历史回答')).toBeVisible();
  await tabs.getByRole('tab', { name: 'Pi 历史' }).click();
  await expect(thread.getByText('问题 30', { exact: true })).toBeAttached();
  await expect.poll(() => thread.evaluate(el => el.scrollTop)).toBeGreaterThan(top - 2);
  expect(await thread.evaluate(el => el.scrollTop)).toBeLessThan(top + 2);
  await expect.poll(atBottom).toBe(false);

  await thread.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await nextFrames(page);
  await tabs.getByRole('tab', { name: 'Claude 历史' }).click();
  await expect(page.getByText('Claude 历史回答')).toBeVisible();
  await tabs.getByRole('tab', { name: 'Pi 历史' }).click();
  await expect(thread.getByText('问题 30', { exact: true })).toBeVisible();
  await expect.poll(atBottom).toBe(true);
});

test('turn rail moves between markers with arrow keys and Esc returns from the target', async ({ page }) => {
  await longPiHistory(page, 6);
  await connect(page);
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  const rail = page.getByRole('navigation', { name: '会话轮次' });
  const markers = rail.getByRole('button');
  await expect(markers).toHaveCount(6);
  await markers.first().focus();
  await page.keyboard.press('ArrowDown');
  await expect(markers.nth(1)).toBeFocused();
  await page.keyboard.press('End');
  await expect(markers.nth(5)).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(markers.nth(5)).toBeFocused();
  await page.keyboard.press('Home');
  await expect(markers.first()).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(markers.first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  const target = page.locator(`[id="${await markers.nth(1).getAttribute('aria-controls')}"]`);
  await expect(target).toBeFocused();
  await expect(target).toContainText('问题 2');
  await expect(markers.nth(1)).toHaveAttribute('aria-current', 'location');
  await page.keyboard.press('Escape');
  await expect(markers.nth(1)).toBeFocused();
});

test('conversation width and font size follow the shell preferences on the document element', async ({ page }) => {
  await connect(page);
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  const transcript = page.locator('.session-transcript');
  const composer = page.locator('.session-composer');
  const body = page.locator('.session-message[data-role="assistant"] .session-message-body').first();
  const maxWidth = (locator: typeof transcript) => locator.evaluate(el => getComputedStyle(el).maxWidth);
  await expect.poll(() => maxWidth(transcript)).toBe('100%');
  await expect.poll(() => body.evaluate(el => getComputedStyle(el).fontSize)).toBe('14px');
  await page.evaluate(() => {
    document.documentElement.dataset.chatWidth = 'narrow';
    document.documentElement.style.setProperty('--pf-chat-font-size', '18px');
  });
  await expect.poll(() => maxWidth(transcript)).toBe('680px');
  await expect.poll(() => maxWidth(composer)).toBe('680px');
  await expect.poll(() => composer.evaluate(el => el.getBoundingClientRect().width)).toBeLessThanOrEqual(680);
  await expect.poll(() => body.evaluate(el => getComputedStyle(el).fontSize)).toBe('18px');
  await page.evaluate(() => { document.documentElement.dataset.chatWidth = 'moderate'; });
  await expect.poll(() => maxWidth(transcript)).toBe('960px');
  await page.evaluate(() => { document.documentElement.dataset.chatWidth = 'tiled'; });
  await expect.poll(() => maxWidth(transcript)).toBe('100%');
});
