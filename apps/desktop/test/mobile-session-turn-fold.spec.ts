// carries: apps/desktop/src/renderer/session-turns.ts, apps/desktop/src/renderer/SessionTools.tsx
// On a phone, once per phone width: a turn that stopped on a call (turn-on-call.ts).
import { expect, test } from '@playwright/test';
import { turnOnCall } from './turn-on-call.ts';

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('on a phone a turn that stopped on a call folds under its last reply, the call shown under it, read back and after a reload', async ({ page }, info) => {
  await turnOnCall(page, info.outputPath(`turn-on-call-${page.viewportSize()!.width}.png`));
});
