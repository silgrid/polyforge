// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/session-turns.ts, packages/ui/src/session/tool-runs.ts
// On a phone at 390: turn after turn longer than the history tail (long-turns.ts).
import { expect, test } from '@playwright/test';
import { earlierRepliesStayPut } from './long-turns.ts';

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('on a phone, turn after turn longer than the history tail: an earlier reply never shows again at the end, nor twice', async ({ page, request }) => {
  test.setTimeout(120_000);
  await earlierRepliesStayPut(page, request, { id: 'seed-claude', name: /^Claude 历史/ });
});
