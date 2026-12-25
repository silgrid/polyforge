import { expect as quick } from '@playwright/test';
import type { APIRequestContext, Page, TestInfo } from '@playwright/test';
import { emit, thread } from './session-quiet.ts';

// What session-turn-error.spec.ts and mobile-session-turn-error.spec.ts share: a Pi turn whose model call fails, is made
// again and fails for good, as the host reports it (packages/session/test/turn-error.test.ts holds the host to it).

export const expect = quick.configure({ timeout: 20_000 });
export const raw = '503: {"message":"Service temporarily unavailable","type":"api_error"}';
export const reason = '模型服务暂时不可用，也可能是账号限流，网关没有说明，已重试 3 次';
export const working = (page: Page) => page.locator('.session-working');
export const errorRow = (page: Page) => thread(page).locator('.session-notice-row[data-source="error"]');
const read = { toolCallId: 'read-1', toolName: 'read', toolKey: '00000000-0000-4000-8000-000000000680' };

export async function send(page: Page, text: string) {
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await page.getByLabel('消息', { exact: true }).fill(text);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(thread(page).getByText('流式')).toBeVisible();
}

/** Pi's retry `attempt` as it reports one: announced, then the turn starts again with a reply that says nothing yet. */
export async function retry(request: APIRequestContext, id: string, attempt: number) {
  await emit(request, id, { type: 'auto_retry_start', attempt, maxAttempts: 3, delayMs: 2_000, errorMessage: raw });
  await emit(request, id, { type: 'agent_start' });
  await emit(request, id, { type: 'message_start', message: { role: 'assistant', content: [], timestamp: Date.now() } });
}

/** One call, some words, then the call that fails three more times; `at` runs with the second retry on the page. */
export async function failTurn(page: Page, request: APIRequestContext, at: () => Promise<void>) {
  await send(page, '帮我看一下');
  const held = async (history: object, event: object) =>
    expect((await request.post('/__fixture/emit', { data: { id: 'seed-pi', history, event } })).ok()).toBe(true);
  await held({ type: 'tool', toolKey: read.toolKey, toolName: read.toolName, ended: true, isError: false, args: { path: 'a.txt' }, output: 'ok' },
    { type: 'tool_execution_start', ...read, args: { path: 'a.txt' } });
  await emit(request, 'seed-pi', { type: 'tool_execution_end', ...read, isError: false, result: { content: [{ type: 'text', text: 'ok' }] } });
  await held({ role: 'assistant', content: [{ type: 'text', text: '写到一半' }] }, { type: 'message_end' });
  await expect(thread(page).getByText('写到一半')).toBeVisible();
  await retry(request, 'seed-pi', 1);
  await expect(working(page)).toHaveText('服务出错，正在重试（第 1 次，共 3 次）');
  await retry(request, 'seed-pi', 2);
  await expect(working(page)).toHaveText('服务出错，正在重试（第 2 次，共 3 次）');
  await at();
  await retry(request, 'seed-pi', 3);
  await emit(request, 'seed-pi', { type: 'auto_retry_end', success: false, attempt: 3, finalError: raw });
  expect((await request.post('/__fixture/turn-error', { data: { id: 'seed-pi', text: `${reason}\n${raw}` } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');
}

/** The error row as the last of the turn, outside every fold, its words whole and the error behind it; said nowhere else. */
export async function expectErrorRow(page: Page, info: TestInfo, name: string) {
  const row = errorRow(page);
  await expect(row).toHaveCount(1);
  await expect(row).toBeVisible();
  await expect(row.locator('.session-notice-title')).toHaveText(`模型错误：${reason}`);
  await expect(row.locator('.session-notice-card')).toHaveAttribute('data-state', 'failed');
  await expect(thread(page).locator('.session-process-body .session-notice-row')).toHaveCount(0);
  await expect(thread(page).getByText('已唤醒')).toHaveCount(0);
  await expect(page.locator('.session-notices')).not.toContainText('Service temporarily unavailable');
  await expect(working(page)).toHaveCount(0);
  expect(await row.locator('.session-notice-title').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath(`${name}-closed.png`) });
  await row.locator('.session-notice-toggle').click();
  await expect(row.locator('.session-notice-body')).toHaveText(raw);
  await page.screenshot({ path: info.outputPath(`${name}-open.png`) });
  const box = (await row.boundingBox())!;
  const width = page.viewportSize()!.width;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  await row.locator('.session-notice-toggle').click();
}
