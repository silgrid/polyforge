// carries: apps/client/src/renderer/SessionView.tsx, apps/client/src/renderer/SessionTools.tsx, apps/client/src/renderer/session-turns.ts, apps/client/src/renderer/tool-runs.ts
// On a phone, once per phone width: turn after turn longer than the history tail (long-turns.ts).
import { expect, test } from '@playwright/test';
import { earlierRepliesStayPut } from './long-turns.ts';

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('on a phone, turn after turn longer than the history tail: an earlier reply never shows again at the end, nor twice', async ({ page, request }) => {
  test.setTimeout(120_000);
  await earlierRepliesStayPut(page, request, { id: 'seed-claude', name: /^Claude 历史/ });
});
