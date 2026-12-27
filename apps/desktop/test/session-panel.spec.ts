// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionContextMeter.tsx, packages/ui/src/session/SessionPopover.tsx, packages/ui/src/session/SessionRunningList.tsx, packages/ui/src/session/SessionRunningDetail.tsx, packages/ui/src/session/session-running-detail.css, packages/ui/src/session/session-view.css, packages/ui/src/execution/StepFlyout.tsx, packages/ui/src/execution/step-flyout.css, packages/ui/src/execution/step-tool.ts
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { button, expectFinger, missed } from './finger-target.ts';
import { runningButton, runningList } from './running-popover.ts';
import { createServer as createVite } from 'vite';
import type { ViteDevServer } from 'vite';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture } from './fixture.mjs';

// The session component embedded in another page: the workflow editor's chat reuses
// the conversation page's code, by session id, inside the page's own landmark, backed by the same fake workstation.
const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><div id="root"></div>' +
  '<script type="module" src="/test/session-panel-fixture.tsx"></script></html>';

let server: Server | undefined;
let vite: ViteDevServer | undefined;
let workstation: Server;
let origin: string;

test.use({ viewport: { width: 1100, height: 640 } });
test.beforeAll(async () => {
  workstation = createFixture();
  vite = await createVite({
    configFile: false, logLevel: 'error', cacheDir: '.cache/vite-session-panel', esbuild: { jsx: 'automatic' },
    optimizeDeps: { entries: ['test/session-panel-fixture.tsx'] },
    server: { middlewareMode: true, ws: false, watch: null },
  });
  const frontend = vite;
  server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (path === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
    } else if (path.startsWith('/api/') || path.startsWith('/__fixture/')) workstation.emit('request', req, res);
    else frontend.middlewares(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture address');
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => {
  await vite?.close();
  server?.closeAllConnections();
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
});
test.beforeEach(async ({ request }) => {
  expect((await request.post(`${origin}/__fixture/reset`)).ok()).toBe(true);
});

const panel = (page: Page) => page.getByRole('region', { name: '工作流编辑对话' });
const emit = async (request: APIRequestContext, event: object) =>
  expect((await request.post(`${origin}/__fixture/emit`, { data: { id: 'seed-pi', event } })).ok()).toBe(true);

async function open(page: Page, query = '') {
  await page.goto(`${origin}/${query}`);
  await expect(panel(page).getByText('Pi 历史回答')).toBeVisible();
}

test('embedded by session id, the panel is a named region in the page, without the place line', async ({ page }) => {
  await open(page);
  // One landmark of the page's own: the panel does not nest a second <main>.
  await expect(page.getByRole('main')).toHaveCount(1);
  await expect(page.getByRole('main')).toHaveAccessibleName('工作流编辑');
  const region = panel(page);
  await expect(region.getByRole('region', { name: '会话历史' })).toContainText('历史提问');
  await expect(region.locator('.session-location')).toHaveCount(0);
  await expect(region.getByText('对话 · ', { exact: false })).toHaveCount(0);
  // The state (for a screen reader) and 总结 stay.
  await expect(region.locator('.session-state')).toHaveText('空闲');
  await expect(region.getByRole('button', { name: '总结', exact: true })).toBeVisible();
  // An ordinary session keeps its permission picker and both message actions.
  await expect(region.getByRole('button', { name: /^(会话权限，|权限未报告$)/ })).toBeVisible();
  await expect(region.getByRole('button', { name: '从此处编辑' })).toHaveCount(1);
  await expect(region.getByRole('button', { name: '新会话' })).toHaveCount(1);
  // The panel fills its cell and scrolls inside it: the page itself does not scroll.
  const cell = await page.locator('.fixture-chat-cell').boundingBox();
  const box = await region.boundingBox();
  expect(Math.round(box!.height)).toBe(Math.round(cell!.height));
  expect(await page.evaluate(() => document.scrollingElement!.scrollHeight <= innerHeight)).toBe(true);
});

test('the state is for a screen reader alone, and the row\'s buttons keep its end', async ({ page }) => {
  await open(page);
  const region = panel(page);
  const state = region.locator('.session-meta .session-state');
  await expect(region.locator('.session-state [role=status]')).toHaveText('空闲');
  const boxOf = async (locator: Locator) => (await locator.boundingBox())!;
  const small = async () => {
    const box = await boxOf(state);
    return { width: box.width, height: box.height };
  };
  let size = await small();
  expect(size.width).toBeLessThanOrEqual(1);
  expect(size.height).toBeLessThanOrEqual(1);
  // The row has no place line here, and 总结 and 反馈 still sit at its end.
  const meta = await boxOf(region.locator('.session-meta'));
  const summary = await boxOf(region.getByRole('button', { name: '总结', exact: true }));
  const feedback = await boxOf(region.getByRole('button', { name: '反馈', exact: true }));
  expect(summary.x).toBeGreaterThan(meta.x + meta.width / 2);
  expect(feedback.x).toBeGreaterThanOrEqual(summary.x + summary.width);
  expect(Math.abs((feedback.x + feedback.width) - (meta.x + meta.width))).toBeLessThanOrEqual(8);
  // Running too: the screen reader hears it and the box stays visually hidden; the buttons stay at the end.
  await region.getByLabel('消息', { exact: true }).fill('并行核对');
  await region.getByRole('button', { name: '发送', exact: true }).click();
  await expect(region.locator('.session-state [role=status]')).toHaveText('运行中');
  size = await small();
  expect(size.width).toBeLessThanOrEqual(1);
  expect(size.height).toBeLessThanOrEqual(1);
  const runningSummary = await boxOf(region.getByRole('button', { name: '总结', exact: true }));
  const runningFeedback = await boxOf(region.getByRole('button', { name: '反馈', exact: true }));
  expect(runningSummary.x).toBeGreaterThan(meta.x + meta.width / 2);
  expect(Math.abs((runningFeedback.x + runningFeedback.width) - (meta.x + meta.width))).toBeLessThanOrEqual(8);
});

test('embedded and record sessions show context usage, with 用量未报告 visible when none was reported', async ({ page, request }) => {
  // An embedded session with no reported usage shows the words, not only a hidden text node.
  await open(page);
  await expect(panel(page).getByText('用量未报告')).toBeVisible();
  // A reported usage shows its share instead.
  expect((await request.post(`${origin}/__fixture/reset`, { data: { usage: { usedTokens: 1_200, contextWindow: 100_000 } } })).ok()).toBe(true);
  await open(page);
  await expect(panel(page).locator('.session-context-meter strong')).toHaveText('1.2%');
  await expect(panel(page).locator('.session-context-meter strong')).toBeVisible();
  // A record session shows the meter beside its read-only state (for a screen reader), and the same words when nothing was reported.
  expect((await request.post(`${origin}/__fixture/reset`, { data: { sessions: [
    { id: 'step-1', name: '步骤会话', kind: 'step', harness: 'pi' } ] } })).ok()).toBe(true);
  await page.goto(`${origin}/?session=step-1&record=1`);
  const region = panel(page);
  await expect(region.getByText('步骤会话')).toBeVisible();
  await expect(region.locator('.session-meta .session-context-meter')).toBeVisible();
  await expect(region.getByText('用量未报告')).toBeVisible();
  await expect(region.locator('.session-state')).toHaveText('只读');
  // A reported usage in the record session shows the share too.
  expect((await request.post(`${origin}/__fixture/emit`, { data: { id: 'step-1',
    event: { type: 'context_usage', usedTokens: 1_200, contextWindow: 100_000 } } })).ok()).toBe(true);
  await page.goto(`${origin}/?session=step-1&record=1`);
  await expect(region.locator('.session-context-meter strong')).toHaveText('1.2%');
  await expect(region.locator('.session-context-meter strong')).toBeVisible();
});

test('beforeComposer renders between the history and the composer, in record mode too, and leaves no DOM when absent', async ({ page, request }) => {
  await page.goto(`${origin}/?slot=1`);
  const region = panel(page);
  await expect(region.getByText('Pi 历史回答')).toBeVisible();
  const slot = region.locator('.fixture-slot');
  await expect(slot).toHaveText('插槽内容');
  const [transcript, composer, slotBox] = await Promise.all([
    region.locator('.session-transcript-frame').boundingBox(), region.locator('.session-dock').boundingBox(), slot.boundingBox()]);
  expect(slotBox!.y).toBeGreaterThanOrEqual(transcript!.y + transcript!.height - 1);
  expect(composer!.y).toBeGreaterThanOrEqual(slotBox!.y + slotBox!.height - 1);
  expect((await request.post(`${origin}/__fixture/reset`, { data: { sessions: [
    { id: 'step-1', name: '步骤会话', kind: 'step', harness: 'pi' } ] } })).ok()).toBe(true);
  await page.goto(`${origin}/?session=step-1&record=1&slot=1`);
  await expect(region.getByText('步骤会话')).toBeVisible();
  await expect(region.locator('.fixture-slot')).toHaveText('插槽内容');
  await expect(region.locator('.session-composer')).toHaveCount(0);
  await page.goto(`${origin}/?session=step-1&record=1`);
  await expect(region.getByText('步骤会话')).toBeVisible();
  await expect(region.locator('.fixture-slot')).toHaveCount(0);
});

test('transcriptEnd scrolls with the messages after the last one: a reader at the bottom follows it, one higher up stays', async ({ page }) => {
  const rows = Array.from({ length: 24 }, (_, n) => ({ role: n % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: `第 ${n} 条\n第二行` }] }));
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: rows, entryIds: rows.map((_, n) => `row-${n}`), oldestEntryId: 'row-0', hasMore: false } } }));
  await page.goto(origin);
  const thread = panel(page).getByRole('region', { name: '会话历史' });
  await expect(thread.getByText('第 23 条')).toBeInViewport();
  const slot = thread.locator('.fixture-end');
  await expect(slot).toHaveCount(0);
  const toggle = page.getByRole('button', { name: '切换末尾插槽' });
  await toggle.click();
  await expect(slot).toBeInViewport({ ratio: 1 });
  expect((await slot.boundingBox())!.y).toBeGreaterThan((await thread.getByText('第 23 条').boundingBox())!.y);
  await toggle.click();
  await expect(slot).toHaveCount(0);
  await thread.evaluate(el => { el.scrollTop = 200; });
  const reading = await thread.evaluate(el => el.scrollTop);
  await toggle.click();
  await expect(slot).toHaveCount(1);
  expect(await thread.evaluate(el => el.scrollTop)).toBe(reading);
  await expect(slot).not.toBeInViewport();
});

test('the background popover closes on Esc from its trigger without reaching the enclosing page', async ({ page, request }) => {
  await open(page);
  const region = panel(page);
  // A running turn watches the session, so its background work reaches the page.
  await region.getByLabel('消息', { exact: true }).fill('并行核对');
  await region.getByRole('button', { name: '发送', exact: true }).click();
  await expect(region.locator('.session-state')).toHaveText('运行中');
  const identity = { toolCallId: 'call-background', toolName: 'Agent', toolKey: '00000000-0000-4000-8000-000000000999' };
  expect((await request.post(`${origin}/__fixture/emit`, { data: { id: 'seed-pi', event: { type: 'tool_execution_start',
    ...identity, args: { description: '后台核对', run_in_background: true } } } })).ok()).toBe(true);
  expect((await request.post(`${origin}/__fixture/emit`, { data: { id: 'seed-pi', event: { type: 'subagent_update',
    ...identity, agent: { status: 'running', toolCount: 0, tools: [] } } } })).ok()).toBe(true);
  const toggle = region.locator('.session-meta .session-background');
  await expect(toggle).toHaveText('后台 1');
  await toggle.click();
  const list = page.getByRole('list', { name: '运行中的子 Agent 和任务' });
  await expect(list).toBeVisible();
  await expect(toggle).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toBeFocused();
  const events = page.getByRole('list', { name: '组件事件' });
  await expect(events.getByRole('listitem').filter({ hasText: 'escape' })).toHaveCount(0);
  // With the popover closed, Esc on the same button reaches the enclosing page.
  await page.keyboard.press('Escape');
  await expect(events.getByRole('listitem').filter({ hasText: 'escape' })).toHaveCount(1);
  // The enclosing page does hear Esc when it is not stopped by the popover.
  await page.getByRole('button', { name: '换到 Claude 会话' }).focus();
  await page.keyboard.press('Escape');
  await expect(events.getByRole('listitem').last()).toHaveText('escape');
});

test('the panel keeps its own draft, sends it, and reports tool ends and the settled turn to the host', async ({ page, request }) => {
  await open(page);
  const region = panel(page);
  const input = region.getByLabel('消息', { exact: true });
  await input.fill('改一下工作流');
  await expect(input).toHaveValue('改一下工作流');
  await input.press('Enter');
  await expect(region.locator('article[data-streaming]')).toContainText('流式');
  await expect(input).toHaveValue('');
  const identity = { toolCallId: 'call-1', toolName: 'wf_apply_patch', toolKey: '00000000-0000-4000-8000-000000000901' };
  await emit(request, { type: 'tool_execution_start', ...identity, args: { patch: '…' } });
  await emit(request, { type: 'tool_execution_end', ...identity, isError: false, result: { content: [{ type: 'text', text: 'rev 1 → 2' }] } });
  const events = page.getByRole('list', { name: '组件事件' });
  await expect(events.getByRole('listitem')).toHaveText(['tool:wf_apply_patch:ok:rev 1 → 2']);
  expect((await request.post(`${origin}/__fixture/release`, { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(region.getByText('流式回答完成')).toBeVisible();
  // The workstation reports a turn's end twice (agent_settled, prompt_done): the host's reaction is to be idempotent.
  await expect(events.getByRole('listitem').last()).toHaveText('settled');
  await expect(events.getByRole('listitem').first()).toHaveText('tool:wf_apply_patch:ok:rev 1 → 2');
  await expect(events.getByRole('listitem').filter({ hasText: /^tool:/ })).toHaveCount(1);
});

test('another session id shows that session afresh, its own draft empty', async ({ page }) => {
  await open(page);
  const region = panel(page);
  await region.getByLabel('消息', { exact: true }).fill('只属于 Pi 会话的草稿');
  await page.getByRole('button', { name: '换到 Claude 会话' }).click();
  await expect(region.getByText('Claude 历史回答')).toBeVisible();
  await expect(region.getByText('Pi 历史回答')).toHaveCount(0);
  await expect(region.getByLabel('消息', { exact: true })).toHaveValue('');
});

test('a session id the host list does not carry says so instead of showing another session', async ({ page }) => {
  await page.goto(`${origin}/?session=missing-session`);
  const region = panel(page);
  await expect(region.getByRole('status')).toHaveText('会话不在主机会话列表中。');
  await expect(region.getByLabel('消息', { exact: true })).toHaveCount(0);
});

test('record mode opens a Step session the list omits, watches once it runs, and falls back to history after it ends', async ({ page, request }) => {
  expect((await request.post(`${origin}/__fixture/reset`, { data: { sessions: [
    { id: 'step-1', name: '步骤会话', kind: 'step', harness: 'pi' } ] } })).ok()).toBe(true);
  let down = true;
  await page.route('**/api/agent/step-1/lease', route => down
    ? route.fulfill({ status: 409, json: { error: 'Session is not running.', code: 'not-running' } })
    : route.continue());
  await page.goto(`${origin}/?session=step-1&record=1`);
  const region = panel(page);
  await expect(region.getByText('步骤会话')).toBeVisible();
  await expect(region.locator('.session-state')).toHaveText('只读');
  await expect(region.getByLabel('消息', { exact: true })).toHaveCount(0);
  await expect(region.getByRole('button', { name: /总结|会话权限|选择模型|发送/ })).toHaveCount(0);
  const trace = async () => (await (await request.get(`${origin}/__fixture/trace`)).json()) as { pathname?: string; type?: string; session?: string }[];
  // No model-option or permission read for a record-mode Step session.
  expect((await trace()).filter(entry => /\/permissions$/.test(entry.pathname ?? '') || entry.type === 'get_harness_options')).toEqual([]);
  const watches = async () => (await trace()).filter(entry => /\/watch$/.test(entry.pathname ?? '') && entry.session === 'step-1').length;
  expect(await watches()).toBe(0);
  // The Step starts running: the record view notices the lease change and subscribes.
  down = false;
  expect((await request.post(`${origin}/__fixture/emit`, { data: { id: 'step-1', event: { type: 'agent_start' } } })).ok()).toBe(true);
  await expect.poll(watches, { timeout: 8_000 }).toBeGreaterThan(0);
  expect((await request.post(`${origin}/__fixture/emit`, { data: { id: 'step-1', history: {
    role: 'assistant', content: [{ type: 'text', text: '实时新行' }] }, event: { type: 'message_end' } } })).ok()).toBe(true);
  await expect(region.getByText('实时新行')).toBeVisible();
  // The Step ends: the watch closes and the history read holds the same row once.
  expect((await request.post(`${origin}/__fixture/release`, { data: { id: 'step-1' } })).ok()).toBe(true);
  await expect(region.getByText('流式回答完成')).toBeVisible();
  await expect.poll(async () => (await trace()).filter(entry => /\/close$/.test(entry.pathname ?? '')).length, { timeout: 8_000 }).toBeGreaterThan(0);
  // The settled turn folds its earlier reply; opening it shows the same row once from history.
  await region.getByRole('button', { name: /1 条消息/ }).click();
  await expect(region.getByText('实时新行')).toHaveCount(1);
});

test('workflow editor slot opens its session: no permission or fork, keeps edit, model and Effort, and sends', async ({ page, request }) => {
  const changes: unknown[] = [];
  const model = { id: 'pi-standard', provider: 'fixture' };
  await page.route('**/api/agent/**', async route => {
    const req = route.request();
    if (req.method() !== 'POST') return route.continue();
    const body = req.postDataJSON() as { type?: string; change?: unknown; catalog?: boolean } | null;
    if (!body || (body.type !== 'get_harness_options' && body.type !== 'set_harness_options')) return route.continue();
    if (body.type === 'set_harness_options') changes.push(body.change);
    return route.fulfill({ json: { requested: body.type === 'set_harness_options' ? body.change : {}, runtime: {}, locked: false,
      ...(body.catalog ? { catalog: { models: [{ ...model, name: 'Pi Standard', efforts: ['low', 'high'] }] } } : {}) } });
  });
  await page.goto(`${origin}/?editor=1&copy=wf_0123456789abcdef`);
  const region = panel(page);
  await expect(region.getByText('工作流历史回答')).toBeVisible();
  await expect(region.getByText('工作流问题')).toBeVisible();
  // The permission picker is hidden and its endpoint is never read.
  await expect(region.getByRole('button', { name: /^(会话权限，|权限未报告$)/ })).toHaveCount(0);
  const trace = async () => (await (await request.get(`${origin}/__fixture/trace`)).json()) as { pathname?: string; type?: string }[];
  expect((await trace()).filter(entry => /\/permissions$/.test(entry.pathname ?? ''))).toEqual([]);
  // 「从此处编辑」 stays; fork is hidden even though the host passed onFork.
  await expect(region.getByRole('button', { name: '从此处编辑' })).toHaveCount(1);
  await expect(region.getByRole('button', { name: '新会话' })).toHaveCount(0);
  const modelButton = region.getByRole('button', { name: '选择模型', exact: true });
  const effortButton = region.getByRole('button', { name: '选择 Effort', exact: true });
  await expect(modelButton).toBeEnabled();
  await expect(effortButton).toBeEnabled();
  await modelButton.click();
  await region.getByRole('option', { name: /Pi Standard/ }).click();
  await expect(modelButton).toHaveText('Pi Standard');
  await effortButton.click();
  await region.getByRole('option', { name: '高', exact: true }).click();
  await expect(effortButton).toHaveText('Effort 高');
  expect(changes).toEqual([{ model }, { effort: 'high' }]);
  const input = region.getByLabel('消息', { exact: true });
  await input.fill('改一下工作流');
  await input.press('Enter');
  await expect(region.locator('article[data-streaming]')).toContainText('流式');
  await expect.poll(async () => (await trace()).filter(entry => /^\/api\/agent\/workflow-\d+$/.test(entry.pathname ?? '') && entry.type === 'prompt').length,
    { timeout: 8_000 }).toBe(1);
  expect((await trace()).filter(entry => /\/permissions$/.test(entry.pathname ?? ''))).toEqual([]);
});

test('record mode closes its watch when the lease answers not-running, then polls less often', async ({ page, request }) => {
  expect((await request.post(`${origin}/__fixture/reset`, { data: { sessions: [
    { id: 'step-1', name: '步骤会话', kind: 'step', harness: 'pi' } ] } })).ok()).toBe(true);
  let leaseCalls = 0;
  let refused = false;
  await page.route('**/api/agent/step-1/lease', route => {
    leaseCalls++;
    return refused ? route.fulfill({ status: 409, json: { error: 'Session is not running.', code: 'not-running' } }) : route.continue();
  });
  await page.goto(`${origin}/?session=step-1&record=1`);
  const region = panel(page);
  await expect(region.getByText('步骤会话')).toBeVisible();
  const trace = async () => (await (await request.get(`${origin}/__fixture/trace`)).json()) as { pathname?: string; session?: string }[];
  const watches = async () => (await trace()).filter(entry => /\/watch$/.test(entry.pathname ?? '') && entry.session === 'step-1').length;
  const closes = async () => (await trace()).filter(entry => /\/close$/.test(entry.pathname ?? '')).length;
  expect((await request.post(`${origin}/__fixture/emit`, { data: { id: 'step-1', event: { type: 'agent_start' } } })).ok()).toBe(true);
  await expect.poll(watches, { timeout: 8_000 }).toBeGreaterThan(0);
  refused = true;
  await expect.poll(closes, { timeout: 8_000 }).toBeGreaterThan(0);
  const count = leaseCalls;
  const opened = await watches();
  await page.waitForTimeout(3_200);
  expect(leaseCalls).toBe(count);
  expect(await watches()).toBe(opened);
});

test('record mode opens a sub-agent\'s detail to read only, with no worktree interactions', async ({ page, request }) => {
  expect((await request.post(`${origin}/__fixture/reset`, { data: { sessions: [
    { id: 'step-1', name: '步骤会话', kind: 'step', harness: 'pi' } ] } })).ok()).toBe(true);
  expect((await request.post(`${origin}/__fixture/emit`, { data: { id: 'step-1', event: { type: 'agent_start' } } })).ok()).toBe(true);
  await page.goto(`${origin}/?session=step-1&record=1`);
  const region = panel(page);
  await expect(region.getByText('步骤会话')).toBeVisible();
  const trace = async () => (await (await request.get(`${origin}/__fixture/trace`)).json()) as { pathname?: string }[];
  await expect.poll(async () => (await trace()).filter(entry => /\/watch$/.test(entry.pathname ?? '')).length, { timeout: 8_000 }).toBeGreaterThan(0);
  const toolKey = '00000000-0000-4000-8000-000000000901';
  const identity = { toolCallId: 'call-1', toolName: 'Agent', toolKey };
  await request.post(`${origin}/__fixture/emit`, { data: { id: 'step-1', event: { type: 'tool_execution_start', ...identity,
    args: { description: '隔离改动', prompt: '改 src/app.ts', isolation: 'worktree' } } } });
  await request.post(`${origin}/__fixture/emit`, { data: { id: 'step-1', event: { type: 'subagent_update', ...identity,
    agent: { status: 'completed', toolCount: 0, tools: [], agentId: '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d' } } } });
  await request.post(`${origin}/__fixture/emit`, { data: { id: 'step-1', event: { type: 'tool_execution_end', ...identity, isError: false,
    worktree: { agentId: '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', path: '/workspace/.polyforge-worktrees/app-7a1b2c3d',
      branch: 'polyforge/agent-7a1b2c3d', state: 'kept' } } } });
  const card = region.locator(`details[data-tool-key="${toolKey}"]`);
  await expect(card).toBeVisible();
  await card.locator('summary').click();
  const worktree = card.getByRole('region', { name: '隔离 worktree' });
  await expect(worktree).toBeVisible();
  await expect(worktree.getByRole('button', { name: '移除 worktree' })).toHaveCount(0);
  await card.getByRole('button', { name: '查看详情' }).click();
  const detail = page.getByRole('dialog', { name: '子 Agent 详情' });
  await expect(detail.getByRole('heading', { level: 2 })).toHaveText('隔离改动');
  await expect(detail.getByRole('button', { name: /停止|移除 worktree|发送/ })).toHaveCount(0);
  await expect(detail.getByRole('textbox')).toHaveCount(0);
  expect((await trace()).filter(entry => /\/worktree$/.test(entry.pathname ?? ''))).toEqual([]);
});

const step = (page: Page, name: string) => page.getByRole('complementary', { name: '面板' }).getByRole('button', { name, exact: true });
const flyout = (page: Page) => page.locator('dialog.step-flyout');
const facts = (page: Page) => flyout(page).locator('.step-flyout-facts');
const state = (page: Page) => flyout(page).locator('.step-flyout-state');
const next = (page: Page) => flyout(page).getByRole('button', { name: /^下一轮/ });
const nextPanel = (page: Page) => flyout(page).getByRole('dialog', { name: '下一轮怎么跑' });
async function openFlyoutPage(page: Page, query = '') {
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: { sessions: ['step-build-1', 'step-build-2', 'step-verify-1']
    .map(id => ({ id, name: `会话 ${id}`, kind: 'step', harness: 'pi' })) } })).ok()).toBe(true);
  await page.route(/\/api\/sessions\/step-[a-z]+-\d(?:\/context)?\?/, route => {
    const id = /step-[a-z]+-\d/.exec(route.request().url())![0];
    const messages = [{ role: 'user', content: [{ type: 'text', text: '按票里的方案做。' }] },
      { type: 'tool', toolKey: '00000638-0005-4000-8000-000000000001', toolName: 'bash', ended: true, isError: false, args: { command: 'npm run test:unit' }, output: 'ok' },
      { role: 'assistant', content: [{ type: 'text', text: `会话 ${id}：测试按预期失败，开始改实现。` }] }];
    return route.fulfill({ json: { sessionId: id, context: { messages, entryIds: ['a', 'b', 'c'], oldestEntryId: 'a', hasMore: false } } });
  });
  await page.goto(`${origin}/?flyout=1${query}`);
}

test('步骤浮框：一步的事实、下一轮和会话；Esc 和 ✕ 关掉并把焦点还给那一格；换一步换内容', async ({ page }) => {
  await openFlyoutPage(page, '&waiting=verify');
  await step(page, '构建').click();
  await expect(flyout(page)).toHaveAccessibleName('构建 · 第 1 轮');
  await expect(state(page)).toHaveText('完成');
  await expect(facts(page)).toHaveText('用时 18 分钟 · 00:02 开始 · 最多 180 分钟');
  await expect(flyout(page).getByText(/^本轮/)).toHaveText('本轮 Opus 5.5 · 思考 高');
  await expect(next(page)).toHaveText('下一轮 Opus 5.5 · 思考 高 备用 1');
  await expect(flyout(page).getByRole('group', { name: '看哪一轮' })).toHaveCount(0);
  await expect(flyout(page).getByText('会话 step-build-1')).toBeVisible();
  await expect(flyout(page).getByText(/决定台账|整票决定|历次会话/)).toHaveCount(0);
  await expect(flyout(page).getByRole('button', { name: '关闭步骤浮框' })).toBeFocused();
  // The panel beside it stays usable: another step shows in the same flyout.
  await step(page, '验证').click();
  await expect(flyout(page)).toHaveAccessibleName('验证 · 第 1 轮');
  await expect(state(page)).toHaveText('停下等你');
  await expect(facts(page)).toHaveText('用时 22 分钟 · 00:23 开始 · 最多 150 分钟');
  await flyout(page).getByRole('button', { name: '关闭步骤浮框' }).click();
  await expect(flyout(page)).toHaveCount(0);
  await expect(step(page, '验证')).toBeFocused();
  await step(page, '构建').click();
  await page.keyboard.press('Escape');
  await expect(flyout(page)).toHaveCount(0);
  await expect(step(page, '构建')).toBeFocused();
});

const agentDetail = (page: Page) => flyout(page).getByRole('dialog', { name: '子 Agent 详情' });
const taskDetail = (page: Page) => flyout(page).getByRole('dialog', { name: '后台任务详情' });
/** Opens 构建's flyout, its session running and watched. */
async function openRunningStep(page: Page) {
  await openFlyoutPage(page);
  const post = (path: string, data: object) => page.request.post(`${origin}/__fixture/${path}`, { data: { id: 'step-build-1', ...data } });
  expect((await post('emit', { event: { type: 'agent_start' } })).ok()).toBe(true);
  await step(page, '构建').click();
  await expect(flyout(page).getByText('会话 step-build-1')).toBeVisible();
  await expect.poll(async () => JSON.stringify(await (await page.request.get(`${origin}/__fixture/streams`)).json()), { timeout: 20_000 })
    .toContain('step-build-1');
  return post;
}
/** A sub-agent that takes steers and a command, both in the background. */
async function openStepWork(page: Page) {
  const post = await openRunningStep(page);
  const work = [
    { task: { taskId: '6f1d2c3b-0a9e-4c8d-b7a6-5e4f3d2c1b0a', kind: 'agent', label: '核对文档', startedAt: Date.now() - 12_000, detail: 'transcript', steerable: true,
      worktree: { path: '/workspace/.polyforge-worktrees/app-6f1d2c3b', branch: 'polyforge/agent-6f1d2c3b', state: 'active' } },
    transcript: { subagentType: 'explore', messages: [{ role: 'user', content: '核对 README 的三处说明' },
      { role: 'assistant', content: [{ type: 'text', text: '第一处已核对。' }] }] } },
    { task: { taskId: 'build', kind: 'bash', label: 'npm run build', startedAt: Date.now() - 5_000, detail: 'output' }, log: 'line 1 构建输出\n' },
  ];
  const report = async (status: string) => {
    for (const { task, ...rest } of work) expect((await post('background', { task: { ...task, status }, ...status === 'running' ? rest : {} })).ok()).toBe(true);
  };
  await report('running');
  await expect(runningButton(page)).toHaveText('后台 2');
  return { end: () => report('completed') };
}

test('步骤浮框：后台 N 列出子代理和任务，详情只能看，Esc 一层一层关', async ({ page }) => {
  const work = await openStepWork(page);
  const list = await runningList(page);
  await expect(list.getByRole('listitem')).toHaveText([/核对文档/, /npm run build/]);
  await list.getByRole('button', { name: /核对文档/ }).click();
  await expect(agentDetail(page).getByText('第一处已核对。')).toBeVisible();
  await expect(agentDetail(page).getByRole('region', { name: '隔离 worktree' })).toContainText('polyforge/agent-6f1d2c3b');
  await expect(agentDetail(page).getByRole('textbox')).toHaveCount(0);
  await expect(agentDetail(page).getByRole('alert')).toHaveCount(0);
  await list.getByRole('button', { name: /npm run build/ }).click();
  await expect(taskDetail(page).getByRole('region', { name: '任务日志' })).toContainText('line 1 构建输出');
  await expect(taskDetail(page).getByRole('button')).toHaveText(['']); // 关闭详情 alone, an icon.
  await expect(taskDetail(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(taskDetail(page)).toHaveCount(0);
  await expect(list).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(flyout(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(flyout(page)).toHaveCount(0);
  await step(page, '构建').click();
  await expect(runningButton(page)).toHaveText('后台 2', { timeout: 20_000 });
  await (await runningList(page)).getByRole('button', { name: /核对文档/ }).click();
  await expect(agentDetail(page)).toBeFocused();
  await work.end();
  await expect(runningButton(page)).toHaveCount(0);
  // The row that opened the detail went with its work: Esc still closes the detail, then the flyout.
  await page.keyboard.press('Escape');
  await expect(agentDetail(page)).toHaveCount(0);
  await expect(flyout(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(flyout(page)).toHaveCount(0);
  // The same with the list alone open.
  await openStepWork(page);
  await runningList(page);
  await work.end();
  await expect(runningButton(page)).toHaveCount(0);
  await expect(flyout(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(flyout(page)).toHaveCount(0);
  await expect(step(page, '构建')).toBeFocused();
});

test('步骤浮框：前台子代理也算进后台 N，点它到卡片，卡片的详情只能看', async ({ page }) => {
  const post = await openRunningStep(page);
  const agentId = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
  const toolKey = '00000000-0000-4000-8000-000000000902';
  const identity = { toolCallId: 'call-2', toolName: 'Agent', toolKey };
  // The host has its session though no background task reports on it.
  await page.route(/\/background\/[^/]+\/transcript/, route => route.fulfill({ json: { agentId,
    context: { messages: [{ role: 'assistant', content: [{ type: 'text', text: '正在看第二处。' }] }], hasMore: false } } }));
  for (const event of [{ type: 'tool_execution_start', ...identity, args: { description: '前台核对', prompt: '核对三处说明' } },
    { type: 'subagent_update', ...identity, agent: { status: 'running', toolCount: 0, tools: [], agentId } }]) {
    expect((await post('emit', { event })).ok()).toBe(true);
  }
  await expect(runningButton(page)).toHaveText('后台 1');
  await (await runningList(page)).getByRole('button', { name: /前台核对/ }).click();
  const card = flyout(page).locator(`details[data-tool-key="${toolKey}"]`);
  await expect(card).toHaveAttribute('open', '');
  await card.getByRole('button', { name: '查看详情' }).click();
  await expect(agentDetail(page).getByText('正在看第二处。')).toBeVisible();
  await expect(agentDetail(page).getByRole('textbox')).toHaveCount(0);
  await expect(flyout(page).getByRole('button', { name: '移除 worktree' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(agentDetail(page)).toHaveCount(0);
  await expect(flyout(page)).toBeVisible();
});

test('步骤浮框：退回过的步骤能换看第几轮，还没重跑的一轮没有会话', async ({ page }) => {
  await openFlyoutPage(page, '&back=1');
  await step(page, '构建').click();
  await expect(flyout(page)).toHaveAccessibleName('构建 · 第 2 轮');
  await expect(state(page)).toHaveText('运行中');
  await expect(facts(page)).toHaveText('用时 12 分钟 · 00:47 开始 · 最多 180 分钟');
  const rounds = flyout(page).getByRole('group', { name: '看哪一轮' });
  await expect(rounds.getByRole('button', { name: '第 2 轮' })).toHaveAttribute('aria-pressed', 'true');
  await expect(flyout(page).getByText('会话 step-build-2')).toBeVisible();
  await rounds.getByRole('button', { name: '第 1 轮' }).click();
  await expect(flyout(page)).toHaveAccessibleName('构建 · 第 1 轮');
  await expect(state(page)).toHaveText('已结束');
  await expect(facts(page)).toHaveCount(0);
  await expect(flyout(page).getByText(/^本轮/)).toContainText('Opus 5.5');
  await expect(flyout(page).getByText('会话 step-build-1')).toBeVisible();
  await expect(flyout(page).getByText('会话 step-build-2')).toHaveCount(0);
  // Verified before the rework: its next round has not started, the one before can be read.
  await step(page, '验证').click();
  await expect(flyout(page)).toHaveAccessibleName('验证 · 第 2 轮');
  await expect(state(page)).toHaveText('等第 2 轮');
  await expect(facts(page)).toHaveText('最多 150 分钟');
  await expect(flyout(page).getByText('这一轮还没开始，没有会话。')).toBeVisible();
  await rounds.getByRole('button', { name: '第 1 轮' }).click();
  await expect(flyout(page).getByText('会话 step-verify-1')).toBeVisible();
  // Never started: no round in the title and none to choose.
  await step(page, '审查').click();
  await expect(flyout(page)).toHaveAccessibleName('审查');
  await expect(flyout(page).getByText('这一步还没开始，没有会话。')).toBeVisible();
  await expect(rounds).toHaveCount(0);
});

test('步骤浮框在大窗口里宽 696、高是面板内的 80%；窄窗口里不出界，关闭按钮和面板都点得到', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openFlyoutPage(page);
  await step(page, '构建').click();
  // 12 px from the panel (420 wide) on its left, from its top and from the window.
  const box = async () => { const { x, y, width, height } = (await flyout(page).boundingBox())!; return [x, y, width, height].map(Math.round); };
  await expect.poll(box).toEqual([1440 - 420 - 12 - 696, 12, 696, Math.round((900 - 24) * .8)]);
  await page.setViewportSize({ width: 1024, height: 700 });
  await expect.poll(box).toEqual([12, 12, 1024 - 420 - 24, Math.round((700 - 24) * .8)]);
  await flyout(page).getByRole('button', { name: '关闭步骤浮框' }).click();
  await expect(flyout(page)).toHaveCount(0);
});

test('步骤浮框：下一轮的面板改首选、备用和跳过，按钮上的字跟着变；Esc 和点外面只关面板；程序执行的步骤只有跳过', async ({ page }) => {
  await openFlyoutPage(page);
  await step(page, '构建').click();
  await next(page).click();
  await expect(next(page)).toHaveAttribute('aria-expanded', 'true');
  const rows = nextPanel(page).locator('.pf-settings-candidates > li');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('首选');
  await expect(rows.first()).toContainText('来自项目配置');
  await expect(rows.last()).toContainText('备用');
  await expect(rows.last()).toContainText('首选用不了时才用');
  // The panel stands inside the flyout.
  const [outer, inner] = [(await flyout(page).boundingBox())!, (await nextPanel(page).boundingBox())!];
  expect(inner.y + inner.height).toBeLessThanOrEqual(outer.y + outer.height);
  expect(inner.x + inner.width).toBeLessThanOrEqual(outer.x + outer.width);
  // Esc in a menu of the panel closes that menu alone, then the panel, then the flyout.
  await nextPanel(page).getByRole('button', { name: '选择 Harness' }).first().click();
  await expect(flyout(page).getByRole('listbox')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(flyout(page).getByRole('listbox')).toHaveCount(0);
  await expect(nextPanel(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(nextPanel(page)).toHaveCount(0);
  await expect(flyout(page)).toBeVisible();
  await expect(next(page)).toBeFocused();
  await next(page).click();
  await flyout(page).getByText('完成', { exact: true }).click();
  await expect(nextPanel(page)).toHaveCount(0);
  await expect(flyout(page)).toBeVisible();
  // A change keeps the rest of the chain.
  await next(page).click();
  await rows.first().getByRole('button', { name: '选择 Effort' }).click();
  await page.getByRole('option', { name: '低', exact: true }).click();
  await expect(nextPanel(page).getByRole('status')).toHaveText('已保存，下一次派发起生效');
  await expect(next(page)).toHaveText('下一轮 Opus 5.5 · 思考 低 备用 1');
  await expect(rows.first()).toContainText('这张票单独设的');
  await nextPanel(page).getByRole('switch', { name: '跳过 构建' }).check();
  await expect(next(page)).toHaveText('下一轮 跳过');
  await expect(page.getByLabel('已保存')).toHaveText('build:models:claude-opus-5-5,fixture/swift build:skip');
  await step(page, '同步').click();
  await expect(flyout(page)).toHaveAccessibleName('同步 · 第 1 轮');
  await expect(flyout(page).getByText('不用模型，由程序执行')).toBeVisible();
  await expect(flyout(page).getByText(/^本轮/)).toHaveCount(0);
  await expect(flyout(page).getByRole('region', { name: '同步的结果' })).toContainText('polyforge 已是最新，没有冲突。 8c07d5e');
  await next(page).click();
  await expect(nextPanel(page).getByRole('switch', { name: '跳过 同步' })).toBeVisible();
  await expect(rows).toHaveCount(0);
  await step(page, '发布 PR').click();
  await expect(state(page)).toHaveText('已跳过');
  await expect(facts(page)).toHaveText('未设上限');
  await expect(flyout(page).getByText('这一步跳过了，没有结果。')).toBeVisible();
});

for (const width of [760, 830, 900]) test(`步骤浮框：窗口宽 ${width}、头部折行、备用很多时，面板不伸出浮框，跳过开关看得到、点得到`, async ({ page }) => {
  await page.setViewportSize({ width, height: 560 });
  await openFlyoutPage(page, '&back=1&backups=8');
  await step(page, '构建').click();
  await next(page).click();
  await expect(nextPanel(page).locator('.pf-settings-candidates > li')).toHaveCount(9);
  const rect = (root: Locator) => root.evaluate(el => { const { top, bottom, left, right } = el.getBoundingClientRect(); return { top, bottom, left, right }; });
  await expect.poll(async () => (await rect(flyout(page))).bottom - (await rect(nextPanel(page))).bottom).toBeGreaterThanOrEqual(0);
  const skip = nextPanel(page).getByRole('switch', { name: '跳过 构建' });
  // Without a scroll: the chain scrolls over it.
  const [box, panel] = [await rect(skip), await rect(nextPanel(page))];
  expect(box.top).toBeGreaterThanOrEqual(panel.top);
  expect(box.bottom).toBeLessThanOrEqual(panel.bottom);
  await page.mouse.click((box.left + box.right) / 2, (box.top + box.bottom) / 2);
  await expect(page.getByLabel('已保存')).toHaveText('build:skip');
  await nextPanel(page).getByRole('button', { name: '添加备用模型' }).click();
  await expect(nextPanel(page).getByRole('group', { name: '添加备用模型' })).toBeInViewport();
});

test('步骤浮框在 320 宽的手机上：模型的来源写全，不省略', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await openFlyoutPage(page, '&backups=1');
  await step(page, '构建').click();
  await next(page).click();
  for (const text of ['来自项目配置', '首选用不了时才用']) {
    const note = nextPanel(page).getByText(text).first();
    await expect(note).toBeVisible();
    expect(await note.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  }
  expect(await nextPanel(page).evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
});

test('步骤浮框在手机上占满屏，后面的页面点不到，按钮能点到 44 px', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true });
  const page = await context.newPage();
  await openFlyoutPage(page, '&back=1');
  await step(page, '构建').click();
  await expect(flyout(page).getByText('会话 step-build-2')).toBeVisible();
  expect(await flyout(page).boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 800 });
  expect(await flyout(page).evaluate(el => el.matches(':modal'))).toBe(true);
  await next(page).click();
  await expect(nextPanel(page)).toBeVisible();
  expect(await flyout(page).locator('header button:visible').count()).toBeGreaterThan(5);
  expect(await missed(flyout(page).locator('header'))).toEqual([]);
  await nextPanel(page).getByRole('switch', { name: '跳过 构建' }).click();
  await expect(page.getByLabel('已保存')).toHaveText('build:skip');
  await page.keyboard.press('Escape');
  await expect(nextPanel(page)).toHaveCount(0);
  await expect(flyout(page)).toBeVisible();
  // The rounds scroll sideways and so clip: a finger's reach over one is inside their row.
  for (const round of await flyout(page).getByRole('group', { name: '看哪一轮' }).getByRole('button').all()) await expectFinger(round, button);
  await page.keyboard.press('Escape');
  await expect(flyout(page)).toHaveCount(0);
  await expect(step(page, '构建')).toBeFocused();
  await context.close();
});

test('步骤浮框在手机上：后台 N 点开能看子代理', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true });
  const page = await context.newPage();
  const work = await openStepWork(page);
  await runningButton(page).tap();
  const list = page.getByRole('list', { name: '运行中的子 Agent 和任务' });
  for (const row of await list.getByRole('button').all()) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await list.getByRole('button', { name: /核对文档/ }).tap();
  await expect(agentDetail(page).getByText('第一处已核对。')).toBeVisible();
  await expect(agentDetail(page).getByRole('textbox')).toHaveCount(0);
  for (const layer of [agentDetail(page), list, flyout(page)]) {
    await expect(layer).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(layer).toHaveCount(0);
  }
  await step(page, '构建').click();
  await expect(runningButton(page)).toHaveText('后台 2', { timeout: 20_000 });
  await work.end();
  await expect(runningButton(page)).toHaveCount(0);
  await context.close();
});
