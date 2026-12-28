// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/session-view.css
import { expect, test } from '@playwright/test';
import { openThread, thread } from './actions-chips.ts';
import { checkRailReach, checkTurnRail, longThread, rail, railLook } from './turn-rail.ts';

test('browser: the turn rail is a pixel wider than the current dot, its dots one size smaller, centred and named', async ({ page, request }) => {
  await openThread(page, request);
  await checkTurnRail(page, railLook.phone, ['第一问', '第二问'], true);
});

test('browser: a tap over the transcript\'s gutter reaches the marker, the content clear of it, the list scrolling in the rail',
  async ({ page, request }) => {
    await openThread(page, request, longThread(30));
    for (const block of ['details.session-tool', '.session-code']) await expect(thread(page).locator(block)).toHaveCount(1);
    await checkRailReach(page, railLook.phone);
    const list = rail(page).locator('ol');
    const fit = await list.evaluate(el => ({ scroll: el.scrollHeight, client: el.clientHeight,
      bottom: el.getBoundingClientRect().bottom, rail: el.parentElement!.getBoundingClientRect().bottom }));
    expect(fit.scroll, 'the list overflows the rail').toBeGreaterThan(fit.client);
    expect(fit.bottom, 'the list ends with the rail').toBeLessThanOrEqual(fit.rail + 0.5);
    await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
    const last = rail(page).getByRole('button').last();
    const box = (await last.boundingBox())!;
    expect(box.y + box.height, 'the last marker scrolled into the rail').toBeLessThanOrEqual(fit.rail + 0.5);
    const edge = (await rail(page).boundingBox())!;
    await page.touchscreen.tap(edge.x + edge.width - railLook.phone.reach + 1.5, box.y + box.height / 2);
    await expect(last).toHaveAttribute('aria-current', 'location');
  });
