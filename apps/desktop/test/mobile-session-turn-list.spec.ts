// carries: packages/ui/src/session/TurnRail.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/session-history.ts, packages/ui/src/session/session-view.css, packages/ui/src/session/connection/index.ts, packages/ui/src/kit/browser/host-connection.ts, packages/contract/src/wire/client/page-client.ts
// The same table of turns as on a desktop (turn-list.ts, session-turn-list.spec.ts). Where a return finds the thread
// does not depend on the width: at 390 alone.
import { expect, test } from '@playwright/test';
import { count, expectCurrent, expectRail, jumpToUnloaded, openList, returnDrawsWhatIsRead, returnKeepsAnOpenedProcess, returnKeepsATurnsEnd, returnKeepsThePlaceAsRowsCome } from './turn-list.ts';

test('the rail lists the desktop\'s turns, and an unloaded one is reached', async ({ page, request }) => {
  test.setTimeout(60_000);
  const history = await openList(page, request);
  await expectRail(page, count);
  await expectCurrent(page, count);
  await jumpToUnloaded(page, history);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  expect(await page.locator('.session-thread').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
});

test('a return to the session draws what is being read, not all that was @phone-390-only', async ({ page, request }) => {
  await returnDrawsWhatIsRead(page, await openList(page, request));
});

test('a return to the calls that end a turn finds them where they were @phone-390-only', async ({ page, request }) => {
  await returnKeepsATurnsEnd(page, await openList(page, request));
});

test('a return finds the message being read where it was as newer and earlier rows come together @phone-390-only', async ({ page, request }) => {
  await returnKeepsThePlaceAsRowsCome(page, await openList(page, request, { shortEnd: count }));
});

test('a return to the calls of an opened process finds them where they were @phone-390-only', async ({ page, request }) => {
  await openList(page, request, { shortEnd: count, thinking: true });
  await returnKeepsAnOpenedProcess(page);
});
