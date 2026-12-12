// carries: apps/desktop/src/renderer/session-turns.ts, apps/desktop/src/renderer/SessionTools.tsx, apps/desktop/src/renderer/session-view.css, apps/desktop/src/renderer/SessionRunningList.tsx, apps/desktop/src/renderer/context-level.ts, apps/desktop/src/renderer/SessionContextMeter.tsx
import { expect, test } from '@playwright/test';
import { backgroundAfterSwitch, backgroundLanes, endedLabel, endedOrder, endTurn, fold, joinLastRound, order, runningLabel, runningOrder, runningSubagentsFold, subagentWaiting, thinkingTurn, contextColors } from './session-quiet.ts';

// The turn woken 27 times runs at each width; state-only cases run at 390 (playwright.config.ts). The turn reads as on a desktop —
// running, only the round since the last wake open under one fold line; ended, folded as one with each round's last
// reply shown — live and read back, and no wider than the screen (session-quiet.spec.ts).

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('a turn woken 27 times, running and ended, live and read back, folds the same on a phone', async ({ page, request }) => {
  test.setTimeout(120_000);
  const rows = await joinLastRound(page, request);
  await expect.poll(() => order(page)).toEqual(runningOrder);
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

for (const [id, detail] of [['seed-claude', true], ['seed-pi', false]] as const) {
  test(`${id}: on a phone, running sub-agents of an answered turn fold with its calls and the running list shows each card @phone-390-only`, async ({ page, request }) => {
    await runningSubagentsFold(page, request, id, detail);
  });
}

test('on a phone a thinking summary streams folded above its reply, opens on a press and stays in the history @phone-390-only', async ({ page, request }) => {
  await thinkingTurn(page, request, 'seed-pi');
});

test('on a phone a sub-agent waiting on its own background commands is listed waiting; its panel lists them @phone-390-only', async ({ page, request }) => {
  await subagentWaiting(page, request);
});

test('on a phone the context use is green, yellow or red by its share of the window, neutral when unknown @phone-390-only', async ({ page, request }, testInfo) => {
  await contextColors(page, request, name => testInfo.outputPath(`${name}.png`));
});

test('on a phone, four background sub-agents and the answer: the fold counts the calls alone, the answer under it; ends shown from their notices @phone-390-only', async ({ page, request }, info) => {
  test.setTimeout(60_000);
  await backgroundLanes(page, request, process.env.LANES_SHOTS ? name => `${process.env.LANES_SHOTS}/${info.project.name}-${name}.png` : undefined);
});

test('on a phone, an idle session\'s running background sub-agent is listed again at once when the session is shown again @phone-390-only', async ({ page, request }) => {
  test.setTimeout(60_000);
  await backgroundAfterSwitch(page, request);
});
