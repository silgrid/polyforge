// carries: packages/ui/src/session/TurnActivity.tsx, packages/contract/src/wire/client/wire.ts
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';

// While the model writes a call's arguments (half a minute for a long Write) or thinks, the reply shows no text: the
// turn's at-work line names what it is at, as the host reports it (packages/session/src/adapters/call-progress.ts).

const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const line = (page: Page) => thread(page).locator('.session-working');
const emit = (request: APIRequestContext, assistantMessageEvent: object) =>
  request.post('/__fixture/emit', { data: { id: 'seed-pi', event: { type: 'message_update', assistantMessageEvent } } });

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

/** Opens seed-pi and starts a turn, whose reply streams its first chunk and holds. */
async function startTurn(page: Page) {
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密钥').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  await page.getByLabel('消息', { exact: true }).fill('写一个大文件');
  await page.getByLabel('消息', { exact: true }).press('Enter');
  await expect(thread(page).locator('article[data-streaming]')).toContainText('流式');
}

test('a call whose arguments are being written shows within a second, with their size as it grows; then thinking, with its seconds', async ({ page, request }) => {
  await startTurn(page);
  // The host's frames for one call: its start, then its size each 250 ms or more (here each 100 ms, the page takes any).
  const started = Date.now();
  expect((await emit(request, { type: 'toolcall_start', contentIndex: 1, id: 'call-write', toolName: 'Write' })).ok()).toBe(true);
  let shownAt = 0;
  for (let n = 1; n <= 30; n++) {
    expect((await emit(request, { type: 'toolcall_delta', contentIndex: 1, id: 'call-write', toolName: 'Write', bytes: n * 300 })).ok()).toBe(true);
    if (!shownAt && await line(page).filter({ hasText: '正在写 Write 参数' }).count()) shownAt = Date.now();
    await page.waitForTimeout(100);
  }
  await expect(line(page)).toContainText('正在写 Write 参数');
  expect(shownAt, 'the line showed while the arguments streamed').toBeGreaterThan(0);
  expect(shownAt - started).toBeLessThan(1_000);
  await expect(line(page)).toContainText('8.8 KB');
  await expect(line(page)).toHaveAttribute('role', 'status');
  // The call starts running: the line names it by what it does, with the time since it started.
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-pi', event: {
    type: 'tool_execution_start', toolCallId: 'call-write', toolName: 'Write', args: { file_path: 'big.md' } } } })).ok()).toBe(true);
  await expect(line(page)).toContainText('正在写入：big.md');
  await expect(line(page)).toContainText(/\d+ 秒/);
  expect((await emit(request, { type: 'toolcall_end', contentIndex: 1, id: 'call-write', toolName: 'Write' })).ok()).toBe(true);
  // Thinking: named at once, its seconds counted while it lasts.
  expect((await emit(request, { type: 'thinking_start', contentIndex: 2 })).ok()).toBe(true);
  await expect(line(page)).toContainText('思考中');
  await expect(line(page)).toContainText('1 秒', { timeout: 3_000 });
  expect((await emit(request, { type: 'thinking_end', contentIndex: 2 })).ok()).toBe(true);
  // The call is still running; the line goes back to naming it.
  await expect(line(page)).toContainText('正在写入：big.md');
  // The turn's end clears whatever was still open.
  expect((await emit(request, { type: 'toolcall_start', contentIndex: 3, id: 'call-open', toolName: 'Bash' })).ok()).toBe(true);
  await expect(line(page)).toContainText('正在写 Bash 参数');
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(thread(page).getByText('流式回答完成', { exact: true })).toBeVisible();
  await expect(line(page)).toHaveCount(0);
});
