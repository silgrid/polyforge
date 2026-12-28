// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionMessage.tsx, packages/ui/src/kit/requests/page-transport.ts, packages/contract/src/wire/client/page-client.ts
// 「从此处编辑」 where it cannot run, on a desktop (edit-refusal.ts).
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
