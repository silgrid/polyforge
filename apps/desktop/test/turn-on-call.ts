// carries: apps/desktop/src/renderer/session-turns.ts, apps/desktop/src/renderer/SessionTools.tsx
// Shared by session-turn-fold.spec.ts (desktop) and mobile-session-turn-fold.spec.ts (phones): a turn that stopped on a
// call, as pi-web lays it out (findFinalAssistantIndex) — its last reply with text is the answer, the process before it
// folds, the calls after it show under the answer — read back and again after a reload.
import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { fold, open, routeHistory, thread } from './session-quiet.ts';
import type { Row } from './session-quiet.ts';

const key = (n: number) => `00000000-0000-4000-8000-${String(480 + n).padStart(12, '0')}`;
const at = (second: number) => Date.UTC(2026, 11, 1, 2, 0, second);
const say = (role: 'user' | 'assistant', text: string, second: number) => ({ role, content: [{ type: 'text', text }], timestamp: at(second) });
const tool = (n: number, toolName: string, args: Record<string, unknown>) =>
  ({ type: 'tool', toolKey: key(n), toolName, ended: true, isError: false, output: 'ok', args });
const message = (page: Page, text: string) => thread(page).getByRole('article').filter({ hasText: text });
const box = async (locator: Locator) => (await locator.boundingBox())!;

const rows: Row[] = [
  ['u1', say('user', '核对首期验收清单', 0)],
  ['a1', say('assistant', '先读一下清单。', 2)],
  ['read', tool(1, 'read', { path: 'docs/checklist.md' })],
  ['a2', say('assistant', '清单读完了，再跑一遍测试。', 14)],
  ['bash', tool(2, 'Bash', { command: 'npm test' })],
  ['u2', say('user', '好的', 20)],
  ['a3', say('assistant', '收到。', 21)],
];

export async function turnOnCall(page: Page, shot?: string) {
  await routeHistory(page, 'seed-pi', () => rows);
  await open(page, /^Pi 历史/);
  for (const pass of ['read', 'reload']) {
    if (pass === 'reload') {
      await page.reload();
      if ((page.viewportSize()?.width ?? 1280) < 700) await page.getByRole('button', { name: '会话导航', exact: true }).click();
      await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ }).click();
    }
    const answer = message(page, '清单读完了，再跑一遍测试。');
    await expect(answer, pass).toBeVisible();
    // The earlier reply and its call fold under one line, folded; the reply before the last call is the answer.
    await expect(fold(page), pass).toHaveCount(1);
    await expect(fold(page), pass).toHaveAttribute('aria-expanded', 'false');
    await expect(fold(page), pass).toHaveAccessibleName(/^过程详情：\s*1 条消息 · 1 次工具调用 · 耗时 14 秒$/);
    await expect(message(page, '先读一下清单。'), pass).toHaveCount(0);
    // The call it stopped on shows under the answer, before the next turn.
    const calls = thread(page).locator('details.session-tool');
    await expect(calls, pass).toHaveCount(1);
    await expect(calls.locator('summary'), pass).toContainText('npm test');
    const [line, reply, call, next] = await Promise.all([box(fold(page)), box(answer), box(calls), box(message(page, '好的'))]);
    expect(reply.y, pass).toBeGreaterThan(line.y + line.height - 1);
    expect(call.y, pass).toBeGreaterThan(reply.y + reply.height - 1);
    expect(next.y, pass).toBeGreaterThan(call.y + call.height - 1);
    // Nothing runs off the column.
    const width = page.viewportSize()!.width;
    expect(Math.max(reply.x + reply.width, call.x + call.width), pass).toBeLessThanOrEqual(width);
    if (pass === 'read' && shot) await page.screenshot({ path: shot });
    // Opened, the process holds the earlier reply and its call.
    await fold(page).click();
    await expect(fold(page), pass).toHaveAttribute('aria-expanded', 'true');
    const body = page.locator(`[id="${await fold(page).getAttribute('aria-controls')}"]`);
    await expect(body.getByRole('article'), pass).toHaveText([/先读一下清单。/]);
    await expect(body.locator('details.session-tool'), pass).toHaveCount(1);
    await expect(calls, pass).toHaveCount(2);
  }
}
