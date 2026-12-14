// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/HistorySkeleton.tsx, packages/ui/src/session/history-cache.ts, packages/ui/src/session/session-view.css, packages/ui/src/kit/requests/page-transport.ts, packages/contract/src/wire/client/page-client.ts, packages/ui/src/session/connection/index.ts
// The skeleton's fit runs at each width; state-only reads at 390 (history-open.ts); session-history-open.spec.ts on desktop.
import { test } from '@playwright/test';
import { composerLineBesideHistory, failedReadAndRetry, returnShowsLastContent, skeletonThenLatestRows } from './history-open.ts';

test('opening a session shows its shape at once, says a slow read, then the latest rows and the earlier ones on scroll', async ({ page, request }) => {
  test.setTimeout(30_000);
  await skeletonThenLatestRows(page, request);
});
test('a first read the host refused says why and retries, never an empty session @phone-390-only', async ({ page, request }) => {
  test.setTimeout(30_000);
  await failedReadAndRetry(page, request, 'fail');
});
test('a first read without an answer leaves the why to the connection bar and retries @phone-390-only', async ({ page, request }) => {
  test.setTimeout(30_000);
  await failedReadAndRetry(page, request, 'drop');
});
test('a session opened before shows what it showed while the read brings it up to date @phone-390-only', async ({ page, request }) => {
  test.setTimeout(30_000);
  await returnShowsLastContent(page, request);
});
test('the composer\'s model and permission show while the history is read; a queued message waits for the history @phone-390-only', async ({ page, request }) => {
  test.setTimeout(30_000);
  await composerLineBesideHistory(page, request);
});
