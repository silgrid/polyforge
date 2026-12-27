// carries: packages/ui/src/session/TurnActivity.tsx, packages/ui/src/session/session-view.css, packages/ui/src/session/SessionTools.tsx
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { emit, open, routeHistory } from './session-quiet.ts';

// At every phone width the bottom at-work line stays one line: a long command description is cut with an ellipsis,
// its time stays whole, and nothing in the thread slides sideways.

const line = (page: Page) => page.locator('.session-working');
const toolKey = '00000000-0000-4000-8000-000000000721';
async function startTurn(page: Page, request: APIRequestContext) {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  await routeHistory(page, 'seed-pi', () => []);
  await emit(request, 'seed-pi', { type: 'agent_start' });
  await open(page, /^Pi 历史/);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await emit(request, 'seed-pi', { type: 'tool_execution_start', toolCallId: 'work-1', toolName: 'Bash', toolKey,
    args: { command: 'cd /tmp/clean && ./build-android.sh --release --all-channels', description: '把整个安卓应用从干净目录重新打一遍并核对所有签名与渠道包' },
    startedAt: Date.now() - 125_000 });
}

test('a long description is cut and its time stays whole', async ({ page, request }) => {
  await startTurn(page, request);
  const working = line(page);
  await expect(working).toContainText('正在运行：把整个安卓应用从干净目录重新打一遍并核对所有签名与渠道包');
  const detail = working.locator('.session-working-detail');
  await expect(detail).toContainText('2 分 5 秒');
  await expect(working).toContainText(' · 2 分 5 秒');
  // The description is cut with an ellipsis; the line stays one line.
  const label = working.locator('span').first();
  expect(await label.evaluate(el => el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow)).toBe('ellipsis');
  const box = (await working.boundingBox())!;
  expect(box.height).toBeLessThan(32);
  // The time is whole and inside the screen; the thread and the page do not slide sideways.
  expect(await detail.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(detail).toBeInViewport();
  const width = page.viewportSize()!.width;
  const timeBox = (await detail.boundingBox())!;
  expect(timeBox.x).toBeGreaterThanOrEqual(0);
  expect(timeBox.x + timeBox.width).toBeLessThanOrEqual(width);
  const thread = page.getByRole('region', { name: '会话历史' });
  expect(await thread.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
});
