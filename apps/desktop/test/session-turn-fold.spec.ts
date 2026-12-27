// carries: packages/ui/src/kit/model-label.ts, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/session-turns.ts, packages/ui/src/session/session-running.ts, packages/ui/src/session/SessionRunningList.tsx, packages/ui/src/session/SessionPopover.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/session-view.css, packages/ui/src/session/session-tools.css, packages/ui/src/kit/ThemeMenu.tsx
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { chooseTheme } from './theme-mist-fixture.ts';
import { fontSize, fontWeight, screens } from './screens.ts';
import { backgroundAfterSwitch, backgroundLanes, emit as emitTo, runningSubagentsFold } from './session-quiet.ts';
import { runningButton, runningCount, runningList } from './running-popover.ts';
import { turnOnCall } from './turn-on-call.ts';

// A finished turn folds its process — the replies and tool calls before its final answer — under one line, as pi-web
// does; the turn in progress stays flat. Tool calls are plain grey lines, turns sit 25px apart, and running
// sub-agents list above the composer.
type Row = [string, Record<string, unknown>];
const key = (n: number) => `00000000-0000-4000-8000-${String(200 + n).padStart(12, '0')}`;
const at = (second: number) => Date.UTC(2026, 11, 1, 2, 0, second);
const user = (text: string, second?: number) => ({ role: 'user', content: text, ...(second === undefined ? {} : { timestamp: at(second) }) });
const reply = (text: string, second?: number) => ({ role: 'assistant', content: text, ...(second === undefined ? {} : { timestamp: at(second) }) });
const tool = (n: number, toolName: string, args: Record<string, unknown>) =>
  ({ type: 'tool', toolKey: key(n), toolName, ended: true, isError: false, output: 'ok', args });
const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const message = (page: Page, text: string) => thread(page).getByRole('article').filter({ hasText: text });
const fold = (page: Page) => thread(page).locator('.session-process-toggle');

/** Answers seed-pi's history from `rows()`, read on every request. */
async function routeHistory(page: Page, rows: () => Row[]) {
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: rows().map(([, row]) => row), entryIds: rows().map(([id]) => id), oldestEntryId: rows()[0]?.[0], hasMore: false,
  } } }));
}

async function openPi(page: Page) {
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密钥').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
}

const emit = (request: APIRequestContext, event: object) => request.post('/__fixture/emit', { data: { id: 'seed-pi', event } });
/** A reply as the host reports it live: naming the row the routed history holds it under. */
const said = (request: APIRequestContext, text: string, entryId: string) =>
  emit(request, { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], entryId } });
/** The rows the next prompts' echoes take in the routed history. */
const promptRows = async (request: APIRequestContext, rows: string[]) =>
  expect((await request.post('/__fixture/prompt-rows', { data: { id: 'seed-pi', rows } })).ok()).toBe(true);
const box = async (locator: Locator) => (await locator.boundingBox())!;
/** The state word above the composer and the 后台 buttons beside it, read together. */
const meta = async (page: Page) => ({
  state: await page.locator('.session-meta .session-state').textContent(),
  background: await page.locator('.session-meta .session-background').allTextContents(),
});

const finished: Row[] = [
  ['u1', user('核对首期验收清单', 0)],
  ['a1', reply('先读一下清单。', 2)],
  ['read', tool(1, 'read', { path: 'docs/checklist.md' })],
  ['bash', tool(2, 'Bash', { command: 'npm test' })],
  ['a2', reply('三项通过，一项待确认。', 14)],
  ['u2', user('好的', 20)],
  ['a3', reply('收到。', 21)],
];

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('a finished turn folds its process under one line that the pointer and the keyboard open and close', async ({ page }) => {
  await routeHistory(page, () => finished);
  await openPi(page);
  await expect(message(page, '三项通过')).toBeVisible();
  // One fold, for the turn with a process; the turn that only answers has none.
  await expect(fold(page)).toHaveCount(1);
  const toggle = fold(page);
  await expect(toggle).toHaveAccessibleName(/^过程详情：\s*1 条消息 · 2 次工具调用 · 耗时 14 秒$/);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(message(page, '先读一下清单')).toHaveCount(0);
  await expect(thread(page).locator('details.session-tool')).toHaveCount(0);
  // The fold sits between the prompt and the answer.
  const [prompt, line, answer] = await Promise.all([box(message(page, '核对首期验收清单')), box(toggle), box(message(page, '三项通过'))]);
  expect(line.y).toBeGreaterThan(prompt.y + prompt.height - 1);
  expect(answer.y).toBeGreaterThan(line.y + line.height - 1);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const body = page.locator(`[id="${await toggle.getAttribute('aria-controls')}"]`);
  await expect(body.getByRole('article')).toHaveText([/先读一下清单。/]);
  await expect(body.locator('details.session-tool')).toHaveCount(2);
  await toggle.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).not.toHaveAttribute('aria-controls');
  await toggle.press('Space');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(message(page, '先读一下清单')).toBeVisible();
});

test('a fold opened by hand stays open across a tab switch', async ({ page }) => {
  await routeHistory(page, () => finished);
  await openPi(page);
  await fold(page).click();
  await expect(message(page, '先读一下清单')).toBeVisible();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ }).click();
  await expect(page.getByText('Claude 历史回答', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Pi 历史' }).click();
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(message(page, '先读一下清单')).toBeVisible();
});

test('the turn in progress stays flat and folds once its answer is read back; a new prompt leaves the earlier fold alone', async ({ page, request }) => {
  let rows: Row[] = finished;
  await routeHistory(page, () => rows);
  // The prompt is held until released, as a runtime that starts cold holds it.
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  await page.route(/\/api\/agent\/seed-pi$/, async route => {
    if (route.request().postDataJSON()?.type === 'prompt') await held;
    return route.fallback();
  });
  await openPi(page);
  await expect(message(page, '收到。')).toBeVisible();
  const earlier = fold(page);
  await expect(earlier).toHaveAttribute('aria-expanded', 'false');
  await promptRows(request, ['u3']);
  await page.getByLabel('消息', { exact: true }).fill('检查配置');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  // The state is the sent message's, under it.
  await expect(message(page, '检查配置').getByRole('status')).toHaveText('正在发送…');
  await page.waitForTimeout(300);
  await expect(earlier).toHaveAttribute('aria-expanded', 'false');
  await expect(message(page, '先读一下清单')).toHaveCount(0);
  release();
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  expect((await said(request, '先读配置。', 'a4')).ok()).toBe(true);
  expect((await emit(request, { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'read', toolKey: key(9), args: { path: 'workspace.yaml' } })).ok()).toBe(true);
  expect((await emit(request, { type: 'tool_execution_end', toolCallId: 'c1', toolName: 'read', toolKey: key(9), isError: false,
    result: { content: [{ type: 'text', text: 'ok' }] } })).ok()).toBe(true);
  await expect(thread(page).locator('details.session-tool')).toHaveCount(1);
  await expect(message(page, '先读配置。')).toBeVisible();
  await expect(fold(page)).toHaveCount(1);
  await expect(earlier).toHaveAttribute('aria-expanded', 'false');

  rows = [...rows, ['u3', user('检查配置')], ['a4', reply('先读配置。')], ['read2', tool(9, 'read', { path: 'workspace.yaml' })],
    ['a5', reply('流式回答完成')]];
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi', entryId: 'a5' } })).ok()).toBe(true);
  await expect(page.locator('.session-state [role=status]')).toHaveText('空闲');
  await expect(fold(page)).toHaveCount(2);
  const latest = fold(page).last();
  await expect(latest).toHaveAttribute('aria-expanded', 'false');
  await expect(latest).toHaveAccessibleName(/^过程详情：\s*1 条消息 · 1 次工具调用$/);
  await expect(message(page, '先读配置。')).toHaveCount(0);
  await expect(message(page, '流式回答完成')).toBeVisible();
});

test('a turn that stopped on a call folds under its last reply, the call shown under it, read back and after a reload', async ({ page }, info) => {
  await turnOnCall(page, info.outputPath('turn-on-call-desktop.png'));
});

test('a stopped turn keeps its process open', async ({ page, request }) => {
  let rows: Row[] = [['u0', user('历史提问')], ['a0', reply('Pi 历史回答')]];
  await routeHistory(page, () => rows);
  await promptRows(request, ['u1']);
  await openPi(page);
  await page.getByLabel('消息', { exact: true }).fill('检查配置');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state [role=status]')).toHaveText('运行中');
  expect((await said(request, '先读配置。', 'a1')).ok()).toBe(true);
  expect((await said(request, '已读到一半', 'a2')).ok()).toBe(true);
  rows = [...rows, ['u1', user('检查配置')], ['a1', reply('先读配置。')], ['read', tool(9, 'read', { path: 'workspace.yaml' })],
    ['a2', reply('已读到一半')]];
  await page.getByRole('button', { name: '停止', exact: true }).click();
  await expect(page.locator('.session-state [role=status]')).toHaveText('已暂停');
  // Read back: the stored tool call is in place and the turn's messages are not repeated.
  await expect(thread(page).locator('details.session-tool')).toHaveCount(1);
  await expect(message(page, '已读到一半')).toHaveCount(1);
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(message(page, '先读配置。')).toHaveCount(1);
  await expect(message(page, '先读配置。')).toBeVisible();
});

test('a tool call is one line without a box, and blocks sit 16px apart with the head 4px over its turn', async ({ page }) => {
  await routeHistory(page, () => finished);
  await openPi(page);
  await fold(page).click();
  const card = thread(page).locator('details.session-tool:not([data-inline])').first();
  const summary = card.locator('summary');
  // No frame, fill or band behind the line.
  const look = () => card.evaluate(node => ({
    border: getComputedStyle(node).borderTopWidth, fill: getComputedStyle(node).backgroundColor,
    band: getComputedStyle(node.querySelector('summary')!).backgroundColor,
  }));
  const plain = { border: '0px', fill: 'rgba(0, 0, 0, 0)', band: 'rgba(0, 0, 0, 0)' };
  expect(await look()).toEqual(plain);
  expect((await box(summary)).height).toBeLessThanOrEqual(32);
  // Tool rows start where the reply text starts: the column's edge (no avatar).
  const [reply, cardBox] = await Promise.all([box(message(page, '先读一下清单').locator('.session-message-body')), box(card)]);
  expect(Math.abs(cardBox.x - reply.x)).toBeLessThanOrEqual(1);

  const gap = async (upper: Locator, lower: Locator) => {
    const [a, b] = await Promise.all([box(upper), box(lower)]);
    return Math.round(b.y - (a.y + a.height));
  };
  // pi-web: every block 16px under the one before it, a new turn too; the head (D23-L1: once per turn) 4px over the
  // reply it heads — after the fold line and the open process, right over the answer (owner 2026-12-03).
  expect(await gap(message(page, '三项通过'), message(page, '好的'))).toBe(16);
  const heads = thread(page).locator('.session-turn-head');
  expect(await gap(message(page, '核对首期验收清单'), fold(page))).toBe(16);
  expect(await gap(thread(page).locator('details.session-tool').last(), heads.first())).toBe(16);
  expect(await gap(heads.first(), message(page, '三项通过'))).toBe(4);
  // Folded, the head follows the fold line.
  await fold(page).click();
  expect(await gap(fold(page), heads.first())).toBe(16);
  await fold(page).click();
  expect(await gap(message(page, '好的'), heads.last())).toBe(16);
  expect(await gap(heads.last(), message(page, '收到。'))).toBe(4);

  // As plain in dark.
  await chooseTheme(page, '深色');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  expect(await look()).toEqual(plain);
});

test('an idle session with two background tasks shows 空闲 and 后台 2', async ({ page, request }) => {
  await emitTo(request, 'seed-claude', { type: 'agent_start' });
  // Nothing in the background: the state alone, no 后台.
  await openPi(page);
  await expect(message(page, 'Pi 历史回答')).toBeVisible();
  await expect.poll(() => meta(page)).toEqual({ state: '空闲', background: [] });

  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ }).click();
  const state = page.locator('.session-meta .session-state');
  await expect(state).toHaveText('运行中');
  await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain('seed-claude');
  const task = (taskId: string, kind: string, label: string) => ({ taskId, kind, label, status: 'running', startedAt: Date.now() - 5_000 });
  for (const item of [task('lane-a', 'agent', '核对 R3 lane A 的交接'), task('build', 'bash', 'npm run build')]) {
    expect((await request.post('/__fixture/background', { data: { id: 'seed-claude', task: item } })).ok()).toBe(true);
  }
  // Running: the state word without a number, the work counted apart.
  await expect.poll(() => meta(page)).toEqual({ state: '运行中', background: ['后台 2'] });

  // The turn ends; its background work runs on.
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude' } })).ok()).toBe(true);
  await expect.poll(() => meta(page)).toEqual({ state: '空闲', background: ['后台 2'] });
  await expect(state).toHaveText('空闲');
  await expect(state.locator('button')).toHaveCount(0);
  const background = page.getByRole('button', { name: '后台：2 个子 Agent 或任务在运行', exact: true });
  await expect(background).toBeVisible();
  await background.click();
  await expect(page.getByRole('list', { name: '运行中的子 Agent 和任务' }).getByRole('listitem')).toHaveCount(2);
});

test('a timer waits in the 后台 list with its next time', async ({ page, request }) => {
  await emitTo(request, 'seed-claude', { type: 'agent_start' });
  await openPi(page);
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ }).click();
  await expect(page.locator('.session-meta .session-state')).toHaveText('运行中');
  await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain('seed-claude');
  // Far enough ahead to be another day: the date shows.
  const next = new Date(Date.now() + 3 * 86_400_000);
  const at = await page.evaluate(ms => {
    const date = new Date(ms), two = (n: number) => String(n).padStart(2, '0');
    return `${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
  }, next.getTime());
  const timer = { taskId: 'cron-1', kind: 'cron', label: '看一下发布结果', status: 'running', startedAt: Date.now(), nextAt: next.getTime() };
  const report = async (task: object) => expect((await request.post('/__fixture/background', { data: { id: 'seed-claude', task } })).ok()).toBe(true);
  await report(timer);
  await report({ taskId: 'lane-a', kind: 'agent', label: '核对交接', status: 'running', startedAt: Date.now() - 5_000 });
  await expect(runningButton(page)).toHaveText('后台 2');
  const list = await runningList(page);
  const row = list.getByRole('listitem').last();
  await expect(row.locator('.session-running-kind')).toHaveText('定时');
  await expect(row.locator('.session-running-name')).toHaveText('看一下发布结果');
  await expect(row.locator('.session-running-state')).toHaveText('等待中');
  await expect(row.locator('.session-running-time')).toHaveText(new RegExp(`^下次 (?:\\d{4}-)?${at}$`));
  await expect(row.locator('.session-running-state')).toHaveCSS('animation-name', 'none');
  await expect(list.getByRole('listitem').first().locator('.session-running-state')).not.toHaveCSS('animation-name', 'none');
  // It has no detail to open.
  await expect(row.getByRole('button')).toBeDisabled();

  await report({ ...timer, status: 'completed' });
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(runningButton(page)).toHaveText('后台 1');
});

test('the 后台 button lists the running sub-agents with their time and opens their card; it counts them apart from the state', async ({ page, request }) => {
  await openPi(page);
  await expect(message(page, 'Pi 历史回答')).toBeVisible();
  // Nothing running: the state alone, no 后台 button.
  const state = page.locator('.session-meta .session-state');
  const toggle = runningButton(page);
  await expect(state).toHaveText('空闲');
  await expect(toggle).toHaveCount(0);
  await page.getByLabel('消息', { exact: true }).fill('并行核对');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state).toHaveText('运行中');
  await expect(toggle).toHaveCount(0);
  const identity = (n: number) => ({ toolCallId: `agent-${n}`, toolName: 'Agent', toolKey: key(20 + n) });
  const running = { status: 'running', toolCount: 0, tools: [] };
  for (const n of [1, 2]) {
    expect((await emit(request, { type: 'tool_execution_start', ...identity(n), args: { description: `核对第 ${n} 部分`, run_in_background: true } })).ok()).toBe(true);
    expect((await emit(request, { type: 'subagent_update', ...identity(n), agent: running })).ok()).toBe(true);
  }
  // The state word stays bare, in its colour; the 后台 button counts them; their list is not laid out above the composer.
  await expect.poll(() => meta(page)).toEqual({ state: '运行中', background: ['后台 2'] });
  await expect(state).toHaveAttribute('data-tone', 'running');
  await expect(toggle).toHaveAccessibleName('后台：2 个子 Agent 或任务在运行');
  // The state has its tone's colours; the 后台 button the neutral pill's, not the session's tone, hovered too.
  const look = () => page.locator('.session-meta').evaluate(row => {
    const probe = (tone?: string) => {
      const word = document.createElement('span');
      word.className = 'session-state';
      if (tone) word.dataset.tone = tone;
      row.append(word);
      return word;
    };
    const colours = (node: Element) => [getComputedStyle(node).backgroundColor, getComputedStyle(node).color];
    const [toned, neutral] = [probe('running'), probe()];
    const shown = {
      state: colours(row.querySelector('.session-state')!), background: colours(row.querySelector('.session-background')!),
      toned: colours(toned), neutral: colours(neutral),
    };
    toned.remove();
    neutral.remove();
    return shown;
  });
  const probes = await look();
  expect(probes.neutral).not.toEqual(probes.toned);
  const want = { state: probes.toned, background: probes.neutral };
  await expect.poll(async () => { const { state, background } = await look(); return { state, background }; }).toEqual(want);
  await toggle.hover();
  await expect.poll(async () => { const { state, background } = await look(); return { state, background }; }).toEqual(want);
  await page.mouse.move(1, 1);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('list', { name: '运行中的子 Agent 和任务' })).toHaveCount(0);
  await expect(page.locator('.session-notices .session-running')).toHaveCount(0);

  // Pressed, the popover opens over the button with the list as it was.
  await toggle.click();
  const list = page.getByRole('list', { name: '运行中的子 Agent 和任务' });
  const items = list.getByRole('button');
  await expect(items).toHaveCount(2);
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  expect((await box(list)).y + (await box(list)).height).toBeLessThanOrEqual((await box(toggle)).y);
  await expect(items.first()).toContainText('核对第 1 部分');
  await expect(items.first()).toContainText('运行中');
  const time = items.first().locator('.session-running-time');
  await expect(time).toHaveText(/^\d+ 秒$/);
  const first = await time.textContent();
  await expect(time).not.toHaveText(first!, { timeout: 3_000 });
  // A press outside closes it; so does Esc, the focus back on the button; the keyboard opens it again.
  await page.mouse.click(5, 5);
  await expect(list).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(items).toHaveCount(2);
  await items.first().focus();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(toggle).toBeFocused();
  await page.keyboard.press(' ');
  await expect(items).toHaveCount(2);

  // A row opens its card and closes the popover.
  await items.nth(1).click();
  await expect(list).toHaveCount(0);
  const card = thread(page).locator(`details[data-tool-key="${key(22)}"]`);
  await expect(card).toHaveAttribute('open', '');
  await expect(card.locator('summary')).toBeFocused();

  // Open, it follows the runs as they end and start.
  await toggle.click();
  expect((await emit(request, { type: 'subagent_update', ...identity(1), agent: { ...running, status: 'completed', result: '第 1 部分无误。' } })).ok()).toBe(true);
  await expect(items).toHaveCount(1);
  await expect.poll(() => meta(page)).toEqual({ state: '运行中', background: ['后台 1'] });
  await expect(thread(page).locator(`details[data-tool-key="${key(21)}"] .session-tool-status`)).toHaveText('已完成');
  for (const n of [3, 4, 5, 6, 7, 8]) {
    expect((await emit(request, { type: 'tool_execution_start', ...identity(n), args: { description: `核对第 ${n} 部分` } })).ok()).toBe(true);
    expect((await emit(request, { type: 'subagent_update', ...identity(n), agent: running })).ok()).toBe(true);
  }
  await expect(items).toHaveCount(7);
  await expect.poll(() => meta(page)).toEqual({ state: '运行中', background: ['后台 7'] });

  // All ended: the button goes with its open popover, and the focus it had goes to the composer.
  await expect(toggle).toBeFocused();
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect.poll(() => meta(page)).toEqual({ state: '空闲', background: [] });
  await expect(page.locator('.session-running-popover')).toHaveCount(0);
  await expect(page.getByLabel('消息', { exact: true })).toBeFocused();
});

for (const [id, detail] of [['seed-claude', true], ['seed-pi', false]] as const) {
  test(`${id}: running sub-agents of an answered turn fold with its calls, the running list shows each card in the fold`, async ({ page, request }) => {
    await runningSubagentsFold(page, request, id, detail);
  });
}

test('background work lists as a task with its reported start; after a reload the replayed start still counts from then', async ({ page, request }) => {
  await openPi(page);
  await page.getByLabel('消息', { exact: true }).fill('构建一下');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state [role=status]')).toHaveText('运行中');
  const bash = { toolCallId: 'bash-1', toolName: 'Bash', toolKey: key(40) };
  const startedAt = Date.now() - 65_000;
  expect((await emit(request, { type: 'tool_execution_start', ...bash, args: { command: 'npm run build', run_in_background: true } })).ok()).toBe(true);
  expect((await emit(request, { type: 'tool_execution_end', ...bash, isError: false, result: { content: [{ type: 'text', text: 'started' }] } })).ok()).toBe(true);
  const task = { type: 'background_task', taskId: 'build', kind: 'bash', label: 'npm run build', status: 'running', startedAt, toolKey: bash.toolKey };
  expect((await emit(request, task)).ok()).toBe(true);
  const list = await runningList(page);
  const item = list.getByRole('button');
  await expect(item).toHaveCount(1);
  await expect(item).toContainText('任务');
  await expect(item).toContainText('npm run build');
  await expect(item.locator('.session-running-time')).toHaveText(/^1 分 \d+ 秒$/);
  // The turn ends; its background work runs on and stays listed.
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(page.locator('.session-state [role=status]')).toHaveText('空闲');
  await expect(item).toHaveCount(1);

  // A reload watches again: the workstation replays the running task, and the time still counts from its start.
  await page.reload();
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  await page.getByLabel('消息', { exact: true }).fill('再看看');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state [role=status]')).toHaveText('运行中');
  expect((await emit(request, task)).ok()).toBe(true);
  await runningList(page);
  await expect(item.locator('.session-running-time')).toHaveText(/^1 分 \d+ 秒$/);
  expect((await emit(request, { ...task, status: 'completed' })).ok()).toBe(true);
  await expect(runningCount(page)).toHaveCount(0);
});

// On a 普通屏, the design's values through ./screens.ts (it shows them at 13/12).
test.describe(`on a ${screens[0].name}`, () => {
  const [screen] = screens;
  test.use({ deviceScaleFactor: screen.deviceScaleFactor });
  test('a turn\'s head shows its model and a reply by another model names it where it switched; without one only the harness', async ({ page }) => {
    await routeHistory(page, () => [
      ['u1', user('第一问', 0)],
      ['a1', { role: 'assistant', content: 'glm 的回答', model: 'glm-5.3', provider: 'zai', timestamp: at(5) }],
      ['u2', user('换模型', 10)],
      ['a2', { role: 'assistant', content: '先看一下', model: 'kimi-k2', provider: 'moonshot', timestamp: at(11) }],
      ['t', tool(50, 'read', { path: 'a.md' })],
      ['a3', { role: 'assistant', content: 'Sonnet 的回答', model: 'claude-sonnet-4-5-20250929', provider: 'claude', timestamp: at(20) }],
      ['u3', user('旧记录', 30)],
      ['a4', reply('没有模型的回答', 31)],
    ]);
    await openPi(page);
    // D23-L1: each turn has one head, with its first reply's model; a reply by another model names it where it switched.
    const heads = thread(page).locator('.session-turn-head').getByRole('heading');
    await expect(heads).toHaveText(['pi/glm-5.3', 'pi/kimi-k2', 'pi']);
    await expect(heads.first().locator('.session-model-name')).toHaveAttribute('title', 'zai / glm-5.3');
    await expect(message(page, 'Sonnet 的回答').locator('.session-model-switch')).toHaveText('改用 Sonnet 4.5');
    await fold(page).click();
    await expect(message(page, '先看一下').locator('.session-model-switch')).toHaveCount(0);
    await expect(message(page, 'Sonnet 的回答').locator('.session-model-switch')).toHaveText('改用 Sonnet 4.5');
    await expect(message(page, '没有模型的回答').locator('.session-model-switch')).toHaveCount(0);
    const name = await heads.first().locator('.session-model-name').evaluate(node => {
      const style = getComputedStyle(node);
      return [style.fontSize, style.fontWeight];
    });
    // One small line: the model in the head's own 11px (pi-web's model label).
    expect(name).toEqual([fontSize(screen, 11), fontWeight(screen, 400, 11)]);
  });
});

test('a running turn says it is writing a reply, at work, or which call it waits for', async ({ page, request }) => {
  await openPi(page);
  await page.getByLabel('消息', { exact: true }).fill('想一想');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const working = page.locator('.session-working');
  // The fixture streams a reply at once: the line says it writes one.
  await expect(page.locator('[data-streaming]')).toContainText('流式');
  await expect(working).toHaveText('正在回复');
  expect((await emit(request, { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '流式' }] } })).ok()).toBe(true);
  await expect(working).toHaveText('正在处理');
  expect((await emit(request, { type: 'tool_execution_start', toolCallId: 'r', toolName: 'read', toolKey: key(60) })).ok()).toBe(true);
  await expect(working).toContainText('正在用 read');
  await expect(thread(page).locator('details.session-tool[data-state="running"] .session-tool-status')).toHaveText('运行中');
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(working).toHaveCount(0);
});


test('four background sub-agents and the answer: the fold counts the calls alone, the answer under it; ends shown from their notices', async ({ page, request }, info) => {
  test.setTimeout(60_000);
  await backgroundLanes(page, request, process.env.LANES_SHOTS ? name => `${process.env.LANES_SHOTS}/${info.project.name}-${name}.png` : undefined);
});

test('an idle session\'s running background sub-agent is listed again at once when the session is shown again', async ({ page, request }) => {
  test.setTimeout(60_000);
  await backgroundAfterSwitch(page, request);
});
