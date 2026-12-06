// carries: apps/client/src/renderer/SessionRunningDetail.tsx, apps/client/src/renderer/session-running-detail.css, apps/client/src/renderer/SessionRunningList.tsx, apps/client/src/renderer/session-running.ts, apps/client/src/renderer/SessionView.tsx, apps/client/src/renderer/settings/SettingsModels.tsx, apps/client/src/renderer/settings/types.ts, apps/client/src/renderer/settings-view.css, apps/client/src/shared/contract.ts, apps/client/src/shared/wire.ts, apps/client/src/shared/pi-web.ts, apps/client/src/shared/workstation.ts, apps/client/src/renderer/markdown-list-continuation.ts, apps/client/src/renderer/mobile-shell.ts, apps/client/src/renderer/ThemeMenu.tsx
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { chooseTheme } from './theme-mist-fixture.ts';

// Pi's background work (the bundled extensions' tasks and background sub-agents) in the running list above the
// composer, the detail drawer each opens — a task's log and 「停止」, a sub-agent's tool calls and session — and the
// extensions' state in Settings → Harness → Pi. The fixture plays the host's routes (fixture.mjs, `/__fixture/background`).
const key = (n: number) => `00000000-0000-4000-8000-${String(300 + n).padStart(12, '0')}`;
const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const runningList = (page: Page) => page.getByRole('list', { name: '运行中的子 Agent 和任务' });
const taskDrawer = (page: Page) => page.getByRole('dialog', { name: '后台任务详情' });
const agentDrawer = (page: Page) => page.getByRole('dialog', { name: '子 Agent 详情' });
const meta = (drawer: Locator, term: string) => drawer.locator('.session-running-detail-meta > div').filter({ hasText: term }).locator('dd');
const emit = (request: APIRequestContext, event: object) => request.post('/__fixture/emit', { data: { id: 'seed-pi', event } });

type Task = { taskId: string; kind: 'bash' | 'agent'; label: string; status: string; startedAt?: number; toolKey?: string; detail?: string;
  steerable?: true };
async function seed(request: APIRequestContext, task: Task, extra: { log?: string; transcript?: object } = {}) {
  expect((await request.post('/__fixture/background', { data: { id: 'seed-pi', task, ...extra } })).ok()).toBe(true);
}

async function trace(request: APIRequestContext) {
  return await (await request.get('/__fixture/trace')).json() as { method: string; pathname: string }[];
}

/** Opens seed-pi (or `session`) and starts a turn, so the page watches the session (an idle session is not watched). */
async function openRunning(page: Page, reload = false, session = 'Pi 历史 Pi') {
  if (reload) await page.reload();
  else {
    await page.goto('/');
    await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
    const settings = page.getByRole('dialog', { name: '主机设置' });
    await settings.getByLabel('主机密码').fill('fixture-secret');
    await settings.getByRole('button', { name: '连接', exact: true }).click();
  }
  // A phone keeps the session list behind 会话导航.
  if (!reload && (page.viewportSize()?.width ?? 0) <= 700) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('button', { name: session, exact: true }).click();
  await page.getByLabel('消息', { exact: true }).fill('跑一下构建');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
}

/** A tool call the transcript shows as a card, ended (a background launch returns at once). */
async function card(request: APIRequestContext, n: number, toolName: string, args: object) {
  const identity = { toolCallId: `call-${n}`, toolName, toolKey: key(n) };
  expect((await emit(request, { type: 'tool_execution_start', ...identity, args })).ok()).toBe(true);
  expect((await emit(request, { type: 'tool_execution_end', ...identity, isError: false,
    result: { content: [{ type: 'text', text: 'started in the background' }] } })).ok()).toBe(true);
}

/** The colour a token resolves to inside the session view, and an element's own colour. */
const colour = (locator: Locator, token: string) => locator.evaluate((node, name) => {
  const probe = document.createElement('span');
  probe.style.color = `var(${name})`;
  node.closest('.session-view')!.append(probe);
  const expected = getComputedStyle(probe).color;
  probe.remove();
  return { actual: getComputedStyle(node).color, expected };
}, token);

const logLines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, at) => `line ${from + at} 构建输出 ${'x'.repeat(20)}\n`).join('');

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('Pi background work lists with the sub-agents first in violet and the tasks after in teal with their badge; a reload rebuilds it', async ({ page, request }) => {
  await openRunning(page);
  const now = Date.now();
  // A sub-agent the live turn reports on, as Claude's and Pi's foreground ones are.
  const live = { toolCallId: 'agent-live', toolName: 'Agent', toolKey: key(1) };
  expect((await emit(request, { type: 'tool_execution_start', ...live, args: { description: '前台核对' } })).ok()).toBe(true);
  expect((await emit(request, { type: 'subagent_update', ...live, agent: { status: 'running', toolCount: 0, tools: [], startedAt: now - 30_000 } })).ok()).toBe(true);
  const tasks: Task[] = [
    { taskId: 'build', kind: 'bash', label: 'npm run build', status: 'running', startedAt: now - 20_000, detail: 'output' },
    { taskId: 'helper', kind: 'agent', label: '后台核对文档', status: 'running', startedAt: now - 5_000, detail: 'transcript' },
    { taskId: 'test', kind: 'bash', label: 'npm test', status: 'running', startedAt: now - 90_000, detail: 'output' },
  ];
  for (const task of tasks) await seed(request, task);

  const items = runningList(page).getByRole('listitem');
  await expect(items).toHaveText([/前台核对/, /后台核对文档/, /npm test/, /npm run build/]);
  await expect(items.locator('.session-running-kind')).toHaveText(['任务', '任务']);
  await expect(items.nth(1)).toHaveAttribute('data-kind', 'agent');
  await expect(items.nth(2).locator('.session-running-time')).toHaveText(/^1 分 3\d 秒$/);
  // Pi's items open their detail; the live sub-agent opens its card.
  await expect(items.nth(0).getByRole('button')).toHaveAttribute('title', /查看卡片$/);
  await expect(items.nth(1).getByRole('button')).toHaveAttribute('title', /查看详情$/);

  const tones = async () => ({
    agent: await colour(items.nth(1).locator('.session-running-state'), '--session-agent'),
    task: await colour(items.nth(2).locator('.session-running-state'), '--session-task'),
    badge: await colour(items.nth(2).locator('.session-running-kind'), '--session-task'),
  });
  const light = await tones();
  for (const tone of Object.values(light)) expect(tone.actual).toBe(tone.expected);
  expect(light.agent.actual).not.toBe(light.task.actual);
  await chooseTheme(page, '深色');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const dark = await tones();
  for (const tone of Object.values(dark)) expect(tone.actual).toBe(tone.expected);
  expect(dark.agent.actual).not.toBe(light.agent.actual);
  expect(dark.task.actual).not.toBe(light.task.actual);

  // The turn ends: the live sub-agent leaves, the background work stays, the Pi sub-agent still first.
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await expect(items).toHaveText([/后台核对文档/, /npm test/, /npm run build/]);
  // A reload watches again and the host replays the running work: the same order, the time from the same start.
  await openRunning(page, true);
  for (const task of tasks) await seed(request, task);
  await expect(items).toHaveText([/后台核对文档/, /npm test/, /npm run build/]);
  await expect(items.nth(1).locator('.session-running-time')).toHaveText(/^1 分 3\d 秒$/);
  await seed(request, { ...tasks[2], status: 'completed' });
  await expect(items).toHaveText([/后台核对文档/, /npm run build/]);
});

test('a task\'s drawer shows its command, status, time and log; scrolling back reads earlier log; 停止 asks first', async ({ page, request }) => {
  await openRunning(page);
  await card(request, 2, 'bg_run', { command: 'npm run build' });
  const task: Task = { taskId: 'build-1', kind: 'bash', label: 'npm run build', status: 'running', startedAt: Date.now() - 75_000,
    toolKey: key(2), detail: 'output' };
  await seed(request, task, { log: logLines(1, 600) });

  const item = runningList(page).getByRole('button');
  await item.click();
  const drawer = taskDrawer(page);
  await expect(drawer).toBeVisible();
  await expect(drawer).toBeFocused();
  await expect(drawer.getByRole('heading')).toHaveText('npm run build');
  await expect(meta(drawer, '状态')).toHaveText('运行中');
  await expect(meta(drawer, '耗时')).toHaveText(/^1 分 1\d 秒$/);

  // The tail, followed while the task runs.
  const log = drawer.getByRole('region', { name: '任务日志' });
  await expect(log).toContainText('line 600 构建输出');
  await expect(log).not.toContainText('line 1 构建输出');
  const atEnd = () => log.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight < 2);
  expect(await atEnd()).toBe(true);
  await seed(request, task, { log: 'line 601 新输出\n' });
  await expect(log).toContainText('line 601 新输出', { timeout: 5_000 });
  await expect.poll(atEnd).toBe(true);

  // Scrolling to the top reads the bytes before, until the log's start; nothing is lost or repeated at the seams.
  await expect(drawer.getByRole('button', { name: /^加载更早日志/ })).toBeVisible();
  await expect.poll(async () => {
    await log.evaluate(node => { node.scrollTop = 0; node.dispatchEvent(new Event('scroll')); });
    return (await log.textContent())?.includes('line 1 构建输出');
  }, { timeout: 10_000 }).toBe(true);
  await expect(drawer.getByRole('button', { name: /^加载更早日志/ })).toHaveCount(0);
  const text = await drawer.locator('.session-running-detail-log').textContent();
  expect(text).toBe(logLines(1, 600) + 'line 601 新输出\n');
  // Reading back keeps the reader's place: the view is not thrown to the end.
  expect(await atEnd()).toBe(false);

  // 停止 asks first; 取消 sends nothing.
  const stops = async () => (await trace(request)).filter(call => call.method === 'POST' && call.pathname.endsWith('/background/build-1/stop'));
  await drawer.getByRole('button', { name: '停止', exact: true }).click();
  const confirm = drawer.getByRole('group', { name: '确认停止' });
  await expect(confirm).toContainText('停止这个后台任务？');
  await expect(confirm.getByRole('button', { name: '确认停止' })).toBeFocused();
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  expect(await stops()).toHaveLength(0);
  await drawer.getByRole('button', { name: '停止', exact: true }).click();
  await confirm.getByRole('button', { name: '确认停止' }).click();
  // The host's report of the end updates the open drawer; the list lets the task go.
  await expect(meta(drawer, '状态')).toHaveText('已停止');
  await expect(drawer.getByRole('button', { name: '停止', exact: true })).toHaveCount(0);
  await expect(runningList(page)).toHaveCount(0);
  expect(await stops()).toHaveLength(1);
  const frozen = await meta(drawer, '耗时').textContent();
  await page.waitForTimeout(1_200);
  await expect(meta(drawer, '耗时')).toHaveText(frozen!);

  // 定位到卡片 closes the drawer and opens the call's card.
  await drawer.getByRole('button', { name: '定位到卡片' }).click();
  await expect(drawer).toHaveCount(0);
  await expect(thread(page).locator(`details[data-tool-key="${key(2)}"]`)).toHaveAttribute('open', '');
});

/** Plays the page going to the background (`hidden`) or coming back (`visible`), as the browser reports it. */
async function setVisibility(page: Page, state: 'hidden' | 'visible') {
  await page.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => value === 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

// CU10 (owner 12-04): a hidden page polls nothing, a running task's log included; shown again, the reads resume at once.
test('a running task\'s log is not read while the page is hidden; shown again, it is read again', async ({ page, request }) => {
  await page.clock.install();
  await openRunning(page);
  await card(request, 2, 'bg_run', { command: 'npm run build' });
  const task: Task = { taskId: 'build-1', kind: 'bash', label: 'npm run build', status: 'running', startedAt: Date.now(), toolKey: key(2),
    detail: 'output' };
  await seed(request, task, { log: 'line 1 开始\n' });
  let reads = 0;
  page.on('request', sent => { if (sent.url().includes('/background/build-1/output')) reads++; });
  await runningList(page).getByRole('button').click();
  const log = taskDrawer(page).getByRole('region', { name: '任务日志' });
  await expect(log).toContainText('line 1 开始');
  await setVisibility(page, 'hidden');
  await page.waitForTimeout(300);
  const before = reads;
  await page.clock.fastForward(8_000);
  await page.waitForTimeout(500);
  expect(reads).toBe(before);
  await seed(request, task, { log: 'line 2 回来\n' });
  await setVisibility(page, 'visible');
  await expect(log).toContainText('line 2 回来');
  expect(reads).toBeGreaterThan(before);
});

test('a stop the host refuses says why and leaves the task running', async ({ page, request }) => {
  await openRunning(page);
  const task: Task = { taskId: 'gone', kind: 'bash', label: 'sleep 600', status: 'running', startedAt: Date.now(), detail: 'output' };
  await seed(request, task, { log: '' });
  await runningList(page).getByRole('button').click();
  const drawer = taskDrawer(page);
  await expect(drawer.getByText('暂无输出。')).toBeVisible();
  // The task ended on the host before this page heard of it: the host refuses, nothing is stopped.
  await page.route(/\/background\/gone\/stop$/, route => route.fulfill({ status: 409,
    json: { ok: false, outcome: 'refused', error: '任务已结束。' } }));
  await drawer.getByRole('button', { name: '停止', exact: true }).click();
  await drawer.getByRole('button', { name: '确认停止' }).click();
  await expect(drawer.getByRole('alert')).toHaveText('任务已结束。');
  await expect(meta(drawer, '状态')).toHaveText('运行中');
  await expect(drawer.getByRole('button', { name: '停止', exact: true })).toBeEnabled();
});

test('a background sub-agent\'s drawer shows its description, profile, status, tool calls and session; Esc closes it', async ({ page, request }) => {
  await openRunning(page);
  await card(request, 3, 'Agent', { description: '核对文档', prompt: '核对 README 的三处说明', subagent_type: 'explore', run_in_background: true });
  const task: Task = { taskId: '6f1d2c3b-0a9e-4c8d-b7a6-5e4f3d2c1b0a', kind: 'agent', label: '核对文档', status: 'running',
    startedAt: Date.now() - 12_000, toolKey: key(3), detail: 'transcript' };
  const prompt = { role: 'user', content: '核对 README 的三处说明' };
  const read = { type: 'tool', toolKey: key(10), toolName: 'read', args: { path: 'README.md' }, ended: true, isError: false, output: '…' };
  const grep = { type: 'tool', toolKey: key(11), toolName: 'bash', args: { command: 'grep -n 运行中 README.md' } };
  const progress = { role: 'assistant', content: [{ type: 'text', text: '第一处已核对，继续看**第二处**。' }] };
  await seed(request, task, { transcript: { subagentType: 'explore', messages: [prompt, read, grep, progress] } });

  const item = runningList(page).getByRole('button');
  await expect(item).toContainText('核对文档');
  await item.click();
  const drawer = agentDrawer(page);
  await expect(drawer.getByRole('heading', { level: 2 })).toHaveText('核对文档');
  await expect(meta(drawer, '状态')).toHaveText('运行中');
  await expect(meta(drawer, 'Profile')).toHaveText('explore');
  await expect(meta(drawer, '耗时')).toHaveText(/^1\d 秒$/);
  const tools = drawer.getByRole('region', { name: '工具调用' });
  await expect(tools.getByRole('heading')).toHaveText('工具调用 2 次');
  await expect(tools.getByRole('listitem')).toHaveText(['读取 README.md已完成', '运行 grep -n 运行中 README.md运行中']);
  const session = drawer.getByRole('region', { name: '子会话记录' });
  await expect(session.getByRole('article')).toHaveText(['任务核对 README 的三处说明', '回复第一处已核对，继续看第二处。']);
  await expect(session.locator('strong')).toHaveText('第二处');
  // A sub-agent has no stop here (first version), only its card.
  await expect(drawer.getByRole('button', { name: '停止', exact: true })).toHaveCount(0);
  await expect(drawer.getByRole('button', { name: '定位到卡片' })).toBeVisible();

  // Esc closes the drawer and focus goes back to the list item that opened it.
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(item).toBeFocused();
  await expect(page.locator('.session-state')).toHaveText('运行中');

  // It ends while open: the status, the call left running reads unknown, and the session is read once more.
  await item.click();
  await expect(meta(drawer, '状态')).toHaveText('运行中');
  const answer = { role: 'assistant', content: [{ type: 'text', text: '三处说明都已核对。' }] };
  await seed(request, { ...task, status: 'completed' }, { transcript: { subagentType: 'explore', messages: [prompt, read, grep, progress, answer] } });
  await expect(meta(drawer, '状态')).toHaveText('已完成');
  await expect(tools.getByRole('listitem').nth(1)).toHaveText('运行 grep -n 运行中 README.md结果未知');
  await expect(session.getByRole('article').last()).toHaveText('回复三处说明都已核对。');
  await expect(runningList(page)).toHaveCount(0);
  await drawer.getByRole('button', { name: '关闭详情' }).click();
  await expect(drawer).toHaveCount(0);
});

test('a turn background work wakes shows its notice row as it starts, before the reply, once', async ({ page, request }) => {
  await openRunning(page);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(thread(page).getByText('流式回答完成')).toBeVisible();
  await expect(page.locator('.session-state')).not.toHaveText('运行中');
  const before = (await trace(request)).length;
  // The host records the extension's wake-up message as a notice row; no live event carries it (store.ts).
  const text = '后台任务 build 已结束（退出码 0），输出见 bg_output。';
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-pi', event: { type: 'agent_start' },
    history: { role: 'notice', source: 'background_task', content: [{ type: 'text', text }] } } })).ok()).toBe(true);
  const notice = thread(page).locator('.session-notice-row');
  await expect(notice).toHaveText(`后台任务：${text}`);
  await expect(notice).toHaveAttribute('data-source', 'background_task');
  // Shown while the woken turn still runs: the page read the history at its start, not at its end.
  await expect(page.locator('.session-state')).toHaveText('运行中');
  expect((await trace(request)).slice(before).filter(call => call.method === 'GET' && call.pathname === '/api/sessions/seed-pi')).not.toHaveLength(0);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).not.toHaveText('运行中');
  // D24: the woken round continues the turn before it, which folds as one under the new answer; open, the notice is
  // there once, between the two answers.
  await thread(page).locator('.session-process-toggle').last().click();
  await expect(notice).toHaveCount(1);
  await expect(thread(page).getByText('流式回答完成')).toHaveCount(2);
});

test('a page that joins a woken turn already running shows its notice row as it joins, not when the turn ends', async ({ page, request }) => {
  // The page opens the session idle, so it does not watch it and misses the turn's start; its idle poll finds the turn.
  await page.clock.install();
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密码').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  await expect(thread(page).getByText('Pi 历史回答')).toBeVisible();
  const leases = async () => (await trace(request)).filter(call => call.pathname.endsWith('/lease')).length;
  await expect.poll(leases).toBe(1);
  const text = '后台任务 build 已结束（退出码 0），输出见 bg_output。';
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-pi', event: { type: 'agent_start' },
    history: { role: 'notice', source: 'background_task', content: [{ type: 'text', text }] } } })).ok()).toBe(true);
  await page.clock.fastForward(32_500);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  const notice = thread(page).locator('.session-notice-row');
  await expect(notice).toHaveText(`后台任务：${text}`);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(thread(page).getByText('流式回答完成')).toBeVisible();
  await expect(page.locator('.session-state')).not.toHaveText('运行中');
  // D24: the woken round continues the turn before it, which folds as one; open, the notice is there once.
  await thread(page).locator('.session-process-toggle').last().click();
  await expect(notice).toHaveCount(1);
});

test('Settings → Harness → Pi says the extensions are on, not checked yet, or why they are off, all in plain view', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { harnesses: { pi: { state: 'ready', version: '1.7.0' }, claude: 'missing' } } })).ok()).toBe(true);
  // The host reports them with the harness installs (GET /api/harnesses), which the Harness page reads on entering it.
  let extensions: object | undefined = { state: 'pending' };
  await page.route(/\/api\/harnesses$/, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), ...extensions && { piExtensions: extensions } } });
  });
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const login = page.getByRole('dialog', { name: '主机设置' });
  await login.getByLabel('主机密码').fill('fixture-secret');
  await login.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();

  const panel = page.getByRole('region', { name: 'Harness 设置', exact: true });
  const install = panel.getByRole('region', { name: 'Harness 详情', exact: true }).getByRole('region', { name: '安装状态', exact: true });
  const openHarness = async () => {
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: 'Harness', exact: true }).click();
  };
  const reopen = async (state: object | undefined) => {
    extensions = state;
    await page.reload();
    await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
    await openHarness();
  };
  await openHarness();
  // Before the first native Pi session the host has not checked them; when it will is said on the line (a touch screen
  // has no tooltip, dev.30 C9).
  const line = install.locator('.pf-settings-pi-extensions');
  await expect(line).toHaveText('子代理、后台任务 · 尚未检测（第一个 Pi 会话启动时检测）');
  await expect(line).toHaveClass(/pf-settings-muted/);
  await expect(line).not.toHaveAttribute('title');

  await reopen({ state: 'enabled' });
  await expect(line).toHaveText('子代理、后台任务 · 已启用');
  await expect(line).toHaveClass(/pf-settings-muted/);
  await expect(line).not.toHaveAttribute('title');
  // Claude has no such line.
  await panel.getByRole('navigation', { name: 'Harness 列表', exact: true }).getByRole('button', { name: /^Claude Code/ }).click();
  await expect(install.locator('.pf-settings-pi-extensions')).toHaveCount(0);

  // A host that tells no state: no line rather than a guess.
  await reopen(undefined);
  await expect(install.getByRole('status')).toHaveText('已安装 · 1.7.0');
  await expect(line).toHaveCount(0);

  // A failed self-check or start: the host's reason, whole on the page (it wraps), not only in a tooltip.
  const reason = 'Failed to load extension "pi-extensions/subagents/index.ts": ParseError: Unexpected token in subagents/index.ts at line 12, column 7';
  await reopen({ state: 'degraded', reason });
  await expect(line).toHaveText(`子代理、后台任务 · 降级：${reason}`);
  await expect(line).toHaveClass(/pf-settings-error/);
  await expect(line).not.toHaveAttribute('title');
  expect(await line.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(false);
});

test('the Pi extensions line follows the host without a page reload: entering Settings → Harness reads it again', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { harnesses: { pi: { state: 'ready', version: '1.7.0' }, claude: 'missing' } } })).ok()).toBe(true);
  // The Harness page's own read carries the host's current state.
  let extensions: object = { state: 'pending' };
  await page.route(/\/api\/harnesses$/, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), piExtensions: extensions } });
  });
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const login = page.getByRole('dialog', { name: '主机设置' });
  await login.getByLabel('主机密码').fill('fixture-secret');
  await login.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  const line = page.getByRole('region', { name: 'Harness 设置', exact: true }).locator('.pf-settings-pi-extensions');
  const openHarness = async () => {
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: 'Harness', exact: true }).click();
  };
  await openHarness();
  await expect(line).toHaveText('子代理、后台任务 · 尚未检测（第一个 Pi 会话启动时检测）');
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);

  // The first native Pi session ran the check meanwhile: the next visit shows it, with no reload in between.
  extensions = { state: 'enabled' };
  await page.evaluate(() => { (window as Window & { sameDocument?: boolean }).sameDocument = true; });
  await openHarness();
  await expect(line).toHaveText('子代理、后台任务 · 已启用');
  const reason = 'Failed to load extension "pi-extensions/subagents/index.ts": fixture';
  extensions = { state: 'degraded', reason };
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  await openHarness();
  await expect(line).toHaveText(`子代理、后台任务 · 降级：${reason}`);
  await expect(line).toHaveClass(/pf-settings-error/);
  expect(await page.evaluate(() => (window as Window & { sameDocument?: boolean }).sameDocument)).toBe(true);
});

// ---- 插话 (steer) ---------------------------------------------------------------------------------------------------

const steerAgent: Task = { taskId: '7a2b3c4d-5e6f-4a1b-8c9d-0e1f2a3b4c5d', kind: 'agent', label: '整理依赖', status: 'running',
  startedAt: Date.now(), toolKey: key(20), detail: 'transcript', steerable: true };
const steerPrompt = { role: 'user', content: '列出 package.json 里没用到的依赖' };

async function openSteerDrawer(page: Page, request: APIRequestContext, task: Task = steerAgent, messages: object[] = [steerPrompt]) {
  await openRunning(page);
  await card(request, 20, 'Agent', { description: task.label, prompt: '列出 package.json 里没用到的依赖', run_in_background: true });
  await seed(request, task, { transcript: { subagentType: 'general-purpose', messages } });
  await runningList(page).getByRole('button').click();
  const drawer = agentDrawer(page);
  await expect(drawer.getByRole('region', { name: '子会话记录' }).getByRole('article')).toHaveCount(messages.length);
  return drawer;
}

test('a running steerable sub-agent takes a steer: listed at once as 正在发送…, 已排队 once the host queued it, 已送达 once it shows in its session', async ({ page, request }) => {
  const drawer = await openSteerDrawer(page, request);
  const box = drawer.getByRole('form', { name: '插话' });
  const input = box.getByLabel('插话内容');
  const send = box.getByRole('button', { name: '插话', exact: true });
  await expect(box).toContainText('当前这一步（含正在运行的命令）结束后送达，不会打断它。');
  await expect(send).toBeDisabled();
  // Shift+Enter breaks the line; Enter sends. The host takes a moment: the steer is listed at once as 正在发送… and the
  // box is free for the next one, which goes once this one is queued (polyforge#324).
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/background\/[^/]+\/steer$/, async route => { await held; await route.continue(); });
  await input.fill('也看看 devDependencies');
  await input.press('Shift+Enter');
  await input.pressSequentially('别删 typescript');
  await expect(input).toHaveValue('也看看 devDependencies\n别删 typescript');
  const posted = page.waitForRequest(req => /\/steer$/.test(req.url()) && req.method() === 'POST');
  await input.press('Enter');
  const request1 = await posted;
  expect(request1.postDataJSON()).toEqual({ message: '也看看 devDependencies\n别删 typescript' });
  const sent = box.getByRole('list', { name: '已发送的插话' }).getByRole('listitem');
  await expect(sent).toHaveCount(1);
  await expect(sent).toContainText('也看看 devDependencies');
  await expect(sent.getByRole('status')).toHaveText('正在发送…');
  await expect(input).toHaveValue('');
  await expect(input).toBeEnabled();
  await input.fill('下一条');
  await expect(send).toBeDisabled();
  release();
  await expect(sent.getByRole('status')).toHaveText('已排队');
  await expect(send).toBeEnabled();
  await input.fill('');
  // The sub-agent reads it after its current step: it appears among its prompts, labelled 插话.
  await seed(request, steerAgent, { transcript: { subagentType: 'general-purpose',
    messages: [steerPrompt, { role: 'user', content: '也看看 devDependencies\n别删 typescript' }] } });
  await expect(sent.getByRole('status')).toHaveText('已送达', { timeout: 10_000 });
  const session = drawer.getByRole('region', { name: '子会话记录' });
  await expect(session.getByRole('article').locator('span')).toHaveText(['任务', '插话']);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('a steer the host refuses stays listed with why, 重试 and 改后重发; one with an unknown outcome says so', async ({ page, request }) => {
  const drawer = await openSteerDrawer(page, request);
  const box = drawer.getByRole('form', { name: '插话' });
  const input = box.getByLabel('插话内容');
  await page.route(/\/background\/[^/]+\/steer$/, route => route.fulfill({ status: 409,
    json: { ok: false, outcome: 'refused', error: '子 Agent 已经结束，插话未送达。' } }));
  await input.fill('换个思路');
  await box.getByRole('button', { name: '插话', exact: true }).click();
  const sent = box.getByRole('list', { name: '已发送的插话' }).getByRole('listitem');
  await expect(sent.getByRole('alert')).toHaveText('插话未送达：子 Agent 已经结束，插话未送达。');
  await expect(sent.getByRole('status')).toHaveText('未送达');
  await expect(input).toHaveValue('');
  // 改后重发: back into the box, gone from the list.
  await sent.getByRole('button', { name: '改后重发', exact: true }).click();
  await expect(sent).toHaveCount(0);
  await expect(input).toHaveValue('换个思路');
  // 重试 sends it again as it was.
  await input.press('Enter');
  await expect(sent.getByRole('alert')).toBeVisible();
  await page.unroute(/\/background\/[^/]+\/steer$/);
  await sent.getByRole('button', { name: '重试', exact: true }).click();
  await expect(sent.getByRole('status')).toHaveText('已排队');
  await expect(sent.getByRole('alert')).toHaveCount(0);
  await page.unroute(/\/background\/[^/]+\/steer$/);
  await page.route(/\/background\/[^/]+\/steer$/, route => route.fulfill({ status: 504,
    json: { error: '子 Agent 已收到插话但未确认，结果未知，请查看子会话记录。' } }));
  await input.fill('再换个思路');
  await input.press('Enter');
  const unknown = sent.filter({ hasText: '再换个思路' });
  await expect(unknown.getByRole('alert')).toHaveText(/^插话结果未知：/);
  await expect(unknown.getByRole('status')).toHaveText('结果未知');
  // An unknown outcome offers no 重试 (it may have gone); its text can still come back.
  await expect(unknown.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
  await unknown.getByRole('button', { name: '改后重发', exact: true }).click();
  await expect(input).toHaveValue('再换个思路');
  // Too long for the host: not sent at all.
  await input.fill('长'.repeat(2731));
  await expect(box).toContainText('插话最长 8 KB。');
  await expect(box.getByRole('button', { name: '插话', exact: true })).toBeDisabled();
});

test('the steer box shows only for a running sub-agent the host marks steerable; it goes when the agent ends', async ({ page, request }) => {
  const { steerable: _steerable, ...plain } = steerAgent;
  const drawer = await openSteerDrawer(page, request, plain);
  // A host that cannot steer (no `steerable`): no box, nothing asked of it.
  await expect(drawer.getByRole('form', { name: '插话' })).toHaveCount(0);
  await seed(request, steerAgent, { transcript: { subagentType: 'general-purpose', messages: [steerPrompt] } });
  await expect(drawer.getByRole('form', { name: '插话' })).toBeVisible();
  await seed(request, { ...steerAgent, status: 'completed' }, { transcript: { subagentType: 'general-purpose', messages: [steerPrompt] } });
  await expect(meta(drawer, '状态')).toHaveText('已完成');
  await expect(drawer.getByRole('form', { name: '插话' })).toHaveCount(0);
  expect((await trace(request)).filter(entry => entry.pathname.endsWith('/steer'))).toEqual([]);
});

test('a foreground sub-agent is in the running list while its call runs and its drawer takes steers too', async ({ page, request }) => {
  await openRunning(page);
  // A foreground Agent call still running: its card, its progress, and the extension's entry as steerable work.
  const identity = { toolCallId: 'call-21', toolName: 'Agent', toolKey: key(21) };
  expect((await emit(request, { type: 'tool_execution_start', ...identity, args: { description: '前台核对', prompt: '核对 CHANGELOG' } })).ok()).toBe(true);
  expect((await emit(request, { type: 'subagent_update', ...identity, agent: { status: 'running', startedAt: Date.now(), toolCount: 0, tools: [] } })).ok()).toBe(true);
  const task: Task = { taskId: '8b3c4d5e-6f7a-4b2c-9d0e-1f2a3b4c5d6e', kind: 'agent', label: '前台核对', status: 'running', startedAt: Date.now(),
    toolKey: key(21), detail: 'transcript', steerable: true };
  await seed(request, task, { transcript: { subagentType: 'general-purpose', messages: [{ role: 'user', content: '核对 CHANGELOG' }] } });
  // Listed once (the call and its work are the same agent), opening the drawer.
  const item = runningList(page).getByRole('button');
  await expect(item).toHaveCount(1);
  await expect(item).toContainText('前台核对');
  await item.click();
  const box = agentDrawer(page).getByRole('form', { name: '插话' });
  await box.getByLabel('插话内容').fill('只看 1.x 的条目');
  await box.getByRole('button', { name: '插话', exact: true }).click();
  await expect(box.getByRole('list', { name: '已发送的插话' }).getByRole('status')).toHaveText('已排队');
});

test('the steer box continues a Markdown list on Shift+Enter and an empty item ends it', async ({ page, request }) => {
  const drawer = await openSteerDrawer(page, request);
  const input = drawer.getByRole('form', { name: '插话' }).getByLabel('插话内容');
  await input.pressSequentially('1. 先看 devDependencies');
  await input.press('Shift+Enter');
  await expect(input).toHaveValue('1. 先看 devDependencies\n2. ');
  await input.press('Shift+Enter');
  await expect(input).toHaveValue('1. 先看 devDependencies\n');
});

// On a phone Enter only breaks the line; 插话 sends (owner 2026-12-05).
test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });

  test('Enter in the steer box breaks the line and continues the list; only 插话 sends', async ({ page, request }) => {
    const drawer = await openSteerDrawer(page, request);
    const box = drawer.getByRole('form', { name: '插话' });
    const input = box.getByLabel('插话内容');
    const steers: unknown[] = [];
    page.on('request', item => { if (/\/steer$/.test(item.url()) && item.method() === 'POST') steers.push(item.postDataJSON()); });
    await input.pressSequentially('1. 先看 devDependencies');
    await input.press('Enter');
    await expect(input).toHaveValue('1. 先看 devDependencies\n2. ');
    await input.press('Enter');
    await expect(input).toHaveValue('1. 先看 devDependencies\n');
    expect(steers).toEqual([]);
    const posted = page.waitForRequest(item => /\/steer$/.test(item.url()) && item.method() === 'POST');
    await box.getByRole('button', { name: '插话', exact: true }).click();
    expect((await posted).postDataJSON()).toEqual({ message: '1. 先看 devDependencies' });
  });
});

test('a detail opens as a panel over the foot of the transcript, right above the composer in the message column; its top edge sets its height, kept on reopen', async ({ page, request }) => {
  await openRunning(page);
  await page.evaluate(() => localStorage.removeItem('polyforge.session-detail-height'));
  await seed(request, { taskId: 'build', kind: 'bash', label: 'npm run build', status: 'running', startedAt: Date.now() - 5_000, detail: 'output' },
    { log: logLines(1, 200) });
  await runningList(page).getByRole('button').click();
  const panel = taskDrawer(page);
  await expect(panel.locator('.session-running-detail-log')).toContainText('line 200');
  const box = (await panel.boundingBox())!;
  const dock = (await page.locator('.session-dock').boundingBox())!;
  const frame = (await page.locator('.session-transcript-frame').boundingBox())!;
  const column = (await page.locator('.session-dock-column').boundingBox())!;
  // Over the transcript's foot, above the running list and the composer, as wide as the message column.
  expect(box.y).toBeGreaterThanOrEqual(frame.y);
  expect(box.y + box.height).toBeLessThanOrEqual(dock.y + 1);
  expect(dock.y - (box.y + box.height)).toBeLessThan(12);
  // (The transcript's frame and the dock centre the column each in its own box: a few pixels apart at most.)
  expect(Math.abs(box.x - column.x)).toBeLessThan(8);
  expect(Math.abs(box.width - column.width)).toBeLessThan(12);
  // The transcript stays in view beside and above it: the panel is no modal.
  await expect(thread(page)).toBeVisible();

  // Its top edge: a drag down makes it shorter, ↑ taller by a step; the bottom stays put.
  const handle = panel.getByRole('separator', { name: '调整详情高度' });
  const edge = (await handle.boundingBox())!;
  await page.mouse.move(edge.x + edge.width / 2, edge.y + 2);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2, edge.y + 102, { steps: 5 });
  await page.mouse.up();
  const shorter = (await panel.boundingBox())!;
  expect(Math.abs(shorter.height - (box.height - 100))).toBeLessThan(3);
  expect(Math.abs(shorter.y + shorter.height - (box.y + box.height))).toBeLessThan(2);
  await handle.focus();
  await page.keyboard.press('ArrowUp');
  await expect.poll(async () => Math.round((await panel.boundingBox())!.height)).toBe(Math.round(shorter.height) + 32);
  await expect(handle).toHaveAttribute('aria-valuenow', String(Math.round(shorter.height) + 32));

  // Closed and opened again, it keeps that height.
  await panel.getByRole('button', { name: '关闭详情' }).click();
  await expect(panel).toHaveCount(0);
  await runningList(page).getByRole('button').click();
  await expect.poll(async () => Math.round((await panel.boundingBox())!.height)).toBe(Math.round(shorter.height) + 32);
  await page.evaluate(() => localStorage.removeItem('polyforge.session-detail-height'));
});

test('a Claude background sub-agent stays listed after its turn, its card says it runs and opens its session; its end reaches the card, a wake runs it again', async ({ page, request }) => {
  await openRunning(page, false, 'Claude 历史 Claude Code');
  const emitClaude = (event: object) => request.post('/__fixture/emit', { data: { id: 'seed-claude', event } });
  const identity = { toolCallId: 'toolu_late', toolName: 'Agent', toolKey: key(20) };
  const agentId = 'a0f1e2d3c4b5a6978';
  expect((await emitClaude({ type: 'tool_execution_start', ...identity, args: { description: '夜间复核', prompt: 'Review the night build.' } })).ok()).toBe(true);
  const agent = (status: string, more = {}) => ({ type: 'subagent_update', ...identity,
    agent: { status, toolCount: 0, tools: [], background: true, agentId, startedAt: Date.now() - 8_000, ...more } });
  expect((await emitClaude(agent('running'))).ok()).toBe(true);
  expect((await emitClaude({ type: 'tool_execution_end', ...identity, isError: false,
    result: { content: [{ type: 'text', text: `Async agent launched successfully.\nagentId: ${agentId}` }] } })).ok()).toBe(true);
  const task: Task = { taskId: agentId, kind: 'agent', label: '夜间复核', status: 'running', startedAt: Date.now() - 8_000, toolKey: key(20),
    detail: 'transcript' };
  const prompt = { role: 'user', content: 'Review the night build.' };
  const read = { type: 'tool', toolKey: key(21), toolName: 'Read', args: { file_path: 'build.log' }, ended: true, isError: false };
  expect((await request.post('/__fixture/background', { data: { id: 'seed-claude', task, transcript: { subagentType: 'general-purpose', messages: [prompt, read] } } })).ok()).toBe(true);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');

  // The turn is over: the sub-agent is still listed, first, as a sub-agent; its card says it runs, not 结果未知.
  const items = runningList(page).getByRole('listitem');
  await expect(items).toHaveText([/夜间复核/]);
  await expect(items.first()).toHaveAttribute('data-kind', 'agent');
  const agentCard = thread(page).locator(`[data-tool-key="${key(20)}"]`);
  await expect(agentCard.locator('.session-tool-status')).toHaveText('运行中');

  // The card's 查看详情 opens the panel on its session.
  await agentCard.locator('summary').click();
  await agentCard.getByRole('button', { name: '查看详情' }).click();
  const panel = agentDrawer(page);
  await expect(panel.getByRole('heading', { level: 2 })).toHaveText('夜间复核');
  await expect(meta(panel, 'Profile')).toHaveText('general-purpose');
  await expect(panel.getByRole('region', { name: '工具调用' }).getByRole('listitem')).toHaveText(['读取 build.log已完成']);

  // Between turns the agent reports on and ends: its card and the open panel follow, the list lets it go. The host saves
  // the card with its end.
  const ended = agent('completed', { toolCount: 3, result: '复核完成：没有问题' });
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-claude', event: ended,
    history: { type: 'tool', toolKey: key(20), toolName: 'Agent', args: { description: '夜间复核', prompt: 'Review the night build.' },
      ended: true, isError: false, agent: ended.agent } } })).ok()).toBe(true);
  expect((await request.post('/__fixture/background', { data: { id: 'seed-claude', task: { ...task, status: 'completed' } } })).ok()).toBe(true);
  await expect(agentCard.locator('.session-tool-status')).toHaveText('已完成');
  await expect(meta(panel, '状态')).toHaveText('已完成');
  await expect(runningList(page)).toHaveCount(0);

  // Read again from the history (a reload), in a later turn the main agent wakes it (SendMessage): the same card and the
  // same listed task run again, then end and leave.
  await openRunning(page, true, 'Claude 历史 Claude Code');
  await expect(agentCard.locator('.session-tool-status')).toHaveText('已完成');
  expect((await request.post('/__fixture/background', { data: { id: 'seed-claude', task: { ...task, startedAt: Date.now() } } })).ok()).toBe(true);
  expect((await emitClaude(agent('running', { toolCount: 3 }))).ok()).toBe(true);
  await expect(items).toHaveText([/夜间复核/]);
  await expect(agentCard.locator('.session-tool-status')).toHaveText('运行中');
  await items.first().getByRole('button').click();
  await expect(panel.getByRole('heading', { level: 2 })).toHaveText('夜间复核');
  await expect(meta(panel, '状态')).toHaveText('运行中');
  expect((await emitClaude(agent('completed', { toolCount: 4, result: '又看了一遍' }))).ok()).toBe(true);
  expect((await request.post('/__fixture/background', { data: { id: 'seed-claude', task: { ...task, status: 'completed' } } })).ok()).toBe(true);
  await expect(agentCard.locator('.session-tool-status')).toHaveText('已完成');
  await expect(meta(panel, '状态')).toHaveText('已完成');
  await expect(runningList(page)).toHaveCount(0);
});

test('a Claude background command opens its output tail; a stop asks first and the panel stays with its end', async ({ page, request }) => {
  await openRunning(page, false, 'Claude 历史 Claude Code');
  const task: Task = { taskId: 'bshell01', kind: 'bash', label: 'npm run serve', status: 'running', startedAt: Date.now() - 3_000, detail: 'output' };
  expect((await request.post('/__fixture/background', { data: { id: 'seed-claude', task, log: 'listening on :8080\n' } })).ok()).toBe(true);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude' } })).ok()).toBe(true);
  await runningList(page).getByRole('button').click();
  const panel = taskDrawer(page);
  await expect(panel.locator('.session-running-detail-log')).toHaveText('listening on :8080\n');
  await panel.getByRole('button', { name: '停止', exact: true }).click();
  await panel.getByRole('button', { name: '确认停止' }).click();
  await expect(meta(panel, '状态')).toHaveText('已停止');
  await expect(runningList(page)).toHaveCount(0);
  await expect(panel).toBeVisible();
});
