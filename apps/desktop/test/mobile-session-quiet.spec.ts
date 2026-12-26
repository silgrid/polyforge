// carries: packages/ui/src/session/session-turns.ts, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/session-view.css
import { expect, test } from '@playwright/test';
import { endedLabel, endedOrder, endTurn, fold, joinLastRound, order, replay, runningLabel, runningOrder, thread } from './session-quiet.ts';

// The turn woken 27 times runs at each phone width (playwright.config.ts). The turn reads as on a desktop —
// running, its last wake open with the at-work line at the end; ended, folded as one with each round's last reply
// shown — live and read back, and no wider than the screen (session-quiet.spec.ts).

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('a turn woken 27 times, running and ended, live and read back, folds the same on a phone', async ({ page, request }) => {
  test.setTimeout(120_000);
  const rows = await joinLastRound(page, request);
  await expect.poll(() => order(page)).toEqual(runningOrder(replay));
  await expect(thread(page).locator('.session-process[data-wake] .session-process-toggle')).toHaveCount(0);
  await expect(fold(page)).toHaveAccessibleName(runningLabel);
  await endTurn(page, request, rows);
  for (const pass of ['live', 'reload']) {
    if (pass === 'reload') {
      await page.reload();
      await page.getByRole('button', { name: '会话导航', exact: true }).click();
      await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ }).click();
    }
    await expect.poll(() => order(page), { message: pass }).toEqual(endedOrder);
    await expect(fold(page)).toHaveAccessibleName(endedLabel);
    const width = page.viewportSize()!.width;
    expect(await page.evaluate(() => document.documentElement.scrollWidth), pass).toBe(width);
  }
});
