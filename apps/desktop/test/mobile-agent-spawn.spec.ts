// carries: packages/ui/src/session/StartedSessions.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionPopover.tsx, packages/ui/src/session/SessionRunningList.tsx, packages/ui/src/session/session-view.css, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { spawnWorld } from './agent-spawn-fixture.ts';
import { drawer, openPhoneApp } from './phone-fixture.ts';

const fits = async (page: Page) => expect(await page.evaluate(() => [...document.querySelectorAll('html, .shell-rail, .session-view, .session-meta, .session-started-by')]
  .filter(element => element.scrollWidth > element.clientWidth).map(element => element.className))).toEqual([]);
const tappable = async (target: Locator) => expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(36);

test('on a phone the started sessions open from the drawer and from above the message box, and lead back @phone-390-only', async ({ page }) => {
  await openPhoneApp(page, spawnWorld());
  await page.getByRole('button', { name: /^会话导航/ }).click();
  const fold = drawer(page).getByRole('button', { name: '派出 2 个 · 1 个在跑' });
  await tappable(fold);
  await fold.click();
  const row = drawer(page).getByRole('button', { name: '看登录超时的改动 Pi' });
  await tappable(row);
  await fits(page);
  await row.click();

  const from = page.locator('.session-started-by');
  await expect(from).toContainText('由「修登录超时」派出，做完把结论交回去');
  expect((await from.boundingBox())!.height).toBeLessThanOrEqual(44);
  expect(await from.locator('span').evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
  const back = from.getByRole('button', { name: '回到那个会话' });
  await tappable(back);
  await fits(page);
  await back.click();
  await expect(from).toHaveCount(0);

  await page.locator('.session-meta').getByRole('button', { name: /^后台：1 个/ }).click();
  const started = page.getByRole('list', { name: '运行中的子 Agent 和任务' }).getByRole('button');
  await expect(started).toHaveText(['手机宽度跑测试Codex在跑', '停止']);
  for (const target of [started.first(), started.last()]) await tappable(target);
  await fits(page);
  await started.first().click();
  await expect(from).toBeVisible();
});
