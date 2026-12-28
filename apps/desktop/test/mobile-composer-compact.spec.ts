// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/session-view.css, packages/ui/src/session/session-place.ts
// The Android app at a tailnet name: the place line shows the host's first label only.
import { test } from '@playwright/test';
import { checkCompactComposer, openComposerSession, tailnet } from './composer-layout.ts';
import { fakeAndroidApp } from './fake-bridges.ts';

test.use({ launchOptions: { args: tailnet.args } });

test('in the Android app the composer area is the compact one', async ({ page, request }, info) => {
  await fakeAndroidApp(page);
  await openComposerSession(page, request, tailnet.origin);
  await checkCompactComposer(page, request, info, 'touch');
});
