// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/session-view.css, packages/ui/src/session/session-place.ts
// The desktop's run of composer-layout.ts, with the page at a tailnet name: the place line shows the host's first
// label.
import { test } from '@playwright/test';
import { checkCompactComposer, openComposerSession, tailnet } from './composer-layout.ts';

// The box's height is the design's, as a 高清屏 shows it: a 普通屏's larger 界面字号 makes it taller.
test.use({ launchOptions: { args: tailnet.args }, deviceScaleFactor: 2 });

test('at 1280px the composer area is the compact one', async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await openComposerSession(page, request, tailnet.origin);
  await checkCompactComposer(page, request, info, 'desktop');
});
