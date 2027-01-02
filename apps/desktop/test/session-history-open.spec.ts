// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/HistorySkeleton.tsx, packages/ui/src/session/history-cache.ts, packages/ui/src/session/session-view.css, packages/ui/src/kit/requests/page-transport.ts, packages/ui/src/kit/requests/page-client.ts, packages/ui/src/session/connection/index.ts, packages/ui/src/kit/browser/host-connection.ts
import { test } from '@playwright/test';
import { composerLineBesideHistory, failedReadAndRetry, returnShowsLastContent, sendWhileHistoryLoads, skeletonThenLatestRows } from './history-open.ts';

test('opening a session shows its shape at once, says a slow read, then the latest rows and the earlier ones on scroll', async ({ page, request }) => {
  test.setTimeout(30_000);
  await skeletonThenLatestRows(page, request);
});
test('a first read the host refused says why and retries, never an empty session', async ({ page, request }) => {
  test.setTimeout(30_000);
  await failedReadAndRetry(page, request, 'fail');
});
test('a first read without an answer leaves the why to the connection bar and retries', async ({ page, request }) => {
  test.setTimeout(30_000);
  await failedReadAndRetry(page, request, 'drop');
});
test('a session opened before shows what it showed while the read brings it up to date', async ({ page, request }) => {
  test.setTimeout(30_000);
  await returnShowsLastContent(page, request);
});
test('the composer\'s model and permission show while the history is read; a queued message waits for the history', async ({ page, request }) => {
  test.setTimeout(30_000);
  await composerLineBesideHistory(page, request);
});
test('typing and pressing Enter while history is loading queues the message until history arrives while pickers stay disabled', async ({ page, request }) => {
  test.setTimeout(30_000);
  await sendWhileHistoryLoads(page, request);
});
