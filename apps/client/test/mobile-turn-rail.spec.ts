// carries: apps/client/src/renderer/SessionView.tsx, apps/client/src/renderer/session-view.css
// On a phone, once per phone width (playwright.config.ts phone-*), in the browser and the Android app's shell: the turn
// rail 30% narrower (owner 2026-12-04, turn-rail.ts).
import { test } from '@playwright/test';
import { openThread, phoneApp } from './actions-chips.ts';
import { checkTurnRail, railBefore, railShots } from './turn-rail.ts';

for (const shell of ['browser', 'android'] as const) {
  test(`${shell}: the turn rail is 70% as wide, its markers whole and named`, async ({ page, request }, info) => {
    if (shell === 'android') await phoneApp(page, shell);
    await openThread(page, request);
    if (shell === 'android') await railShots(page, info, 'rail');
    await checkTurnRail(page, railBefore.phone, ['第一问', '第二问']);
  });
}
