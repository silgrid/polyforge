// carries: packages/ui/src/session/SessionRunningList.tsx, packages/ui/src/session/session-running.ts, packages/ui/src/session/SessionRunningDetail.tsx, packages/ui/src/session/session-running-detail.css, packages/contract/src/wire/client/wire.ts
import { expect, test } from '@playwright/test';
import { subagentWaiting } from './session-quiet.ts';

// The sub-agent waits on background commands of its own; its panel lists them.

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('a sub-agent waiting on its own background commands is listed waiting, with their count; its panel lists them; it runs again, then leaves', async ({ page, request }) => {
  await subagentWaiting(page, request);
});
