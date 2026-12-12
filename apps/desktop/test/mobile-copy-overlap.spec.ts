// carries: apps/desktop/src/renderer/session-view.css, apps/desktop/src/renderer/SessionMessage.tsx
import { expect, test } from '@playwright/test';
import { copyClearOfText } from './session-quiet.ts';

// On a phone, once per phone width (playwright.config.ts phone-*): a tapped reply's 复制 stands under its text, clear of
// its first line (session-copy-overlap.spec.ts).

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('on a phone the 复制 of a tapped reply before its turn\'s answer stands under its text, clear of its first line', async ({ page }) => {
  await copyClearOfText(page);
});
