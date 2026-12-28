// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/session-view.css
// A marker takes clicks on itself only: the rail's reach past itself is a phone's (turn-rail.ts).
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
