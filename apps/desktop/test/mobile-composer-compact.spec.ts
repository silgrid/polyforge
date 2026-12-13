// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/session-view.css, packages/ui/src/kit/session-place.ts
// The composer area made compact (owner 2026-12-03, COMPOSER: the Android app at 390, running) once per phone width
// (playwright.config.ts phone-*), in the Android app at a tailnet name: the place line shows the host's first label, no
// rule above it, one-line placeholders, 引导 / 排队 / 停止 / 发送 as tall as the textarea's row, flush right and centred
// (owner 12-06, polyforge#330), and the box at its former height.
import { test } from '@playwright/test';
import { checkCompactComposer, openComposerSession, tailnet } from './composer-layout.ts';

test.use({ launchOptions: { args: tailnet.args } });

test('in the Android app the composer area is the compact one', async ({ page, request }, info) => {
  await page.addInitScript(() => Object.defineProperty(window, 'polyforgeClient', {
    value: Object.freeze({ platform: 'android', version: '0.1.0-test', onBack() { return () => {}; } }) }));
  await openComposerSession(page, request, tailnet.origin);
  await checkCompactComposer(page, request, info, 'touch');
});
