// carries: packages/ui/src/session/session-view.css, packages/ui/src/session/SessionMessage.tsx
import { expect, test } from '@playwright/test';
import { copyClearOfText } from './session-quiet.ts';

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('on a phone the 复制 of a tapped reply before its turn\'s answer stands under its text, clear of its first line', async ({ page }) => {
  await copyClearOfText(page);
});
