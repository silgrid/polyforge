// carries: apps/client/src/renderer/SessionView.tsx, apps/client/src/renderer/HistorySkeleton.tsx, apps/client/src/renderer/history-cache.ts, apps/client/src/renderer/session-view.css, apps/client/src/shared/pi-web.ts, apps/client/src/shared/workstation.ts
// Opening a session on a phone, once per phone width (history-open.ts); session-history-open.spec.ts on a desktop.
import { test } from '@playwright/test';
import { composerLineBesideHistory, failedReadAndRetry, returnShowsLastContent, skeletonThenLatestRows } from './history-open.ts';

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
