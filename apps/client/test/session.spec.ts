// carries: apps/client/src/renderer/**, apps/client/src/shared/**
import { test, expect } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { expectSettingsPage, goToSettings } from './settings-nav.ts';

type TraceEntry = { type?: string; answer?: unknown };
async function commandTrace(request: APIRequestContext): Promise<TraceEntry[]> {
  return (await request.get('/__fixture/trace')).json();
}

/** Signs in the way a host's page does: the address is the page's own, only the host password is asked. */
async function connect(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

test.beforeEach(async ({ request }) => { expect((await request.post('/__fixture/reset')).ok()).toBe(true); });

/** Refreshes the history the way the session list refreshes: a wheel pulled past the top of the thread. */
async function pullHistory(page: Page) {
  const thread = page.getByRole('region', { name: '会话历史' });
  await thread.evaluate(el => { el.scrollTop = 0; });
  await thread.hover();
  // A wheel gesture ends after 300ms without events; each pull starts its own.
  await page.waitForTimeout(350);
  await page.mouse.wheel(0, -120);
}

test('Cookie, both histories and a new Pi turn, reconciled once', async ({ page, request }) => {
  await connect(page);
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  await page.getByRole('button', { name: 'Claude 历史' }).click();
  await expect(page.getByText('Claude 历史回答')).toBeVisible();
  const beforeCreate = await (await request.get('/__fixture/trace')).json();
  expect(beforeCreate.some((entry: { pathname: string }) => entry.pathname.startsWith('/api/stream'))).toBe(false);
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
    await expect(detail.locator('strong')).toHaveText('68,600 / 272,000 tokens');
    await expect(detail.locator('.session-context-total')).toContainText('25.22%');
    await expect(detail).toContainText('按最近一次回复统计');
    await page.keyboard.press('Escape');
    await expect(detail).toBeHidden();
    const prompt = page.getByRole('region', { name: '会话历史' }).locator('article[data-role="user"]').first();
    await expect(prompt.locator('time')).toHaveText(/^(\d{4}-)?11-25 14:51$/);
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
    // A window the host did not report leaves its part out.
    await expect(detail.locator('strong')).toHaveText('1,000 tokens');
    await expect(detail.getByRole('meter')).toHaveCount(0);
    await expect(detail).not.toContainText('未知');
    await page.keyboard.press('Escape');
    await expect(detail).toBeHidden();
    await expect(page.locator('.session-state')).toHaveText('运行中');
    expect((await commandTrace(request)).filter(entry => entry.type === 'abort')).toEqual([]);
    await emit({ type: 'context_usage', usedTokens: 1_000, contextWindow: 200_000 });
    await expect(meter).toHaveText('0.5%1,000 / 200,000');
    await emit({ type: 'queue_update', steeringCount: 1, followUpCount: 2, steering: ['先停一下\n第二行'], followUp: ['补充测试', '更新文档'] });
    // Queued from another page: the host lists them without request IDs, so they show as a count.
    const queue = page.getByRole('region', { name: '待发送', exact: true });
    await expect(queue).toContainText('另有 3 条来自其他页面');
    await expect(queue.getByText('待发送 3 条')).toBeVisible();
    await page.locator('.session-dock').screenshot({ path: testInfo.outputPath('client-context-meter-queue.png') });
    expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
    await expect(page.getByRole('region', { name: '待发送', exact: true })).toHaveCount(0);
    // Switching tabs remounts the session; the lease restores the last usage.
    await page.getByRole('button', { name: 'Claude 历史' }).click();
    await expect(meter).toHaveText('—用量未报告');
    await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
    await expect(meter).toHaveText('0.5%1,000 / 200,000');
  });

  // Rows of the usage detail (lanes/audit-context/plan.md §3); the statistics come from the lease's usageStats.
  const piStats = { model: 'stub/stub-model', autoCompact: 272_000 - 16_384,
    totals: { input: 200, output: 100, cacheRead: 6_000, cacheWrite: 4_000, cost: 0.0189 } };
  const claudeReport = { type: 'context_usage', usedTokens: 5_150, contextWindow: 200_000, stats: {
    model: 'claude-sonnet-4-5', autoCompact: 167_000,
    categories: [
      { id: 'system_prompt', name: 'System prompt', tokens: 7_105, kind: 'used' },
      { id: 'system_tools', name: 'System tools', tokens: 11_317, kind: 'used' },
      { id: 'system_tools_deferred', name: 'System tools (deferred)', tokens: 11_946, kind: 'deferred' },
      { id: 'memory_files', name: 'Memory files', tokens: 1_793, kind: 'used' },
      { id: 'skills', name: 'Skills', tokens: 1_962, kind: 'used' },
      { id: 'later_kind', name: 'Later kind', tokens: 400, kind: 'used' },
      { id: 'autocompact_buffer', name: 'Autocompact buffer', tokens: 33_000, kind: 'buffer' },
      { id: 'free_space', name: 'Free space', tokens: 177_823, kind: 'free' },
    ],
    totals: { input: 100, output: 50, cacheRead: 3_000, cacheWrite: 2_000, cost: 0.00945 },
  } };

  test('the usage detail shows the model, room before auto-compaction, breakdown and totals, in light and dark', async ({ page, request }, testInfo) => {
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.context().clearCookies();
      await page.emulateMedia({ colorScheme });
      await request.post('/__fixture/reset', { data: { usage: { usedTokens: 68_600, contextWindow: 272_000 }, usageStats: piStats } });
      await connect(page);
      await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
      const meter = page.locator('.session-context-meter');
      const detail = page.getByRole('dialog', { name: '上下文用量' });
      await page.getByRole('button', { name: 'Pi 历史' }).click();
      await meter.click();
      await expect(detail.locator('.session-context-subtitle')).toHaveText('Pi · stub/stub-model');
      await expect(detail.locator('strong')).toHaveText('68,600 / 272,000 tokens');
      await expect(detail.getByRole('meter', { name: '上下文用量' })).toHaveAttribute('aria-valuenow', '68600');
      await expect(detail.getByText('距自动压缩还剩 187,016 tokens')).toBeVisible();
      // Pi has no breakdown.
      await expect(detail.getByRole('heading', { name: '上下文构成（估算）' })).toHaveCount(0);
      const piTotals = detail.getByRole('region', { name: '本会话累计' });
      await expect(piTotals.locator('dl > div')).toHaveText(['输入200', '输出100', '缓存读6,000', '缓存写4,000', '缓存命中率58.8%', '估算费用（按标价）$0.0189']);
      await page.keyboard.press('Escape');
      await expect(detail).toBeHidden();

      expect((await request.post('/__fixture/emit', { data: { id: 'seed-claude', event: claudeReport } })).ok()).toBe(true);
      await page.getByRole('button', { name: 'Claude 历史' }).click();
      await expect(meter).toHaveText('2.58%5,150 / 200,000');
      await meter.click();
      await expect(detail.locator('.session-context-subtitle')).toHaveText('Claude Code · claude-sonnet-4-5');
      await expect(detail.getByText('距自动压缩还剩 161,850 tokens')).toBeVisible();
      // Used rows in Claude's order, by their Chinese names; an unknown id keeps Claude's name. Free space and the
      // compaction buffer are the bar's; deferred tool definitions take no room.
      const breakdown = detail.getByRole('region', { name: '上下文构成（估算）' });
      await expect(breakdown.getByRole('listitem')).toHaveText(['系统提示7,1053.6%', '系统工具11,3175.7%', '记忆文件1,7930.9%', '技能1,9621%', 'Later kind4000.2%']);
      await expect(breakdown).toContainText('另有延迟加载的工具定义 11,946 tokens，不占窗口');
      await expect(detail).not.toContainText(/Free space|Autocompact|剩余空间/);
      await expect(detail.getByRole('region', { name: '本会话累计（含子 Agent）' }).locator('dl > div'))
        .toHaveText(['输入100', '输出50', '缓存读3,000', '缓存写2,000', '缓存命中率58.8%', '估算费用（按标价）$0.0095']);
      await expect(detail).not.toContainText('未知');
      await detail.screenshot({ path: testInfo.outputPath(`context-usage-${colorScheme}.png`) });
      await page.keyboard.press('Escape');
      await expect(detail).toBeHidden();
    }
  });

  test('the usage detail leaves out every row the host did not report', async ({ page, request }) => {
    await connect(page);
    const meter = page.locator('.session-context-meter');
    const detail = page.getByRole('dialog', { name: '上下文用量' });
    await page.getByRole('button', { name: 'Pi 历史' }).click();
    await meter.click();
    await expect(detail.locator('.session-context-subtitle')).toHaveText('Pi');
    await expect(detail).toContainText('发送消息并收到回复后显示用量。');
    await expect(detail.locator('.session-context-section')).toHaveCount(0);
    await page.keyboard.press('Escape');

    // No window, model, cost, cache or breakdown; auto-compaction off.
    const report = { type: 'context_usage', usedTokens: 1_000, stats: { autoCompact: false, totals: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } } };
    expect((await request.post('/__fixture/emit', { data: { id: 'seed-claude', event: report } })).ok()).toBe(true);
    await page.getByRole('button', { name: 'Claude 历史' }).click();
    await meter.click();
    await expect(detail.locator('.session-context-subtitle')).toHaveText('Claude Code');
    await expect(detail.locator('strong')).toHaveText('1,000 tokens');
    await expect(detail.getByRole('meter')).toHaveCount(0);
    await expect(detail.getByText('自动压缩已关闭')).toBeVisible();
    await expect(detail.getByRole('heading', { name: '上下文构成（估算）' })).toHaveCount(0);
    await expect(detail.locator('dl > div')).toHaveText(['输入10', '输出5', '缓存读0', '缓存写0']);
    await expect(detail).not.toContainText(/未知|未报告|—/);
    await page.keyboard.press('Escape');
    await expect(detail).toBeHidden();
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

test('without an AIHub · 项目 linked, the 工单 panel shows a neutral empty state that leads to Settings → AIHub', async ({ page }) => {
  // The host's answer when no workspace links an AIHub · 项目 (work-items.ts).
  const none = { pairs: [], unavailable: '工作空间未配置 AIHub · 项目。', unconfigured: true };
  await page.route(/\/api\/polyforge\/cards$/, route => route.fulfill({ json: { pfPresent: null, cards: null, ...none } }));
  await page.route(/\/api\/polyforge\/tasks$/, route => route.fulfill({ json: { tasks: [], ...none } }));
  await connect(page);
  const jobs = page.getByRole('complementary', { name: '工单', exact: true });
  if (!(await jobs.isVisible())) await page.getByRole('button', { name: '工单', exact: true }).click();
  const note = jobs.locator('.jobs-note');
  await expect(note).toContainText('尚未关联 AIHub · 项目');
  await expect(note).toContainText('在 设置 → AIHub 添加 AIHub，并给工作空间关联项目后，这里会列出进行中的工单。');
  // Neutral, not the red failure: no alert, the muted colour, none of the failure's words.
  await expect(jobs.getByRole('alert')).toHaveCount(0);
  await expect(jobs).not.toContainText('无法读取');
  await expect(note).not.toHaveAttribute('data-kind');
  const colours = await note.evaluate(node => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--muted)';
    node.append(probe);
    const muted = getComputedStyle(probe).color;
    probe.remove();
    return { own: getComputedStyle(node.querySelector('p')!).color, muted };
  });
  expect(colours.own).toBe(colours.muted);
  await jobs.getByRole('tab', { name: /^任务/ }).click();
  await expect(note).toContainText('这里会列出进行中的任务。');
  await expect(jobs.getByRole('alert')).toHaveCount(0);
  // The button opens Settings on its AIHub page.
  await note.getByRole('button', { name: '打开 设置 → AIHub', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await expect(settings).toBeVisible();
  await expectSettingsPage(page, '连接');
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
  await expect(jobs.getByText('待答问题已变化，原文已保留，请刷新核对。', { exact: true })).toBeVisible();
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
  expect(trace.some((entry: { pathname: string }) => entry.pathname.startsWith('/api/stream'))).toBe(false);
});

test('a Claude turn recovers history and SSE without replaying the prompt', async ({ page, request }) => {
  await connect(page);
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
  await expect(page.getByText('断线期间完成的消息', { exact: true })).toHaveCount(1);
  await expect(page.getByText(/实时事件已连接/)).toBeVisible();
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  await expect(page.getByText('断线期间完成的消息', { exact: true })).toHaveCount(1);
  // The prompt shows once in the history: never replayed. (The session's name, from its first message, is in the
  // sidebar and the tab too: the list is read at once when the turn starts.)
  await expect(page.getByRole('region', { name: '会话历史' }).getByText('需要权限', { exact: true })).toHaveCount(1);
  await expect(page.getByLabel('消息', { exact: true })).toHaveValue('保留下一条草稿');
  // The row is current, named after its first message by now.
  await expect(page.getByRole('button', { name: '需要权限 Claude Code' })).toHaveAttribute('aria-current', 'true');
  await page.getByRole('button', { name: '停止', exact: true }).click();
  await expect(page.getByText('已暂停', { exact: true })).toBeVisible();
  const trace = await (await request.get('/__fixture/trace')).json();
  expect(trace.filter((entry: { type?: string }) => entry.type === 'prompt')).toHaveLength(1);
  expect(trace.filter((entry: { pathname: string }) => entry.pathname.endsWith('/watch'))).toHaveLength(3);
  expect(trace).toEqual(expect.arrayContaining([
    expect.objectContaining({ pathname: '/api/agent/new', type: 'ensure_session', harness: 'claude' }),
    expect.objectContaining({ pathname: '/api/agent/fixture-2', type: 'abort' }),
  ]));
  // Signing out is on Settings → 主机; once signed out, the workstation dialog opens from the empty state.
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await goToSettings(page, '此主机');
  await settings.getByRole('button', { name: '退出此浏览器', exact: true }).click();
  await page.getByRole('dialog', { name: '退出此浏览器？' }).getByRole('button', { name: '退出', exact: true }).click();
  await expect(page.getByRole('heading', { name: '连接主机' })).toBeVisible();
  // The browser login ends on the host, and the cookie with it.
  expect(await commandTrace(request)).toContainEqual(expect.objectContaining({ method: 'DELETE', pathname: '/api/web-auth' }));
  expect((await page.context().cookies()).filter(cookie => cookie.name === 'pi_web_session')).toEqual([]);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await expect(page.getByLabel('主机地址')).toHaveValue(new URL(page.url()).origin);
  await expect(page.getByLabel('主机密码')).toHaveValue('');
});

test('foreground retry stops after three failed attempts and allows manual recovery', async ({ page, request }) => {
  await connect(page);
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  await page.getByLabel('消息', { exact: true }).fill('断线预算');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  // A slower host: each watch takes a while to be refused.
  await page.route('**/api/stream/*/watch', async route => {
    await new Promise(resolve => setTimeout(resolve, 400));
    await route.fallback();
  });
  await request.post('/__fixture/drop', { data: { id: 'seed-pi', failures: 3 } });
  await expect(page.locator('.connection-bar')).toContainText('网络断开，正在重连…');
  // The bar shows 3 s after the drop, whatever the pane's own tries (300, 900 and 1800 ms after each refusal) have
  // reached by then: their count settles at three after the first watch, and no fourth try follows.
  const trace = async () => (await (await request.get('/__fixture/trace')).json()) as { pathname: string; type?: string }[];
  const watches = async () => (await trace()).filter(entry => entry.pathname.endsWith('/watch')).length;
  await expect.poll(watches, { timeout: 15_000 }).toBe(4);
  await page.waitForTimeout(3_000);
  expect(await watches()).toBe(4);
  expect((await trace()).filter(entry => entry.type === 'prompt')).toHaveLength(1);
  await pullHistory(page);
  await expect(page.locator('[data-streaming]')).toContainText('流式');
});

test('idle history without SSE recovers after an API outage and retains its unsent draft', async ({ page, request }) => {
  await page.clock.install();
  await connect(page);
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  const composer = page.getByLabel('消息', { exact: true });
  const send = page.getByRole('button', { name: '发送', exact: true });
  await composer.fill('主机重启期间保留的草稿');
  const trace = async () => (await (await request.get('/__fixture/trace')).json()) as { pathname: string; type?: string }[];
  const leases = async () => (await trace()).filter(entry => entry.pathname.endsWith('/lease')).length;
  await expect.poll(leases).toBe(1);
  await request.post('/__fixture/outage', { data: { offline: true } });
  await page.clock.fastForward(32_500);
  await expect(page.locator('.connection-bar')).toContainText('网络断开，正在重连…');
  // Offline, a message would wait in the send queue (connection-offline.spec.ts); this draft is not sent.
  await expect(send).toBeEnabled();
  // Initial lease, failed idle poll, and three failed recovery probes.
  await expect.poll(leases, { timeout: 7_000 }).toBeGreaterThanOrEqual(5);
  await expect(page.locator('.connection-bar')).toContainText('网络断开，正在重连…');
  // The recovery's failed reads are the outage's: the bar says so, the session's own notices stay empty.
  await expect(page.locator('.session-notices [role="alert"]')).toHaveCount(0);
  await request.post('/__fixture/outage', { data: { offline: false, id: 'seed-pi', missedText: '恢复后读到的历史' } });
  await expect(page.getByText('恢复后读到的历史', { exact: true })).toHaveCount(1, { timeout: 8_000 });
  // The reply read back is now the turn's last reply, so it is the final answer; the earlier reply folds into the
  // turn's process (pi-web's findFinalAssistantIndex), where it appears once.
  await page.getByRole('region', { name: '会话历史' }).getByRole('button', { name: /^过程详情：\s*1 条消息$/ }).click();
  await expect(page.getByText('Pi 历史回答')).toHaveCount(1);
  await expect(composer).toHaveValue('主机重启期间保留的草稿');
  await expect(send).toBeEnabled();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect((await trace()).filter(entry => entry.type === 'prompt' || entry.pathname.startsWith('/api/stream'))).toHaveLength(0);
});

test('unknown capabilities remain read-only and a failed send keeps its text under the reason', async ({ page, request }) => {
  await request.post('/__fixture/reset', { data: { claude: 'unknown', reject: true } });
  await connect(page);
  await page.getByRole('button', { name: 'Claude 历史' }).click();
  await expect(page.getByText(/无法确认 Claude Code 是否可用/)).toBeVisible();
  await expect(page.getByLabel('消息', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '未知会话' }).click();
  await expect(page.getByText(/未知 Harness/)).toBeVisible();
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  await page.getByLabel('消息', { exact: true }).fill('请保留草稿');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  // The refused message stays at the end of the conversation with the reason; 改后重发 puts it back (polyforge#324).
  const sent = page.getByRole('region', { name: '会话历史' }).getByRole('article').filter({ hasText: '请保留草稿' });
  await expect(sent.getByRole('alert')).toContainText('Fixture rejected prompt');
  await expect(page.getByLabel('消息', { exact: true })).toHaveValue('');
  await sent.getByRole('button', { name: '改后重发', exact: true }).click();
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
  const data = { id: 'seed-pi', dialog: { id: 'pi-confirm', method: 'confirm', title: '确认操作？', message: '测试主机的确认' } };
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
  // The message shows before the host has it (polyforge#324): the host's count is polled.
  await expect.poll(async () => (await trace()).filter(entry => entry.type === 'prompt').length).toBe(2);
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
  await expect(page.getByText(/此请求已答复过/)).toBeVisible();
  await expect(page.getByRole('button', { name: '提交答复' })).toBeDisabled();
  const trace = await commandTrace(request);
  expect(trace.filter(entry => entry.type === 'extension_ui_response').map(entry => entry.answer)).toEqual([
    { type: 'extension_ui_response', id: dialog.id, value: '测试参数' },
  ]);
});

test('a prompt whose answer was lost after the host echoed it shows once, is not sent again and leaves the composer free', async ({ page, request }) => {
  // The fixture host runs the prompt and echoes it, then its answer breaks off: the page saw that it went (polyforge#324).
  await request.post('/__fixture/reset', { data: { losePrompt: true } });
  await connect(page);
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  const text = '请求已到达但响应丢失';
  const draft = page.getByLabel('消息', { exact: true });
  await draft.fill(text);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const thread = page.getByRole('region', { name: '会话历史' });
  await expect(thread.getByText(text, { exact: true })).toHaveCount(1);
  await expect(draft).toHaveValue('');
  await page.getByRole('button', { name: 'Claude 历史' }).click();
  await page.getByRole('tab', { name: 'Pi 历史' }).click();
  await expect(thread.getByText(text, { exact: true })).toHaveCount(1);
  await expect(page.getByText(/发送结果未知/)).toHaveCount(0);
  await pullHistory(page);
  await expect(thread.getByText(text, { exact: true })).toHaveCount(1);
  const trace = await commandTrace(request);
  expect(trace.filter(entry => entry.type === 'prompt')).toHaveLength(1);
});

test('Pi pages older transcript entries as the top comes near, without starting the session or duplicating messages', async ({ page, request }) => {
  await request.post('/__fixture/reset', { data: { pagination: true } });
  await connect(page);
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  // The page above loads by itself once its sentinel is in reach (pi-web's sentinel), no click needed.
  const thread = page.getByRole('region', { name: '会话历史' });
  await expect(thread.getByText('更早的 Pi 记录')).toHaveCount(1);
  await expect(thread.getByRole('article').first()).toContainText('更早的 Pi 记录');
  // A short pull opens the thin indicator without refreshing; pulled on past 64px in the same gesture, it refreshes.
  const indicator = page.locator('.session-thread > .shell-pull');
  await thread.hover();
  await page.mouse.wheel(0, -30);
  await expect(indicator).toContainText('继续下拉刷新');
  await expect.poll(() => indicator.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThan(5);
  const reread = page.waitForResponse(response => /\/api\/sessions\/seed-pi\?/.test(response.url()));
  await page.mouse.wheel(0, -60);
  await reread;
  await expect.poll(() => indicator.evaluate(el => el.getBoundingClientRect().height)).toBe(0);
  await expect(thread.getByText('更早的 Pi 记录')).toHaveCount(1);
  await expect(thread.getByText('Pi 历史回答')).toHaveCount(1);
  await expect(page.getByRole('button', { name: '加载更早记录' })).toHaveCount(0);
  const trace: { pathname: string; type?: string }[] = await (await request.get('/__fixture/trace')).json();
  expect(trace.filter(entry => entry.pathname.endsWith('/context'))).toHaveLength(1);
  // The pull read the history again: one read on open, one on the pull.
  expect(trace.filter(entry => /\/api\/sessions\/seed-pi$/.test(entry.pathname))).toHaveLength(2);
  expect(trace.filter(entry => entry.pathname.startsWith('/api/stream') || entry.type === 'prompt')).toHaveLength(0);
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

test('at narrow and moderate widths the notices, the meta row and the composer share the message column, with no rule above them', async ({ page, request }) => {
  // The widths below were chosen beside the jobs panel at its former default (27% of 1300 = 351px); owner 12-04 widened the
  // default to 560px, so the panel is kept at 351px as if dragged there.
  expect((await request.post('/__fixture/reset', { data: { clientState: { rightSidebarWidth: 351 } } })).ok()).toBe(true);
  await connect(page);
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  await expect(page.locator('main.session-view')).toHaveAttribute('data-rail', 'true');
  for (const [width, viewport, inset] of [['narrow', 1300, true], ['moderate', 1900, true], ['moderate', 1100, false]] as const) {
    await page.setViewportSize({ width: viewport, height: 800 });
    await page.evaluate(value => { document.documentElement.dataset.chatWidth = value; }, width);
    await expect.poll(() => page.locator('.session-transcript').evaluate(el => getComputedStyle(el).maxWidth)).not.toBe('100%');
    const geometry = await page.evaluate(() => {
      const edges = (selector: string) => {
        const rect = document.querySelector(selector)!.getBoundingClientRect();
        return { left: rect.left, right: rect.right };
      };
      // The message column: the transcript's content box, where prompts end and replies begin.
      const transcript = document.querySelector('.session-transcript')!;
      const style = getComputedStyle(transcript);
      const box = transcript.getBoundingClientRect();
      const stack = document.querySelector('.session-dock-column')!;
      return {
        column: { left: box.left + parseFloat(style.paddingLeft), right: box.right - parseFloat(style.paddingRight) },
        stack: edges('.session-dock-column'), meta: edges('.session-meta'), composer: edges('.session-composer'),
        dock: edges('.session-dock'), border: getComputedStyle(stack).borderTopStyle,
        prompt: edges('.session-message[data-role="user"] .session-message-body'),
      };
    });
    for (const part of [geometry.stack, geometry.meta, geometry.composer]) {
      expect(Math.abs(part.left - geometry.column.left), `${width}@${viewport}`).toBeLessThanOrEqual(1);
      expect(Math.abs(part.right - geometry.column.right), `${width}@${viewport}`).toBeLessThanOrEqual(1);
    }
    expect(Math.abs(geometry.prompt.right - geometry.column.right)).toBeLessThanOrEqual(1);
    // No rule above the meta row (owner 2026-12-03).
    expect(geometry.border).toBe('none');
    // The column is centered and does not span the pane.
    if (inset) {
      expect(geometry.stack.left - geometry.dock.left).toBeGreaterThan(20);
      expect(geometry.dock.right - geometry.stack.right).toBeGreaterThan(20);
    }
  }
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
  await expect.poll(() => composer.evaluate(el => el.getBoundingClientRect().width)).toBeLessThanOrEqual(680);
  await expect.poll(() => body.evaluate(el => getComputedStyle(el).fontSize)).toBe('18px');
  await page.evaluate(() => { document.documentElement.dataset.chatWidth = 'moderate'; });
  await expect.poll(() => maxWidth(transcript)).toBe('960px');
  await page.evaluate(() => { document.documentElement.dataset.chatWidth = 'tiled'; });
  await expect.poll(() => maxWidth(transcript)).toBe('100%');
});

test('a history the desktop shows only in part says so, without sending the owner to Pi Web', async ({ page }) => {
  await page.route(/\/api\/sessions\/seed-claude\?/, route => route.fulfill({ json: { sessionId: 'seed-claude', context: {
    messages: [piText('user', 'Claude 历史问题'), piText('assistant', 'Claude 历史回答')], hasMore: true } } }));
  await connect(page);
  await page.getByRole('button', { name: 'Claude 历史' }).click();
  await expect(page.getByText('Claude 历史回答')).toBeVisible();
  await expect(page.getByText('仅显示最近历史，更早记录暂不可见。', { exact: true })).toBeVisible();
  await expect(page.getByText(/Pi Web/)).toHaveCount(0);
});

// R2-A-1: the host reports an update in progress as installing; the installed version still runs new sessions.
test('a Harness being updated still starts new sessions: an update is no install', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: {
    harnesses: { pi: { state: 'installing', updateStatus: 'updating', version: '0.1.0-fixture' }, claude: 'missing' },
  } })).ok()).toBe(true);
  await connect(page);
  const created = page.waitForRequest(request => new URL(request.url()).pathname === '/api/agent/new');
  await page.getByRole('main').getByRole('button', { name: '新建会话', exact: true }).click();
  expect((await created).postDataJSON()).toEqual({ type: 'ensure_session', cwd: '/fixture', harness: 'pi' });
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('a session-list read lost to a proxy\'s 502 leaves the sidebar quiet (the connection bar\'s to say), and the next 5 s read that answers takes the list', async ({ page, request }) => {
  await page.clock.install();
  await connect(page);
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  await page.getByLabel('消息', { exact: true }).fill('列表读取失败后会恢复');
  const prompt = page.waitForResponse(item => item.request().method() === 'POST' && item.url().endsWith('/api/agent/seed-pi')
    && item.request().postDataJSON()?.type === 'prompt');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  expect((await prompt).ok()).toBe(true);
  // While a proxy in front of the host answers 502 with no body, the turn's end reads the list again (App.tsx refresh).
  let failing = true;
  await page.route('**/api/sessions', route => route.request().method() === 'GET' && failing
    ? route.fulfill({ status: 502, body: '' }) : route.fallback());
  const proxied = page.waitForResponse(item => item.url().endsWith('/api/sessions') && item.status() === 502);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await proxied;
  const sidebar = page.getByRole('complementary', { name: '会话导航' });
  await expect(sidebar.getByRole('alert')).toHaveCount(0);
  await expect(sidebar).not.toContainText('主机服务暂时连不上');
  // The host answers again: the list's own 5 s read takes it.
  failing = false;
  const answered = page.waitForResponse(item => item.url().endsWith('/api/sessions') && item.status() === 200);
  await page.clock.fastForward(5_500);
  await answered;
  await expect(sidebar.getByRole('alert')).toHaveCount(0);
});
