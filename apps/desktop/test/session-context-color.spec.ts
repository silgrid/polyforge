// carries: packages/ui/src/session/context-level.ts, packages/ui/src/session/SessionContextMeter.tsx, packages/ui/src/session/ContextUsageDetail.tsx, packages/ui/src/session/session-view.css
import { expect, test } from '@playwright/test';
import { contextColors } from './session-quiet.ts';

// The composer's context use is green under 70% of the window, yellow from 70% to 90%, red over 90% (each band shot),
// neutral when unknown (mobile-session-quiet.spec.ts on a phone).

test('the context use is green, yellow or red by its share of the window, neutral when unknown, in both themes', async ({ page, request }, testInfo) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  await contextColors(page, request, name => testInfo.outputPath(`${name}.png`));
});
