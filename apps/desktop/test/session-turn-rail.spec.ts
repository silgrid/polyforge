// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/session-view.css
// On the desktop at 1280 px: the turn rail 70% of the 13 px it had, its dots 4 and 7 px (owner 2026-12-04), a marker
// taking clicks on itself only; the phone's narrower rail (owner 2026-12-05) leaves it as it was (turn-rail.ts).
import { test } from '@playwright/test';
import { openThread } from './actions-chips.ts';
import { checkRailReach, checkTurnRail, railLook, railShots } from './turn-rail.ts';

test('at 1280px the turn rail is 70% as wide, its markers whole and named, a click reaching only the marker', async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await openThread(page, request);
  await railShots(page, info, 'rail');
  await checkTurnRail(page, railLook.desktop, ['第一问', '第二问']);
  await checkRailReach(page, railLook.desktop);
});
