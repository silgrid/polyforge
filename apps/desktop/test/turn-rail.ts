// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/session-view.css, packages/ui/src/session/TurnRail.tsx
// Shared by session-turn-rail.spec.ts (desktop) and mobile-turn-rail.spec.ts (phones): the turn rail at the session's right
// edge (「会话轮次」, a marker per prompt). On a desktop 70% of the 13 px it had (owner 2026-12-04), its dots 4 px and the
// current turn's 7 px; on a phone (≤700 px) as wide as the current turn's dot, the dots one size smaller (owner 2026-12-05),
// and under a finger a marker also takes taps over the transcript's right gutter, where no text runs. Every marker is named
// (「第 n 轮：…」) in its label and its tooltip, and the dock stays centred on the message column beside the rail.
import { expect } from '@playwright/test';
import type { Locator, Page, TestInfo } from '@playwright/test';
import { text } from './actions-chips.ts';

/**
 * The rail as each width shows it: its width beside its 1 px line, a marker's dot, the current turn's dot, and how wide
 * a marker takes taps, from the rail's right edge.
 */
export const railLook = {
  // --session-rail-width 9.1 px with the line (70% of 13 px); a marker takes taps on itself only.
  desktop: { width: 8.1, dot: 4, current: 7, reach: 8.1 },
  // --session-rail-width 7 px with the line; a marker also takes taps over the line and the transcript's 16 px gutter.
  phone: { width: 6, dot: 3, current: 6, reach: 23 },
} as const;
export type RailLook = typeof railLook[keyof typeof railLook];

export const rail = (page: Page) => page.getByRole('navigation', { name: '会话轮次' });

/** The rail `look.width` wide beside its line, nothing in it cut or scrolling sideways, every marker named and as wide as the rail. */
export async function checkTurnRail(page: Page, look: RailLook, turns: string[], pixels = false) {
  const nav = rail(page);
  await expect(nav).toBeVisible();
  const markers = nav.getByRole('button');
  await expect(markers).toHaveCount(turns.length);
  const box = (await nav.boundingBox())!;
  const line = await nav.evaluate(el => parseFloat(getComputedStyle(el).borderInlineStartWidth));
  expect(line, 'the rail keeps its 1 px line').toBe(1);
  expect(Math.abs(box.width - line - look.width), `rail ${box.width - line}px beside its line, ${look.width}px wanted`).toBeLessThanOrEqual(0.25);
  const fit = await nav.evaluate(el => ({ scrollers: [el, el.querySelector('ol')!].map(node => ({ scroll: node.scrollWidth, client: node.clientWidth })),
    buttons: [...el.querySelectorAll('button')].map(button => ({ scroll: button.scrollWidth, left: button.getBoundingClientRect().left,
      width: button.getBoundingClientRect().width, after: parseFloat(getComputedStyle(button, '::after').width) })) }));
  for (const scroller of fit.scrollers) expect(scroller.scroll, 'the rail does not scroll sideways').toBeLessThanOrEqual(scroller.client);
  for (const [n, button] of fit.buttons.entries()) {
    expect(button.scroll, `marker ${n} overflows`).toBeLessThanOrEqual(Math.ceil(button.width));
    expect(Math.abs(button.left - box.x - line), `marker ${n} starts at the line`).toBeLessThanOrEqual(0.25);
    expect(Math.abs(button.width - look.width), `marker ${n} fills the rail`).toBeLessThanOrEqual(0.25);
    // A session opens at its latest turn.
    expect(button.after, `marker ${n} dot`).toBe(n === turns.length - 1 ? look.current : look.dot);
  }
  for (const [n, value] of turns.entries()) {
    const label = `第 ${n + 1} 轮：${value}`;
    await expect(markers.nth(n)).toHaveAttribute('aria-label', label);
    await expect(markers.nth(n)).toHaveAttribute('title', label);
  }
  // A marker still jumps to its turn and marks it current, with the bigger dot inside the rail.
  await markers.last().click();
  await expect(markers.last()).toHaveAttribute('aria-current', 'location');
  const current = await markers.last().evaluate(el => ({ width: el.getBoundingClientRect().width,
    after: parseFloat(getComputedStyle(el, '::after').width), height: parseFloat(getComputedStyle(el, '::after').height) }));
  expect(current.after).toBe(look.current);
  expect(current.height).toBe(look.current);
  expect(current.after).toBeLessThanOrEqual(current.width);
  if (pixels) {
    // As drawn: each dot its size across its middle row and centred in the rail beside the line. The 3 px dot's 1.5 px on
    // each side of a 6 px rail falls between whole CSS pixels, which this Chromium snaps to (2–5 px): half a pixel is allowed.
    const centre = box.x + line + look.width / 2;
    for (const [marker, size] of [[markers.first(), look.dot], [markers.last(), look.current]] as const) {
      const run = await dotRun(page, marker);
      expect(Math.abs(run.right - run.left - size), `dot ${run.right - run.left}px across, ${size}px wanted`).toBeLessThanOrEqual(0.5);
      expect(Math.abs((run.left + run.right) / 2 - centre), `${size}px dot drawn ${run.left - box.x - line}–${run.right - box.x - line}px across the rail`).toBeLessThanOrEqual(0.5);
    }
  }
  // The dock leaves the rail's width free, so the composer stays centred on the message column.
  const centred = await page.evaluate(() => {
    const transcript = document.querySelector('.session-transcript')!.getBoundingClientRect();
    const column = document.querySelector('.session-dock-column')!.getBoundingClientRect();
    return Math.abs((transcript.left + transcript.right) / 2 - (column.left + column.right) / 2);
  });
  expect(centred, 'composer centred on the thread').toBeLessThanOrEqual(1);
}

/**
 * Where a marker's dot shows across the marker's middle row, in CSS px from the viewport's left: the screenshot of the
 * marker decoded in the page (no image library), its pixels nearer the dot's colour than the marker's own background.
 */
async function dotRun(page: Page, marker: Locator) {
  const box = (await marker.boundingBox())!;
  const png = (await page.screenshot({ clip: box, animations: 'disabled' })).toString('base64');
  const dot = await marker.evaluate(el => getComputedStyle(el).color);
  const run = await page.evaluate(async ({ png, dot }) => {
    const bytes = Uint8Array.from(atob(png), char => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d')!;
    context.drawImage(bitmap, 0, 0);
    const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
    const at = (x: number, y: number) => [...pixels.subarray((y * bitmap.width + x) * 4, (y * bitmap.width + x) * 4 + 3)];
    const distance = (a: number[], b: number[]) => a.reduce((sum, value, index) => sum + (value - b[index]) ** 2, 0);
    const colour = dot.match(/\d+/g)!.slice(0, 3).map(Number);
    // The marker's background two device pixels under its top edge, over the dot's middle column.
    const background = at(Math.floor(bitmap.width / 2), 2);
    const row = Math.floor(bitmap.height / 2);
    const shown = [...Array(bitmap.width).keys()].filter(x => distance(at(x, row), colour) < distance(at(x, row), background));
    return { first: shown[0] ?? 0, end: (shown.at(-1) ?? -1) + 1, width: bitmap.width };
  }, { png, dot });
  const scale = run.width / box.width;
  return { left: box.x + run.first / scale, right: box.x + run.end / scale };
}

/**
 * A tap `look.reach` px left of the rail's right edge still lands on the marker there, never past the transcript's content
 * edge: messages, tool cards and code blocks keep their right edge clear of the rail and its reach, and stay theirs to tap
 * (and so to select). Where the reach is wider than the rail, the strip below the last marker is the thread's again.
 */
export async function checkRailReach(page: Page, look: RailLook) {
  const nav = rail(page);
  const markers = nav.getByRole('button');
  const box = (await nav.boundingBox())!;
  const edge = box.x + box.width - look.reach;
  const first = (await markers.first().boundingBox())!;
  const y = first.y + first.height / 2;
  const hit = (x: number, at = y) => page.evaluate(({ x, at }) => {
    const element = document.elementFromPoint(x, at);
    return element?.closest('.session-turn-rail button')?.getAttribute('aria-label')
      ?? (element?.closest('.session-thread') ? 'thread' : element?.closest('.session-turn-rail') ? 'rail' : element?.tagName);
  }, { x, at });
  // Chromium hit-tests whole pixels, so each probe stands 1.5 px inside or outside the reach.
  const label = await markers.first().getAttribute('aria-label');
  expect(await hit(edge + 1.5), `a tap ${look.reach}px left of the rail's edge reaches the marker`).toBe(label);
  expect(await hit(edge - 1.5), 'past its reach a tap is not the marker\'s').not.toBe(label);
  // A real tap (a click without touch) there jumps to the turn, the marker current and the turn focused.
  const touch = await page.evaluate(() => matchMedia('(pointer: coarse)').matches);
  await (touch ? page.touchscreen.tap(edge + 1.5, y) : page.mouse.click(edge + 1.5, y));
  await expect(markers.first()).toHaveAttribute('aria-current', 'location');
  const target = await markers.first().getAttribute('aria-controls');
  await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe(target);
  // The reach ends where the transcript's content does: no message, tool card or code block under it.
  const content = await page.evaluate(() => {
    const transcript = document.querySelector('.session-transcript')!;
    const thread = document.querySelector('.session-thread')!;
    const right = transcript.getBoundingClientRect().right - parseFloat(getComputedStyle(transcript).paddingInlineEnd);
    const blocks = [...transcript.querySelectorAll<HTMLElement>('.session-message, details.session-tool, .session-code')].map(el => {
      // Into the middle of the history, scrolling the history only (scrollIntoView would also move the clipped frames
      // around it).
      const view = thread.getBoundingClientRect();
      thread.scrollTop += el.getBoundingClientRect().top - view.top - view.height / 2;
      const rect = el.getBoundingClientRect();
      const probe = document.elementFromPoint(rect.right - 1, rect.top + Math.min(rect.height / 2, 12));
      return { name: `${el.className.split(' ')[0]} ${el.textContent!.slice(0, 12)}`, right: rect.right, own: Boolean(probe && el.contains(probe)) };
    });
    return { right, blocks };
  });
  expect(edge, 'the reach stops at the transcript\'s content edge').toBeGreaterThanOrEqual(content.right - 0.25);
  for (const block of content.blocks) {
    expect(block.right, `${block.name} ends inside the content`).toBeLessThanOrEqual(content.right + 0.25);
    expect(box.x - block.right, `${block.name} keeps the gutter before the rail`).toBeGreaterThanOrEqual(15.75);
    expect(block.own, `${block.name} takes a tap at its right edge`).toBe(true);
  }
  // Below the markers the strip is the thread's: the history still scrolls under a finger there.
  const last = (await markers.last().boundingBox())!;
  const below = last.y + last.height + 20;
  if (look.reach > look.width + 1 && below < box.y + box.height) expect(await hit(edge + 1.5, below)).toBe('thread');
}

/**
 * A thread of `count` turns that fills the rail past its height: the fixture's two turns, its first turn's reply before the
 * answer with a tool card after it, its second answer with a code block too long for the screen, then short turns.
 */
export function longThread(count: number) {
  const tool = { type: 'tool', toolKey: 'c0ffee00-0000-4000-8000-0000000000b1', toolName: 'bash', args: { command: 'grep -rn turn-rail apps/desktop/src' } };
  const history: object[] = [text('user', '第一问', 1), text('assistant', '先查一下', 2), tool,
    { ...tool, ended: true, isError: false, output: 'packages/ui/src/session/session-view.css:107:.session-turn-rail {' },
    text('assistant', '查完了', 3), text('user', '第二问', 4),
    text('assistant', `第二答\n\n\`\`\`ts\nconst rail = document.querySelector('.session-turn-rail')!.getBoundingClientRect(); // ${'很长'.repeat(20)}\n\`\`\``, 5)];
  for (let n = 3; n <= count; n++) history.push(text('user', `第 ${n} 问`, 5 + n), text('assistant', `第 ${n} 答`, 5 + n));
  return history;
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
