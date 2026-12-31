// carries: packages/ui/src/session/SessionRows.tsx, packages/ui/src/session/HarnessIcon.tsx, packages/ui/src/session/session-activity.ts, packages/ui/src/session/session-tools.css, apps/desktop/src/renderer/app-shell.css, apps/desktop/src/renderer/pages/ListedSession.tsx
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const rowItem = (page: Page, scope: Locator, name: string) => scope.locator('.shell-session-item')
  .filter({ has: page.getByRole('button', { name, exact: true }) });
const minute = 60_000;

test('the phone\'s drawer shows the Harness icons and their marks @phone-390-only', async ({ page, request }) => {
  const now = Date.now();
  await page.route('**/api/sessions', async route => {
    const reply = await route.fetch();
    const body = await reply.json();
    const sessions = body.sessions.map((row: { id: string }) => row.id === 's-unread' ? { ...row, seenAt: 1 } : row);
    await route.fulfill({ response: reply, json: { ...body, sessions } });
  });

  const response = await request.post('/__fixture/reset', {
    data: {
      empty: true,
      backgrounds: [],
      sessions: [
        { id: 's-run', harness: 'claude', name: '在跑', cwd: '/fixture/work', running: true },
        { id: 's-bg', harness: 'codex', name: '后台有活', cwd: '/fixture/work' },
        { id: 's-bg-child', harness: 'pi', name: '子任务', cwd: '/fixture/work', startedBy: 's-bg', running: true },
        { id: 's-wait', harness: 'antigravity', name: '等答复', cwd: '/fixture/work', awaiting: true },
        { id: 's-unread', harness: 'pi', name: '有新消息', cwd: '/fixture/work' },
        { id: 's-old', harness: 'other', name: '很早的会话', cwd: '/fixture/work' },
      ],
      lastMessageAt: {
        's-run': now - 3 * minute,
        's-bg': now - 4 * minute,
        's-wait': now - 5 * minute,
        's-unread': now - 6 * minute,
        's-old': now - 7 * minute,
      },
      messageCounts: {
        's-run': 10,
        's-bg': 11,
        's-wait': 12,
        's-unread': 13,
        's-old': null,
      },
    },
  });
  expect(response.ok()).toBe(true);

  await signIn(page);
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  const drawer = rail(page);
  await expect(drawer).toBeVisible();

  const entries = [
    { name: '在跑 Claude Code', harness: 'claude', activity: 'running', meta: '3分钟前 · 10 条' },
    { name: '后台有活 Codex', harness: 'codex', activity: 'background', meta: '4分钟前 · 11 条' },
    { name: '等答复 Antigravity', harness: 'antigravity', activity: 'awaiting', meta: '5分钟前 · 12 条' },
    { name: '有新消息 Pi', harness: 'pi', activity: 'unread', meta: '6分钟前 · 13 条' },
  ] as const;

  for (const entry of entries) {
    const item = rowItem(page, drawer, entry.name);
    const icon = item.locator(`.shell-session-mark svg[data-harness="${entry.harness}"]`);
    const corner = item.locator('[data-activity]');

    await expect(icon).toBeVisible();
    await expect(corner).toHaveCount(1);
    await expect(corner).toHaveAttribute('data-activity', entry.activity);
    await expect(item.locator('.shell-session-meta')).toHaveText(entry.meta);

    const cornerBox = (await corner.boundingBox())!;
    const titleBox = (await item.locator('.shell-session-title').boundingBox())!;
    expect(cornerBox.x + cornerBox.width).toBeLessThanOrEqual(titleBox.x);
  }

  const oldItem = rowItem(page, drawer, '很早的会话 未知');
  await expect(oldItem.locator('.shell-session-mark svg[data-harness]')).toHaveCount(0);
  await expect(oldItem.locator('.shell-session-mark svg.shell-icon')).toBeVisible();
  await expect(oldItem.locator('.shell-session-meta')).toHaveText('7分钟前');
});
