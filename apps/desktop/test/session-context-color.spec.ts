// carries: apps/desktop/src/renderer/context-level.ts, apps/desktop/src/renderer/SessionContextMeter.tsx, apps/desktop/src/renderer/ContextUsageDetail.tsx, apps/desktop/src/renderer/session-view.css
import { expect, test } from '@playwright/test';
import { contextColors } from './session-quiet.ts';

// The composer's context use is green under 70% of the window, yellow from 70% to 90%, red over 90% (each band shot),
// neutral when unknown (mobile-session-quiet.spec.ts on a phone).

test('the context use is green, yellow or red by its share of the window, neutral when unknown, in both themes', async ({ page, request }, testInfo) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  await contextColors(page, request, name => testInfo.outputPath(`${name}.png`));
});
