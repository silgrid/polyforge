// carries: apps/client/src/renderer/SessionView.tsx, apps/client/src/renderer/SessionMessage.tsx, apps/client/src/shared/pi-web.ts
// 「从此处编辑」 where it cannot run, on a phone, once per width (edit-refusal.ts); session-edit-refusal.spec.ts on a desktop.
import { test } from '@playwright/test';
import { backgroundWorkLocksEdit, refusedEditSaysWhy } from './edit-refusal.ts';

test('background work still running locks 从此处编辑, saying why, until it ends', async ({ page, request }) => {
  test.setTimeout(30_000);
  await backgroundWorkLocksEdit(page, request);
});
test('an edit the host refuses says the host\'s reason, not an HTTP status', async ({ page, request }) => {
  test.setTimeout(30_000);
  await refusedEditSaysWhy(page, request);
});
