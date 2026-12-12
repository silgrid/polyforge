// carries: apps/desktop/src/renderer/session-view.css, apps/desktop/src/renderer/SessionMessage.tsx
import { expect, test } from '@playwright/test';
import { copyClearOfText } from './session-quiet.ts';

// A reply's 复制 never covers its text: every reply keeps it in the row under its text, as the turn's answer does
// (mobile-copy-overlap.spec.ts on a phone).

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('the 复制 of a reply before its turn\'s answer stands under its text, clear of its first line', async ({ page }) => {
  await copyClearOfText(page);
});
