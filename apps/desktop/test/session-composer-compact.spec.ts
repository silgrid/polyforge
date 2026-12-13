// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/session-view.css, packages/ui/src/kit/session-place.ts
// The composer area made compact (owner 2026-12-03, COMPOSER) on the desktop, with the page at a tailnet name: the place
// line shows the host's first label, no rule above it, one-line placeholders, 引导 / 排队 / 停止 / 发送 as tall as the
// textarea's row, flush right and centred (owner 12-06, polyforge#330), and the box at its former height (composer-layout.ts).
import { test } from '@playwright/test';
import { checkCompactComposer, openComposerSession, tailnet } from './composer-layout.ts';

// The box's former height is the design's, as a 高清屏 shows it (a 普通屏's larger 界面字号 makes it taller).
test.use({ launchOptions: { args: tailnet.args }, deviceScaleFactor: 2 });

for (const width of [1280, 1440]) {
  test(`at ${width}px the composer area is the compact one`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 860 });
    await openComposerSession(page, request, tailnet.origin);
    await checkCompactComposer(page, request, info, 'desktop');
  });
}
