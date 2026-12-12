// carries: apps/desktop/src/renderer/SessionDialog.tsx, apps/desktop/src/renderer/session-view.css, packages/contract/src/wire/client/wire.ts
// An approval names who asks, on a phone, once per width (dialog-source.ts); session-dialog-source.spec.ts on a desktop.
import { test } from '@playwright/test';
import { approvalNamesItsSource } from './dialog-source.ts';

test('an approval names its session, and the sub-agent that asks', async ({ page, request }, info) => {
  test.setTimeout(30_000);
  await approvalNamesItsSource(page, request, info);
});
