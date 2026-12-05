// carries: apps/client/src/renderer/SessionView.tsx, apps/client/src/renderer/session-view.css
// Shared by session-turn-rail.spec.ts (desktop) and mobile-turn-rail.spec.ts (phones): the turn rail at the session's right
// edge (「会话轮次」, a marker per prompt) 30% narrower (owner 2026-12-04): 70% of the 13 px it had on a desktop and of the
// 16 px on a phone (≤700 px), its markers whole, their names (「第 n 轮：…」) in the label and the tooltip, and the dock
// still centred on the message column beside it.
import { expect } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';

/** The rail's width before (lanes/D29/UIPOL, base c0b0cade: --session-rail-width, border-box). */
export const railBefore = { desktop: 13, phone: 16 };
/** The current turn's marker: a 7 px dot. */
const dot = 7;

export const rail = (page: Page) => page.getByRole('navigation', { name: '会话轮次' });

/** The rail at 70% of `before`, nothing in it cut or scrolling sideways, every marker named and wide enough for its dot. */
export async function checkTurnRail(page: Page, before: number, turns: string[]) {
  const nav = rail(page);
  await expect(nav).toBeVisible();
  const markers = nav.getByRole('button');
  await expect(markers).toHaveCount(turns.length);
  const box = (await nav.boundingBox())!;
  expect(Math.abs(box.width - before * 0.7), `rail ${box.width}px, 70% of ${before}px`).toBeLessThanOrEqual(0.25);
  const fit = await nav.evaluate(el => ({ scroll: el.scrollWidth, client: el.clientWidth,
    buttons: [...el.querySelectorAll('button')].map(button => ({ scroll: button.scrollWidth, width: button.getBoundingClientRect().width,
      after: parseFloat(getComputedStyle(button, '::after').width) })) }));
  expect(fit.scroll, 'the rail does not scroll sideways').toBeLessThanOrEqual(fit.client);
  for (const [n, button] of fit.buttons.entries()) {
    expect(button.scroll, `marker ${n} overflows`).toBeLessThanOrEqual(Math.ceil(button.width));
    expect(button.width, `marker ${n} holds the current turn's dot`).toBeGreaterThanOrEqual(dot);
    expect(button.after, `marker ${n} dot`).toBeLessThanOrEqual(button.width);
  }
  for (const [n, text] of turns.entries()) {
    const label = `第 ${n + 1} 轮：${text}`;
    await expect(markers.nth(n)).toHaveAttribute('aria-label', label);
    await expect(markers.nth(n)).toHaveAttribute('title', label);
  }
  // A marker still jumps to its turn and marks it current, with the bigger dot inside the rail.
  await markers.last().click();
  await expect(markers.last()).toHaveAttribute('aria-current', 'location');
  const current = await markers.last().evaluate(el => ({ width: el.getBoundingClientRect().width,
    after: parseFloat(getComputedStyle(el, '::after').width) }));
  expect(current.after).toBe(dot);
  expect(current.after).toBeLessThanOrEqual(current.width);
  // The dock leaves the rail's width free, so the composer stays centred on the message column.
  const centred = await page.evaluate(() => {
    const transcript = document.querySelector('.session-transcript')!.getBoundingClientRect();
    const column = document.querySelector('.session-dock-column')!.getBoundingClientRect();
    return Math.abs((transcript.left + transcript.right) / 2 - (column.left + column.right) / 2);
  });
  expect(centred, 'composer centred on the thread').toBeLessThanOrEqual(1);
}

/** The whole page and the session's right edge enlarged, `<name>-<project>.png` (as actions-chips.ts shot). */
export async function railShots(page: Page, info: TestInfo, name: string) {
  const width = page.viewportSize()!.width;
  const project = info.project.name.startsWith('phone-') ? info.project.name : `${info.project.name}-${width}`;
  await page.screenshot({ path: info.outputPath(`${name}-${project}.png`), animations: 'disabled' });
  const box = (await rail(page).boundingBox())!;
  const x = Math.max(0, box.x - 150);
  await page.screenshot({ path: info.outputPath(`${name}-edge-${project}.png`), animations: 'disabled',
    clip: { x, y: box.y, width: Math.min(200, width - x), height: 160 } });
}
