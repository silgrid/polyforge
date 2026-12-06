// carries: apps/client/src/renderer/session-turns.ts, apps/client/src/renderer/SessionTools.tsx, apps/client/src/renderer/SessionView.tsx, apps/client/src/shared/wire.ts
import { expect, test } from '@playwright/test';
import { emit, emitRow, endedLabel, endedOrder, endTurn, fold, joinLastRound, lastRound, open, order, replay, routeHistory, runningLabel,
  runningOrder, thread } from './session-quiet.ts';
import type { Row } from './session-quiet.ts';

// #328: a turn the agent was woken in many times by background work does not fill the page. While it runs only the
// round since the last wake is open; the rounds before fold under one line 「已唤醒 N 次 · …」, each still showing its last
// reply. Ended, the turn folds as one with those replies shown. The live page and the page read back after a reload
// read the same, at a desktop's width and a phone's (mobile-session-quiet.spec.ts on the phones). The replayed turn is a
// real integrator session's (session-quiet.ts).

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('woken 27 times, a running turn opens only the round since the last wake; ended, live and read back, desktop and phone, it reads the same', async ({ page, request }) => {
  test.setTimeout(120_000);
  const rows = await joinLastRound(page, request);
  await expect.poll(() => order(page)).toEqual(runningOrder);
  await expect(fold(page)).toHaveAccessibleName(runningLabel);
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'false');
  // Opened, the rounds before show whole, in order: every row of them, then the head and the round in progress.
  await fold(page).click();
  await expect.poll(async () => (await order(page)).length).toBe(2 + (lastRound - 1) + 1 + (replay.length - 1 - lastRound) + 1);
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
  // The live page saw three calls of an earlier turn; the history now read starts after them, as a refreshed page reads it.
  const call = (n: number) => ({ type: 'tool', toolKey: `00000328-0009-4000-8000-${String(n).padStart(12, '0')}`, toolName: 'Bash', ended: true,
    isError: false, output: 'ok', args: { command: `echo old-${n}` } });
  const say = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }], model: 'claude-opus-5-5', provider: 'claude' });
  let rows: Row[] = [['u0', { role: 'user', content: '早先的问题' }]];
  let hasMore = false;
  await routeHistory(page, 'seed-claude', () => rows, () => hasMore);
  await open(page, /^Claude 历史/);
  await page.getByLabel('消息', { exact: true }).fill('早先的问题');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  for (const n of [1, 2, 3]) await emitRow(request, 'seed-claude', call(n), n);
  rows = [...rows, ['o1', call(1)], ['o2', call(2)], ['o3', call(3)], ['a0', say('早先的回答')]];
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude', reply: say('早先的回答') } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');

  // Much later: the history's tail no longer reaches that turn. A wake runs a turn of two calls and ends.
  rows = [['u1', { role: 'user', content: '后来的问题' }], ['a1', say('后来的第一句')], ['n1', { role: 'notice', source: 'background_task',
    content: [{ type: 'text', text: 'Background task `task-1` completed\ncommand: echo 1' }] }]];
  hasMore = true;
  await emit(request, 'seed-claude', { type: 'agent_start' });
  await expect(page.locator('.session-state')).toHaveText('运行中');
  for (const n of [4, 5]) await emitRow(request, 'seed-claude', call(n), n);
  rows = [...rows, ['o4', call(4)], ['o5', call(5)], ['a2', say('后来的回答')]];
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude', reply: say('后来的回答') } })).ok()).toBe(true);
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
