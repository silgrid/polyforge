// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/session-view.css, apps/desktop/test/jump-latest.ts
// At the newest end the button is gone, so a pull up there is the refresh's (mobile-session-refresh.spec.ts).
import { test } from '@playwright/test';
import { checkJumpLatest, openLongSession } from './jump-latest.ts';

test('read back, 「回到最新消息」 goes to the newest message and marks a reply that streamed in meanwhile @phone-390-only', async ({ page, request }, info) => {
  test.setTimeout(60_000);
  await openLongSession(page, request, true);
  await checkJumpLatest(page, request, info, true);
});
