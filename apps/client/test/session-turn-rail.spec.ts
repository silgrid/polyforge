// carries: apps/client/src/renderer/SessionView.tsx, apps/client/src/renderer/session-view.css
// On the desktop at 1280 and 1440 px: the turn rail 30% narrower (owner 2026-12-04, turn-rail.ts).
import { test } from '@playwright/test';
import { openThread } from './actions-chips.ts';
import { checkTurnRail, railBefore, railShots } from './turn-rail.ts';

for (const width of [1280, 1440]) {
  test(`at ${width}px the turn rail is 70% as wide, its markers whole and named`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 860 });
    await openThread(page, request);
    await railShots(page, info, 'rail');
    await checkTurnRail(page, railBefore.desktop, ['第一问', '第二问']);
  });
}
