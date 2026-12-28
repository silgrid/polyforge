// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/HistorySkeleton.tsx, packages/ui/src/session/history-cache.ts, packages/ui/src/session/session-view.css, packages/ui/src/kit/requests/page-transport.ts, packages/contract/src/wire/client/page-client.ts, packages/ui/src/session/connection/index.ts, packages/ui/src/kit/browser/host-connection.ts
// The skeleton's fit at each phone width; the reads that only change state are session-history-open.spec.ts's.
import { test } from '@playwright/test';
import { skeletonThenLatestRows } from './history-open.ts';

test('opening a session shows its shape at once, says a slow read, then the latest rows and the earlier ones on scroll', async ({ page, request }) => {
  test.setTimeout(30_000);
  await skeletonThenLatestRows(page, request);
});
