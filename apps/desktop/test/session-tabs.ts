// carries: packages/ui/src/session/SessionPanes.tsx, packages/ui/src/session/tab-drag.ts, packages/ui/src/session/session-panes.css
// Shared by session-panes.spec.ts (desktop), mobile-chrome-height.spec.ts and mobile-journey.spec.ts (phones): the
// session tabs narrower (owner 2026-12-05: one was up to 374 px in a 1700 px window; the short 「你好，帮我查下天气」
// was the right width). A tab is at most 180 px on a desktop and 140 px on a phone at interface scale 1, and grows with
// the scale like its 12 px type; a shorter title keeps its own width. No session icon before the title (its full text stays in the tooltip); the close
// 「×」 stays.
import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

export const longTitles = ['把 dev.30 的会话标签栏改窄，并去掉每个标签前面的会话图标，桌面与手机都要', 'Review the integration branch before the release candidate goes out'];

/** The fixture's extra sessions (fixture.mjs reset `sessions`) for `titles`, in the default workspace. */
export const tabSessions = (titles: string[]) => titles.map((name, index) => ({ id: `tab-${index}`, name, cwd: '/fixture/work' }));

/** The interface scale (shell-preferences.ts uiScale: 界面字号 / 12) set directly, as one more font size would. */
export const setScale = (page: Page, scale: number) =>
  page.evaluate(value => document.documentElement.style.setProperty('--pf-ui-scale', String(value)), scale);

/**
 * `pane`'s tabs, one per title in order, every title but the last long: those are `max` px wide and cut with an
 * ellipsis, the last keeps its own narrower width uncut. No tab has an icon before its title; each keeps its 「×」.
 * Returns the last tab's width.
 */
export async function checkTabs(pane: Locator, titles: string[], max: number, step: string) {
  const rows = await pane.locator('.pane-tab').evaluateAll(tabs => tabs.map(tab => {
    const select = tab.querySelector('.pane-tab-select')!;
    const text = select.querySelector('.pane-tab-title')!;
    return {
      tooltip: select.getAttribute('title'), width: tab.getBoundingClientRect().width, cut: text.scrollWidth > text.clientWidth,
      ellipsis: getComputedStyle(text).textOverflow, icons: select.querySelectorAll('svg, .shell-icon').length,
      close: tab.querySelectorAll('.pane-tab-close .shell-icon').length,
    };
  }));
  expect(rows.map(row => row.tooltip), step).toEqual(titles);
  for (const row of rows) {
    const name = `${step}: ${row.tooltip}`;
    expect(row.icons, name).toBe(0);
    expect(row.close, name).toBe(1);
    expect(row.ellipsis, name).toBe('ellipsis');
  }
  const short = rows.at(-1)!;
  for (const row of rows.slice(0, -1)) {
    expect(row.cut, `${step}: ${row.tooltip}`).toBe(true);
    expect(Math.round(row.width), `${step}: ${row.tooltip}`).toBe(max);
  }
  expect(short.cut, step).toBe(false);
  expect(short.width, step).toBeLessThan(max - 10);
  return short.width;
}

/**
 * Takes `tab` by its title and carries it to `to`, still held: the caller looks, then calls the returned release. With
 * `hold` a finger does it, resting that many ms before it moves, as the browser delivers it (touch, no mouse).
 */
export async function dragTab(page: Page, tab: Locator, to: { x: number; y: number }, hold?: number): Promise<() => Promise<void>> {
  const box = (await tab.boundingBox())!;
  const from = { x: box.x + 20, y: box.y + box.height / 2 };
  if (hold === undefined) {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 6 });
    return () => page.mouse.up();
  }
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
  await page.waitForTimeout(hold);
  for (let step = 1; step <= 15; step++) {
    const point = { x: from.x + (to.x - from.x) * step / 15, y: from.y + (to.y - from.y) * step / 15 };
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point] });
    await page.waitForTimeout(16);
  }
  return async () => {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await cdp.detach();
  };
}
