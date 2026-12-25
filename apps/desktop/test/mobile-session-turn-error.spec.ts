// carries: packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/TurnActivity.tsx, packages/ui/src/session/session-view.css
import { test } from '@playwright/test';
import { expect, expectErrorRow, failTurn, working } from './session-turn-error.ts';
import { open } from './session-quiet.ts';

// At each phone width (playwright.config.ts) the retries and the error row read whole, and nothing is wider than the
// screen, live and read back (session-turn-error.spec.ts).

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('on a phone the retries and the error row fit the screen, live and after a reload', async ({ page, request }, info) => {
  await open(page, /^Pi 历史/);
  await failTurn(page, request, async () => {
    const box = (await working(page).boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    await page.screenshot({ path: info.outputPath('retrying.png') });
  });
  await expectErrorRow(page, info, 'live');
  await page.reload();
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ }).click();
  await expectErrorRow(page, info, 'reload');
});
