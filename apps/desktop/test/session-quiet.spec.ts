// carries: packages/ui/src/session/session-turns.ts, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/contract/src/wire/client/wire.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { emit, emitRow, endedLabel, endedOrder, endTurn, fold, hostReplay, joinLastRound, lastRound, open, openedWakeOrder, order, replay,
  lastRoundRows, routeHistory, runningLabel, runningOrder, thread, wakeLabel, wakeLine, wakeOrder } from './session-quiet.ts';
import type { Row } from './session-quiet.ts';

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('woken 27 times, a running turn shows its last wake open; ended, live and read back, desktop and phone, it reads the same', async ({ page, request }) => {
  test.setTimeout(120_000);
  const rows = await joinLastRound(page, request);
  await expect.poll(() => order(page)).toEqual(runningOrder(replay));
  await expect(wakeLine(page)).toHaveCount(0);
  await expect(fold(page)).toHaveAccessibleName(runningLabel);
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'false');
  await fold(page).click();
  await expect.poll(async () => (await order(page)).length).toBe(2 + (lastRound - 1) + 1 + 3 + lastRoundRows(replay).length - 2);
  await fold(page).click();

  await endTurn(page, request, rows);
  for (const pass of ['live', 'reload', 'phone']) {
    if (pass === 'reload') {
      await page.reload();
      await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ }).click();
    }
    if (pass === 'phone') await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => order(page), { message: pass }).toEqual(endedOrder);
    await expect(fold(page)).toHaveAccessibleName(endedLabel);
    await expect(fold(page)).toHaveAttribute('aria-expanded', 'false');
  }
});

test('the calls of earlier turns the history read no longer holds do not pile up under the last turn', async ({ page, request }) => {
  const call = (n: number) => ({ type: 'tool', toolKey: `00000328-0009-4000-8000-${String(n).padStart(12, '0')}`, toolName: 'Bash', ended: true,
    isError: false, output: 'ok', args: { command: `echo old-${n}` } });
  const say = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }], model: 'claude-opus-5-5', provider: 'claude' });
  let rows: Row[] = [['u0', { role: 'user', content: '早先的问题' }]];
  let hasMore = false;
  await routeHistory(page, 'seed-claude', () => rows, () => hasMore);
  expect((await request.post('/__fixture/prompt-rows', { data: { id: 'seed-claude', rows: ['u0'] } })).ok()).toBe(true);
  await open(page, /^Claude 历史/);
  await page.getByLabel('消息', { exact: true }).fill('早先的问题');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  for (const n of [1, 2, 3]) await emitRow(request, 'seed-claude', call(n), n);
  rows = [...rows, ['o1', call(1)], ['o2', call(2)], ['o3', call(3)], ['a0', say('早先的回答')]];
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude', reply: { ...say('早先的回答'), entryId: 'a0' } } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');

  rows = [['u1', { role: 'user', content: '后来的问题' }], ['a1', say('后来的第一句')], ['n1', { role: 'notice', source: 'background_task',
    content: [{ type: 'text', text: 'Background task `task-1` completed\ncommand: echo 1' }] }]];
  hasMore = true;
  await emit(request, 'seed-claude', { type: 'agent_start' });
  await expect(page.locator('.session-state')).toHaveText('运行中');
  for (const n of [4, 5]) await emitRow(request, 'seed-claude', call(n), n);
  rows = [...rows, ['o4', call(4)], ['o5', call(5)], ['a2', say('后来的回答')]];
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude', reply: { ...say('后来的回答'), entryId: 'a2' } } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');
  for (const pass of ['live', 'reload']) {
    if (pass === 'reload') {
      await page.reload();
      await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ }).click();
    }
    await expect(fold(page), pass).toHaveAccessibleName(/^过程详情：\s*已唤醒 1 次 · 2 次工具调用$/);
    await fold(page).click();
    await expect(thread(page).locator('details.session-tool'), pass).toHaveCount(2);
  }
});

async function reopen(page: Page) {
  await page.reload();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ }).click();
}

test('as the host writes it now — a wake with nothing to note marked, not shown — the turn reads the same, live and read back', async ({ page, request }) => {
  test.setTimeout(120_000);
  const rows = await joinLastRound(page, request, hostReplay);
  await expect.poll(() => order(page)).toEqual(runningOrder(hostReplay));
  await expect(fold(page)).toHaveAccessibleName(runningLabel);
  await endTurn(page, request, rows, hostReplay);
  for (const pass of ['live', 'reload']) {
    if (pass === 'reload') await reopen(page);
    await expect.poll(() => order(page), { message: pass }).toEqual(endedOrder);
    await expect(fold(page)).toHaveAccessibleName(endedLabel);
    await fold(page).click();
    await expect(thread(page).locator('.session-notice-row')).toHaveCount(hostReplay.filter(([, row]) => row.role === 'notice' && row.source !== 'wake').length);
    await fold(page).click();
  }
});

for (const [name, turn, label] of [
  ['with wake marks', hostReplay, /^过程详情：\s*lane 74 · 子 Agent 已完成 · 13 次工具调用$/],
  ['as dev.31 wrote it', replay, wakeLabel],
] as const) test(`stopped in its last round before an answer (${name}), the turn reads as it ran — the rounds before folded, the last wake under its line — live and read back`, async ({ page, request }) => {
  test.setTimeout(120_000);
  const rows = await joinLastRound(page, request, turn);
  await expect.poll(() => order(page)).toEqual(runningOrder(turn));
  await page.getByRole('button', { name: '停止', exact: true }).click();
  rows.now = turn.slice(0, -1);
  await expect(page.locator('.session-state')).not.toHaveText('运行中');
  for (const pass of ['live', 'reload']) {
    if (pass === 'reload') await reopen(page);
    await expect.poll(() => order(page), { message: pass }).toEqual(wakeOrder(turn));
    await expect(wakeLine(page)).toHaveAccessibleName(label);
    await expect(fold(page)).toHaveAccessibleName(runningLabel);
    await expect(fold(page)).toHaveAttribute('aria-expanded', 'false');
    await wakeLine(page).click();
    await expect.poll(() => order(page), { message: pass }).toEqual(openedWakeOrder(turn));
    await wakeLine(page).click();
  }
});

test('with the host\'s pages of 50 rows (20 for a first read), a turn of 60 calls that just ended reads the same live and read back, its first calls before the page', async ({ page, request }) => {
  const key = (n: number) => `00000328-0007-4000-8000-${String(n).padStart(12, '0')}`;
  const call = (n: number) => ({ type: 'tool', toolKey: key(n), toolName: 'Bash', ended: true, isError: false, output: 'ok', args: { command: `echo ${n}` } });
  const text = ['六十步做完了。', ...Array.from({ length: 120 }, (_, n) => `第 ${n + 1} 步：好。`)].join('\n\n');
  const answer = { role: 'assistant', content: [{ type: 'text', text }], model: 'claude-opus-5-5', provider: 'claude' };
  let rows: Row[] = [['u0', { role: 'user', content: '跑六十步' }]];
  await page.route(/\/api\/sessions\/seed-claude(?:\/context)?\?/, route => {
    const url = new URL(route.request().url());
    const tail = Number(url.searchParams.get('tail') ?? 50);
    const before = url.searchParams.get('before');
    const end = before ? rows.findIndex(([id]) => id === before) : rows.length;
    const pageRows = rows.slice(Math.max(0, end - tail), end);
    return route.fulfill({ json: { sessionId: 'seed-claude', ...(before ? { before } : {}), context: {
      messages: pageRows.map(([, row]) => row), entryIds: pageRows.map(([id]) => id), oldestEntryId: pageRows[0]?.[0], hasMore: end - tail > 0,
    } } });
  });
  expect((await request.post('/__fixture/prompt-rows', { data: { id: 'seed-claude', rows: ['u0'] } })).ok()).toBe(true);
  await open(page, /^Claude 历史/);
  await page.getByLabel('消息', { exact: true }).fill('跑六十步');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  for (let n = 1; n <= 60; n++) {
    await emitRow(request, 'seed-claude', call(n), n);
    rows = [...rows, [`t${n}`, call(n)]];
  }
  rows = [...rows, ['a0', answer]];
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude', reply: { ...answer, entryId: 'a0' } } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');
  const seen: Record<string, unknown> = {};
  for (const pass of ['live', 'reload']) {
    if (pass === 'reload') await reopen(page);
    await expect(fold(page), pass).toHaveAccessibleName(new RegExp(`^过程详情：\\s*${pass === 'live' ? 49 : 19} 次工具调用$`));
    seen[pass] = await order(page);
    expect(seen[pass], pass).toEqual(['fold', 'head', 'say:']);
  }
  expect(seen.live).toEqual(seen.reload);
});
