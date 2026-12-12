// carries: apps/desktop/src/renderer/SessionDialog.tsx, apps/desktop/src/renderer/session-view.css, packages/contract/src/wire/client/wire.ts
// An approval names who asks, on a desktop (dialog-source.ts); mobile-dialog-source.spec.ts runs the same on a phone.
import { test } from '@playwright/test';
import { approvalNamesItsSource } from './dialog-source.ts';

test('an approval names its session, and the sub-agent that asks', async ({ page, request }, info) => {
  test.setTimeout(30_000);
  await approvalNamesItsSource(page, request, info);
});
