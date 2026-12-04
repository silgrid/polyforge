// carries: v0.3.0/client/src/renderer/SessionView.tsx, v0.3.0/client/src/renderer/session-view.css, v0.3.0/client/src/renderer/session-place.ts
// The composer area made compact (owner 2026-12-03, COMPOSER) on the desktop, with the page at a tailnet name: the place
// line shows the host's first label, no rule above it, one-line placeholders, 引导 / 后续消息 / 停止 / 发送 one size smaller
// and the box at its former height (composer-layout.ts).
import { test } from '@playwright/test';
import { checkCompactComposer, openComposerSession, tailnet } from './composer-layout.ts';

test.use({ launchOptions: { args: tailnet.args } });

for (const width of [1280, 1440]) {
  test(`at ${width}px the composer area is the compact one`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 860 });
    await openComposerSession(page, request, tailnet.origin);
    await checkCompactComposer(page, request, info, 'desktop');
  });
}
