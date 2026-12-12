// carries: apps/client/src/renderer/SessionRunningList.tsx, apps/client/src/renderer/session-running.ts, apps/client/src/renderer/SessionRunningDetail.tsx, apps/client/src/renderer/session-running-detail.css, packages/contract/src/wire/client/wire.ts
import { expect, test } from '@playwright/test';
import { subagentWaiting } from './session-quiet.ts';

// A sub-agent that ended its turn to wait on background commands of its own stays in the running list, waiting, and its
// panel lists what it waits on (mobile-session-quiet.spec.ts on a phone).

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('a sub-agent waiting on its own background commands is listed waiting, with their count; its panel lists them; it runs again, then leaves', async ({ page, request }) => {
  await subagentWaiting(page, request);
});
