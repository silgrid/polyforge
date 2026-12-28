import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { runningCount, runningList } from './running-popover.ts';

export type Row = [string, Record<string, unknown>];
const load = (name: string): Row[] => JSON.parse(readFileSync(resolve(`test/fixtures/${name}`), 'utf8')).rows;
export const replay = load('session-quiet-replay.json');
export const hostReplay = load('session-quiet-replay-host.json');
export const kind = (row: Record<string, unknown>) => row.type === 'tool' ? 'tool' : row.role as string;
export const lastRoundOf = (rows: Row[]) => rows.findLastIndex(([, row], index) => kind(row) === 'notice' && kind(rows[index - 1][1]) !== 'notice');
export const lastRound = lastRoundOf(replay);
const noticesAt = (rows: Row[], from: number) => {
  let to = from;
  while (kind(rows[to][1]) === 'notice') to++;
  return to;
};

export const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
export const fold = (page: Page) => thread(page).locator('.session-process:not([data-wake]) > .session-process-toggle');
export const wakeLine = (page: Page) => thread(page).locator('.session-process[data-wake] .session-process-toggle');

export async function routeHistory(page: Page, id: string, rows: () => Row[], hasMore = () => false) {
  await page.route(new RegExp(`/api/sessions/${id}(?:/context)?\\?`), route => route.fulfill({ json: { sessionId: id, context: {
    messages: rows().map(([, row]) => row), entryIds: rows().map(([entry]) => entry), oldestEntryId: rows()[0]?.[0], hasMore: hasMore(),
  } } }));
}

export async function open(page: Page, name: RegExp) {
  await signIn(page);
  if ((page.viewportSize()?.width ?? 1280) < 700) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name }).click();
}

export const emit = async (request: APIRequestContext, id: string, event: object) =>
  expect((await request.post('/__fixture/emit', { data: { id, event } })).ok()).toBe(true);

export async function emitRow(request: APIRequestContext, id: string, row: Record<string, unknown>, n: number, entryId?: string) {
  if (kind(row) === 'tool') {
    const identity = { toolCallId: `call-${n}`, toolName: row.toolName, toolKey: row.toolKey };
    await emit(request, id, { type: 'tool_execution_start', ...identity, args: row.args });
    await emit(request, id, { type: 'tool_execution_end', ...identity, isError: false, result: { content: [{ type: 'text', text: 'ok' }] } });
  } else await emit(request, id, { type: 'message_end', message: { ...row, ...(entryId ? { entryId } : {}) } });
}

export async function order(page: Page) {
  return thread(page).locator('.session-tools').evaluate(root =>
    [...root.querySelectorAll('.session-turn-head, article.session-message, details.session-tool, .session-notice-row, .session-process-toggle, .session-working')]
      .map(node => node.matches('.session-turn-head') ? 'head' : node.matches('.session-process-toggle') ? node.closest('[data-wake]') ? 'wake' : 'fold'
        : node.matches('.session-working') ? 'working' : node.matches('details') ? 'tool' : node.matches('.session-notice-row') ? 'notice'
        : node.getAttribute('data-role') === 'user' ? 'user' : `say:${/回复 \d+/.exec(node.textContent ?? '')?.[0] ?? ''}`));
}

export const shownReplies = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 23, 24, 25, 27, 28, 29, 30, 31]
  .map(n => `say:回复 ${n}`);
export const endedOrder = ['user', 'fold', 'head', ...shownReplies, 'say:回复 33'];
export const endedLabel = /^过程详情：\s*已唤醒 27 次 · 5 条消息 · 123 次工具调用 · 耗时 37 分 53 秒$/;
const read = (rows: Row[]) => rows.flatMap(([, row]) => kind(row) === 'tool' ? ['tool'] : kind(row) === 'notice'
  ? row.source === 'wake' ? [] : ['notice'] : [`say:${(row.content as { text: string }[])[0].text}`]);
const said = (rows: Row[]) => read(rows.slice(lastRoundOf(rows), -1)).findLast(item => item.startsWith('say:'))!;
export const wakeOrder = (rows: Row[]) => ['user', 'fold', 'head', ...shownReplies, 'wake', said(rows)];
export const openedWakeOrder = (rows: Row[]) => ['user', 'fold', 'head', ...shownReplies, 'wake', ...read(rows.slice(lastRoundOf(rows), -1))];
export const lastRoundRows = (rows: Row[]) => read(rows.slice(lastRoundOf(rows), -1));
export const runningOrder = (rows: Row[]) => ['user', 'fold', 'head', ...shownReplies, ...lastRoundRows(rows), 'working'];
export const wakeLabel = /^过程详情：\s*lane 74 等 2 项 · 已完成 · 13 次工具调用$/;
export const runningLabel = /^过程详情：\s*已唤醒 26 次 · 4 条消息 · 110 次工具调用 · 耗时 35 分 38 秒$/;

export async function joinLastRound(page: Page, request: APIRequestContext, turn = replay) {
  const start = noticesAt(turn, lastRoundOf(turn));
  const rows = { now: turn.slice(0, start) };
  await routeHistory(page, 'seed-claude', () => rows.now);
  await emit(request, 'seed-claude', { type: 'agent_start' });
  await open(page, /^Claude 历史/);
  await expect(page.locator('.session-state [role=status]')).toHaveText('运行中');
  await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain('seed-claude');
  for (const [n, [entryId, row]] of turn.slice(start, -1).entries()) await emitRow(request, 'seed-claude', row, n, entryId);
  return rows;
}

export async function endTurn(page: Page, request: APIRequestContext, rows: { now: Row[] }, turn = replay) {
  rows.now = turn;
  const [entryId, last] = turn.at(-1)!;
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude', reply: { ...last, entryId } } })).ok()).toBe(true);
  await expect(page.locator('.session-state [role=status]')).toHaveText('空闲');
}

const agentKey = (n: number) => `00000000-0000-4000-8000-${String(370 + n).padStart(12, '0')}`;
const say = (role: 'user' | 'assistant', text: string) => ({ role, content: [{ type: 'text', text }] });

export async function runningSubagentsFold(page: Page, request: APIRequestContext, id: 'seed-claude' | 'seed-pi', detail: boolean) {
  const name = id === 'seed-claude' ? /^Claude 历史/ : /^Pi 历史/;
  const ask = say('user', '分三处并行核对');
  const plan = say('assistant', '拆成三份，各交一个子 Agent。');
  const answer = say('assistant', '三个子 Agent 已在后台核对，完成后汇报。');
  const rows = { now: [['u1', ask]] as Row[] };
  await routeHistory(page, id, () => rows.now);
  await emit(request, id, { type: 'agent_start' });
  await open(page, name);
  await expect(page.locator('.session-state [role=status]')).toHaveText('运行中');
  await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain(id);

  await emit(request, id, { type: 'message_end', message: { ...plan, entryId: 'a1' } });
  const agent = (n: number, status: string, more = {}) =>
    ({ status, toolCount: 0, tools: [], background: true, agentId: `agent-${n}`, startedAt: Date.now() - 5_000, ...more });
  const args = (n: number) => ({ description: `核对第 ${n} 部分`, prompt: `Check part ${n}.`, run_in_background: true });
  const task = (n: number, status: string) => ({ taskId: `agent-${n}`, kind: 'agent', label: `核对第 ${n} 部分`, status,
    startedAt: Date.now() - 5_000, toolKey: agentKey(n), ...(detail ? { detail: 'transcript' } : {}) });
  const identity = (n: number) => ({ toolCallId: `agent-call-${n}`, toolName: 'Agent', toolKey: agentKey(n) });
  for (const n of [1, 2, 3]) {
    await emit(request, id, { type: 'tool_execution_start', ...identity(n), args: args(n) });
    await emit(request, id, { type: 'subagent_update', ...identity(n), agent: agent(n, 'running') });
    await emit(request, id, { type: 'tool_execution_end', ...identity(n), isError: false,
      result: { content: [{ type: 'text', text: `Async agent launched successfully.\nagentId: agent-${n}` }] } });
    expect((await request.post('/__fixture/background', { data: { id, task: task(n, 'running') } })).ok()).toBe(true);
  }
  const saved = (n: number): Row => [`agent-${n}`, { type: 'tool', toolKey: agentKey(n), toolName: 'Agent', args: args(n), ended: true,
    isError: false, output: 'Async agent launched successfully.', agent: agent(n, 'running') }];
  rows.now = [['u1', ask], ['a1', plan], saved(1), saved(2), saved(3), ['a2', answer]];
  expect((await request.post('/__fixture/release', { data: { id, reply: { ...answer, entryId: 'a2' } } })).ok()).toBe(true);
  await expect(page.locator('.session-state [role=status]')).toHaveText('空闲');

  const items = (await runningList(page)).getByRole('listitem');
  await expect(items).toHaveText([/核对第 1 部分/, /核对第 2 部分/, /核对第 3 部分/]);
  await expect(thread(page).getByRole('article').filter({ hasText: '三个子 Agent 已在后台核对' })).toBeVisible();
  await expect(fold(page)).toHaveCount(1);
  await expect(fold(page)).toHaveAccessibleName(/^过程详情：\s*1 条消息 · 3 次工具调用$/);
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(thread(page).getByRole('region', { name: '子 Agent' })).toHaveCount(0);
  await expect(thread(page).locator('details.session-tool')).toHaveCount(0);

  await items.nth(1).getByRole('button').click();
  if (detail) {
    const panel = page.getByRole('dialog', { name: '子 Agent 详情' });
    await expect(panel.getByRole('heading', { level: 2 })).toHaveText('核对第 2 部分');
    await panel.getByRole('button', { name: '定位' }).click();
  }
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'true');
  const body = thread(page).locator('.session-process-body');
  const card = body.locator(`details[data-tool-key="${agentKey(2)}"]`);
  await expect(card).toHaveAttribute('open', '');
  await expect(card.locator('summary')).toBeFocused();
  await expect(card.locator('.session-tool-status')).toHaveText('运行中');
  await expect(body.getByRole('region', { name: '子 Agent' }).locator('details')).toHaveCount(3);
  await expect(thread(page).locator('.session-tools > .session-tool-group')).toHaveCount(0);

  for (const n of [1, 2, 3]) {
    await emit(request, id, { type: 'subagent_update', ...identity(n), agent: agent(n, 'completed', { result: `第 ${n} 部分无误。` }) });
    expect((await request.post('/__fixture/background', { data: { id, task: task(n, 'completed') } })).ok()).toBe(true);
  }
  await expect(runningCount(page)).toHaveCount(0);
  await expect(body.locator('details.session-tool .session-tool-status')).toHaveText(['已完成', '已完成', '已完成']);
  await expect(thread(page).locator('.session-tools > .session-tool-group')).toHaveCount(0);
}

export async function backgroundLanes(page: Page, request: APIRequestContext, shot?: (name: string) => string) {
  const ask = say('user', '派出四条 lane');
  const answer = say('assistant', '四条 lane 已在后台跑，完成后汇报。');
  const rows = { now: [['u1', ask]] as Row[] };
  await routeHistory(page, 'seed-claude', () => rows.now);
  await emit(request, 'seed-claude', { type: 'agent_start' });
  await open(page, /^Claude 历史/);
  await expect(page.locator('.session-state [role=status]')).toHaveText('运行中');
  await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain('seed-claude');
  const lanes = [1, 2, 3, 4];
  const agent = (n: number, status: string) => ({ status, toolCount: 0, tools: [], background: true, agentId: `lane-${n}` });
  const args = (n: number) => ({ description: `R2 lane ${n}`, prompt: `Run lane ${n}.`, run_in_background: true });
  const identity = (n: number) => ({ toolCallId: `lane-call-${n}`, toolName: 'Agent', toolKey: agentKey(10 + n) });
  for (const n of lanes) {
    await emit(request, 'seed-claude', { type: 'tool_execution_start', ...identity(n), args: args(n) });
    await emit(request, 'seed-claude', { type: 'subagent_update', ...identity(n), agent: agent(n, 'running') });
    await emit(request, 'seed-claude', { type: 'tool_execution_end', ...identity(n), isError: false,
      result: { content: [{ type: 'text', text: `Async agent launched successfully.\nagentId: lane-${n}` }] } });
  }
  const saved = (n: number): Row => [`lane-${n}`, { type: 'tool', toolKey: agentKey(10 + n), toolName: 'Agent', args: args(n), ended: true,
    isError: false, output: 'Async agent launched successfully.', agent: agent(n, 'running') }];
  rows.now = [['u1', ask], ...lanes.map(saved), ['a1', answer]];
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude', reply: { ...answer, entryId: 'a1' } } })).ok()).toBe(true);
  await expect(page.locator('.session-state [role=status]')).toHaveText('空闲');

  const reply = thread(page).getByRole('article').filter({ hasText: answer.content[0].text });
  const folded = async (pass: string) => {
    await expect(fold(page), pass).toHaveAccessibleName(/^过程详情：\s*4 次工具调用$/);
    await expect(fold(page), pass).toHaveAttribute('aria-expanded', 'false');
    await expect(reply, pass).toBeVisible();
    await expect(thread(page).locator('.session-process-body'), pass).toHaveCount(0);
  };
  await folded('live');
  if (shot) await thread(page).screenshot({ path: shot('lanes-folded') });
  await fold(page).click();
  const cards = thread(page).locator('.session-process-body details.session-tool[data-kind="agent"]');
  await expect(cards.locator('.session-tool-label')).toHaveText(lanes.map(n => `R2 lane ${n}`));
  await expect(thread(page).locator('.session-process-body').getByRole('article').filter({ hasText: answer.content[0].text })).toHaveCount(0);
  await page.reload();
  await expect(thread(page).getByRole('article').filter({ hasText: '派出四条 lane' })).toBeVisible();
  await folded('read back');

  const notice = (n: number): Row => [`n${n}`, { role: 'notice', source: 'subagent',
    content: [{ type: 'text', text: `Background agent \`lane-${n}\` completed: R2 lane ${n}` }] }];
  const woke = say('assistant', '四条 lane 都完成了。');
  rows.now = [['u1', ask], ...lanes.map(saved), ['a1', answer], ...lanes.map(notice), ['a1b', woke]];
  await page.reload();
  await expect(thread(page).getByRole('article').filter({ hasText: woke.content[0].text })).toBeVisible();
  await fold(page).click();
  await expect(cards.locator('.session-tool-status')).toHaveText(lanes.map(() => '已完成'));
  if (shot) await thread(page).screenshot({ path: shot('lanes-ended') });

  const next = say('user', '还有别的吗');
  const done = say('assistant', '没有了。');
  rows.now = [['u2', next], ['a2', done]];
  await emit(request, 'seed-claude', { type: 'agent_start' });
  await page.reload();
  await expect(thread(page).getByRole('article').filter({ hasText: done.content[0].text })).toBeVisible();
  await expect(page.locator('.session-state [role=status]')).toHaveText('运行中');
  await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain('seed-claude');
  await emit(request, 'seed-claude', { type: 'subagent_update', ...identity(1), agent: agent(1, 'running') });
  rows.now = [['u2', next], ['a2', done], ['a3', say('assistant', '确认没有了。')]];
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude', reply: { ...say('assistant', '确认没有了。'), entryId: 'a3' } } })).ok()).toBe(true);
  await expect(page.locator('.session-state [role=status]')).toHaveText('空闲');
  await expect(thread(page).locator('details.session-tool')).toHaveCount(0);
  await expect(fold(page)).toHaveAccessibleName(/^过程详情：\s*1 条消息$/);
}

export async function thinkingTurn(page: Page, request: APIRequestContext, id: 'seed-claude' | 'seed-pi', shown = true) {
  const name = id === 'seed-claude' ? /^Claude 历史/ : /^Pi 历史/;
  const ask = say('user', '核对清单第三项');
  const rows = { now: [['u1', ask]] as Row[] };
  await routeHistory(page, id, () => rows.now);
  await emit(request, id, { type: 'agent_start' });
  await open(page, name);
  await expect(page.locator('.session-state [role=status]')).toHaveText('运行中');
  await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain(id);
  const update = (assistantMessageEvent: object) => emit(request, id, { type: 'message_update', assistantMessageEvent });
  const at = Date.now();
  const thinking = (text: string, durationMs?: number) => ({ type: 'thinking', thinking: text, ...(durationMs ? { durationMs } : {}) });
  const folds = thread(page).locator('.session-thinking');
  const toggles = folds.locator('.session-thinking-toggle');

  await emit(request, id, { type: 'message_start', message: { role: 'assistant', content: [], timestamp: at } });
  await update({ type: 'thinking_start', contentIndex: 0 });
  await update({ type: 'thinking_delta', contentIndex: 0, delta: '先看清单，' });
  if (shown) {
    await expect(toggles).toHaveCount(1);
    await expect(toggles).toHaveAttribute('aria-expanded', 'false');
    await expect(folds.locator('.session-thinking-body')).toHaveCount(0);
    await expect(toggles).toHaveAccessibleName(/^思考过程：\s*先看清单，$/);
    await toggles.click();
    await expect(toggles).toHaveAttribute('aria-expanded', 'true');
    await expect(folds.locator('.session-thinking-body')).toHaveText('先看清单，');
    await update({ type: 'thinking_delta', contentIndex: 0, delta: '再核对第三项。' });
    await expect(folds.locator('.session-thinking-body')).toHaveText('先看清单，再核对第三项。');
    await toggles.click();
    await expect(toggles).toHaveAttribute('aria-expanded', 'false');
  } else {
    await update({ type: 'thinking_delta', contentIndex: 0, delta: '再核对第三项。' });
    await expect(thread(page).locator('.session-working')).toContainText('思考中');
    await expect(folds).toHaveCount(0);
  }
  await update({ type: 'thinking_end', contentIndex: 0 });
  await update({ type: 'text_delta', contentIndex: 1, delta: '先读清单。' });
  await expect(thread(page).getByRole('article').filter({ hasText: '先读清单。' })).toBeVisible();
  if (shown) await expect(toggles).toHaveAttribute('aria-expanded', 'false');
  const first = { role: 'assistant', content: [thinking('先看清单，再核对第三项。', 2400), say('assistant', '先读清单。').content[0]], timestamp: at,
    entryId: 'a1' };
  await emit(request, id, { type: 'message_end', message: first });
  if (shown) {
    await expect(toggles).toHaveAttribute('aria-expanded', 'false');
    await expect(toggles).toHaveAccessibleName(/^思考过程：\s*先看清单，再核对第三项。\s*，已思考 2 秒$/);
  }
  const quiet = { role: 'assistant', content: [thinking('要读 checklist.md。')], timestamp: at + 1, entryId: 'a2' };
  await emit(request, id, { type: 'message_end', message: quiet });
  const read = { toolCallId: 'think-read', toolName: 'read', toolKey: '00000000-0000-4000-8000-000000000369' };
  await emit(request, id, { type: 'tool_execution_start', ...read, args: { path: 'checklist.md' } });
  await emit(request, id, { type: 'tool_execution_end', ...read, isError: false, result: { content: [{ type: 'text', text: 'ok' }] } });
  const answer = { role: 'assistant', content: [thinking('第三项缺签字。', 1000), say('assistant', '第三项缺少签字。').content[0]], timestamp: at + 2,
    entryId: 'a3' };
  rows.now = [['u1', ask], ['a1', first], ['a2', quiet],
    ['read', { type: 'tool', toolKey: read.toolKey, toolName: 'read', args: { path: 'checklist.md' }, ended: true, isError: false, output: 'ok' }],
    ['a3', answer]];
  expect((await request.post('/__fixture/release', { data: { id, reply: answer } })).ok()).toBe(true);
  await expect(page.locator('.session-state [role=status]')).toHaveText('空闲');

  for (const pass of ['live', 'reload']) {
    if (pass === 'reload') {
      await page.reload();
      if ((page.viewportSize()?.width ?? 1280) < 700) await page.getByRole('button', { name: '会话导航', exact: true }).click();
      await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name }).click();
    }
    await expect(fold(page), pass).toHaveAccessibleName(/^过程详情：\s*1 条消息 · 1 次工具调用$/);
    const final = thread(page).getByRole('article').filter({ hasText: '第三项缺少签字。' });
    await expect(final, pass).toBeVisible();
    await expect(folds, pass).toHaveCount(0);
    if (!shown) continue;
    await fold(page).click();
    const inFold = thread(page).locator('.session-process-body .session-thinking-toggle');
    await expect(inFold, pass).toHaveText(['思考过程：先看清单，再核对第三项。，已思考 2 秒', '思考过程：要读 checklist.md。',
      '思考过程：第三项缺签字。，已思考 1 秒']);
    await expect(thread(page).locator('.session-process-body .session-call details.session-tool'), pass).toHaveCount(1);
    await inFold.last().click();
    await expect(thread(page).locator('.session-process-body .session-thinking-body'), pass).toHaveText('第三项缺签字。');
  }
}

export async function copyClearOfText(page: Page) {
  const long = '截至 10:17Z，rc.2 共 55 张票：已合入 25 张，部分合入 4 张，开发中 24 张。关键路径还是状态与数据模型那一张，还在开发，没交接，其余几张都在等门禁台的批次。';
  const rows: Row[] = [['u1', say('user', '现在进度如何')], ['a1', say('assistant', long)],
    ['t1', { type: 'tool', toolKey: '00000000-0000-4000-8000-000000000385', toolName: 'read', args: { path: 'wave-plan.md' }, ended: true, isError: false, output: 'ok' }],
    ['a2', say('assistant', '就这些。')]];
  await routeHistory(page, 'seed-pi', () => rows);
  await open(page, /^Pi 历史/);
  await expect(thread(page).getByText('就这些。')).toBeVisible();
  await fold(page).click();
  const reply = thread(page).locator('article.session-message[data-intermediate]').filter({ hasText: '截至 10:17Z' });
  const copy = reply.getByRole('button', { name: '复制', exact: true });
  if ((page.viewportSize()?.width ?? 1280) < 700) await reply.locator('.session-message-body').tap({ position: { x: 20, y: 8 } });
  else await reply.hover();
  await expect(copy).toHaveCSS('opacity', '1');
  const overlap = await reply.evaluate(node => {
    const text = node.querySelector('.session-message-body p')!.firstChild!;
    const range = document.createRange();
    range.selectNodeContents(text);
    const line = range.getClientRects()[0];
    const button = node.querySelector('.session-message-actions button')!.getBoundingClientRect();
    return { lines: range.getClientRects().length,
      overlaps: button.left < line.right && line.left < button.right && button.top < line.bottom && line.top < button.bottom };
  });
  expect(overlap.lines).toBeGreaterThan(1);
  expect(overlap.overlaps).toBe(false);
  await copy.focus();
  await expect(copy).toBeFocused();
  await expect(copy).toHaveAccessibleName('复制');
}

export async function subagentWaiting(page: Page, request: APIRequestContext) {
  await emit(request, 'seed-claude', { type: 'agent_start' });
  await open(page, /^Claude 历史/);
  await expect(page.locator('.session-state [role=status]')).toHaveText('运行中');
  await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain('seed-claude');
  const seed = (task: object) => request.post('/__fixture/background', { data: { id: 'seed-claude', task: { taskId: 'wait-agent', kind: 'agent',
    label: '跑门禁', startedAt: Date.now() - 60_000, detail: 'transcript', ...task },
    transcript: { subagentType: 'general-purpose', messages: [{ role: 'user', content: 'Run the gates.' }] } } });
  const command = (taskId: string, label: string, status: string) => ({ taskId, label, startedAt: Date.now() - 30_000, status });
  expect((await seed({ status: 'running' })).ok()).toBe(true);
  const items = (await runningList(page)).getByRole('listitem');
  await expect(items).toHaveCount(1);
  await expect(items.first().locator('.session-running-state')).toHaveText('运行中');
  expect((await seed({ status: 'running', waiting: { since: Date.now() - 5_000,
    tasks: [command('wait-g2', '跑 G2', 'running'), command('wait-g3', 'run-g.sh G3', 'running')] } })).ok()).toBe(true);
  await expect(items.first()).toHaveAttribute('data-waiting', '');
  await expect(items.first().locator('.session-running-state')).toHaveText('· 等待后台任务（2）');
  await expect(items.first().locator('.session-running-time')).toHaveText(/^\d+ 秒$/);
  await expect(items.first().locator('.session-running-name')).toHaveText('跑门禁');
  await items.first().getByRole('button').click();
  const panel = page.getByRole('dialog', { name: '子 Agent 详情' });
  const waiting = panel.getByRole('region', { name: '等待的后台任务' });
  await expect(waiting.getByRole('heading')).toHaveText(/^等待后台任务（2）· 已等 \d+ 秒$/);
  await expect(waiting.getByRole('listitem')).toHaveCount(2);
  await expect(waiting.locator('.session-running-detail-waiting-label')).toHaveText(['跑 G2', 'run-g.sh G3']);
  await expect(waiting.locator('.session-running-detail-waiting-state')).toHaveText(['运行中', '运行中']);
  await expect(waiting.locator('pre, .session-running-detail-log')).toHaveCount(0);
  expect((await seed({ status: 'running', waiting: { since: Date.now() - 5_000,
    tasks: [command('wait-g2', '跑 G2', 'completed'), command('wait-g3', 'run-g.sh G3', 'running')] } })).ok()).toBe(true);
  await expect(waiting.locator('.session-running-detail-waiting-state')).toHaveText(['已完成', '运行中']);
  await runningList(page);
  await expect(items.first().locator('.session-running-state')).toHaveText('· 等待后台任务（1）');
  expect((await seed({ status: 'running' })).ok()).toBe(true);
  await expect(items.first()).not.toHaveAttribute('data-waiting', '');
  await expect(items.first().locator('.session-running-state')).toHaveText('运行中');
  await expect(waiting).toHaveCount(0);
  expect((await seed({ status: 'completed' })).ok()).toBe(true);
  await expect(runningCount(page)).toHaveCount(0);
  await expect(thread(page).locator('.session-notice-row')).toHaveCount(0);
}

export async function contextColors(page: Page, request: APIRequestContext, shot: (name: string) => string) {
  const colour = (name: string) => page.locator('.session-view').first().evaluate((node, token) => {
    const probe = document.createElement('span');
    probe.style.color = `var(${token})`;
    node.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  }, name);
  const bands = [
    { usage: { usedTokens: 68_600, contextWindow: 272_000 }, level: 'low', token: '--green', name: 'green' },
    { usage: { usedTokens: 190_400, contextWindow: 272_000 }, level: 'mid', token: '--amber', name: 'yellow' },
    { usage: { usedTokens: 260_000, contextWindow: 272_000 }, level: 'high', token: '--red', name: 'red' },
  ];
  const show = async (name: RegExp, first: boolean) => {
    if (first) return open(page, name);
    await page.reload();
    if ((page.viewportSize()?.width ?? 1280) < 700) await page.getByRole('button', { name: '会话导航', exact: true }).click();
    await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name }).click();
  };
  for (const [index, band] of bands.entries()) {
    expect((await request.post('/__fixture/reset', { data: { usage: band.usage, ...(index === 2 ? { clientState: { theme: 'dark' } } : {}) } })).ok()).toBe(true);
    await show(/^Pi 历史/, index === 0);
    if (index === 2) await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    const meter = page.locator('.session-context-meter');
    await expect(meter).toHaveAttribute('data-level', band.level);
    const expected = await colour(band.token);
    await expect(meter.locator('strong')).toHaveCSS('color', expected);
    await meter.screenshot({ path: shot(`context-${band.name}${index === 2 ? '-dark' : ''}`) });
    await meter.click();
    const bar = page.getByRole('dialog', { name: '上下文用量' }).getByRole('meter');
    await expect(bar).toHaveAttribute('data-level', band.level);
    expect(await bar.evaluate(node => getComputedStyle(node).backgroundImage)).toContain(expected);
    await page.keyboard.press('Escape');
  }
  expect((await request.post('/__fixture/reset', { data: { clientState: { theme: 'dark' } } })).ok()).toBe(true);
  await show(/^Claude 历史/, false);
  const meter = page.locator('.session-context-meter');
  await expect(meter.locator('strong')).toHaveText('—');
  await expect(meter).not.toHaveAttribute('data-level');
  await expect(meter.locator('strong')).toHaveCSS('color', await colour('--muted'));
}

export async function backgroundAfterSwitch(page: Page, request: APIRequestContext) {
  await emit(request, 'seed-claude', { type: 'agent_start' });
  await open(page, /^Claude 历史/);
  await expect(page.locator('.session-state [role=status]')).toHaveText('运行中');
  await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain('seed-claude');
  const task = { taskId: 'lane-x', kind: 'agent', label: 'R2 lane X', status: 'running', startedAt: Date.now() - 5_000 };
  expect((await request.post('/__fixture/background', { data: { id: 'seed-claude', task } })).ok()).toBe(true);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude' } })).ok()).toBe(true);
  await expect(page.locator('.session-state [role=status]')).toHaveText('空闲');
  const items = (await runningList(page)).getByRole('listitem');
  await expect(items).toHaveText([/R2 lane X/]);
  const show = async (name: RegExp, answer: string) => {
    if ((page.viewportSize()?.width ?? 1280) < 700) await page.getByRole('button', { name: '会话导航', exact: true }).click();
    await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name }).click();
    await expect(thread(page).getByText(answer, { exact: true })).toBeVisible();
  };
  await show(/^Pi 历史/, 'Pi 历史回答');
  await show(/^Claude 历史/, '流式回答完成');
  await expect(page.locator('.session-state [role=status]')).toHaveText('空闲');
  await runningList(page);
  await expect(items).toHaveText([/R2 lane X/]);
  await page.reload();
  await show(/^Claude 历史/, '流式回答完成');
  await runningList(page);
  await expect(items).toHaveText([/R2 lane X/]);
}
