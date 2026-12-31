// carries: apps/desktop/src/renderer/tokens.css, apps/desktop/src/renderer/style.css, packages/ui/src/kit/desktop-surfaces.css
import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

export type Finger = { box: number; reach?: number; wide?: number; across?: number; font?: string };
export const button: Finger = { box: 32, reach: 44 };
export const iconButton: Finger = { box: 32, reach: 44, wide: 44, across: 32 };

const measure = (target: Locator) => target.evaluate(node => {
  const mine = (x: number, y: number) => { const hit = document.elementFromPoint(x, y); return !!hit && (node.contains(hit) || (hit instanceof HTMLLabelElement && hit.contains(node))); };
  const read = () => {
    const { left, top, width, height } = node.getBoundingClientRect();
    const x = left + width / 2, y = top + height / 2;
    const run = (dx: number, dy: number) => { let n = 0; while (n < 120 && mine(x + dx * (n + .5), y + dy * (n + .5))) n++; return n; };
    return { height, width, reach: run(0, -1) + run(0, 1), wide: run(-1, 0) + run(1, 0), font: getComputedStyle(node).fontSize, near: top < 60 || top + height > innerHeight - 60 };
  };
  const found = read();
  if (found.reach >= (found.near ? 43 : 1)) return found;
  node.scrollIntoView({ block: 'center', inline: 'center' });
  return read();
});

export async function expectFinger(target: Locator, { box, reach = box, wide, across, font }: Finger) {
  await expect(target).toBeVisible();
  await expect(async () => {
    const found = await measure(target);
    expect(Math.abs(found.height - box), `${target} is painted ${found.height} tall, not ${box}`).toBeLessThanOrEqual(.5);
    expect(Math.abs(found.reach - reach), `${target} is hit over ${found.reach}, not ${reach}`).toBeLessThanOrEqual(1);
    if (wide !== undefined) expect(found.wide, `${target}: the width hit`).toBeGreaterThanOrEqual(wide - 1);
    if (across !== undefined) expect(Math.abs(found.width - across), `${target} is painted ${found.width} wide, not ${across}`).toBeLessThanOrEqual(.5);
    if (font !== undefined) expect(found.font, `${target}: its text`).toBe(font);
  }).toPass({ timeout: 10_000 });
}

export async function longPress(page: Page, target: Locator, position: { x: number; y: number }) {
  const box = (await target.boundingBox())!;
  const point = { x: box.x + position.x, y: box.y + position.y };
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await page.waitForTimeout(700);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

export async function missed(root: Locator, name = '') {
  const found: string[] = [];
  for (const control of await root.locator('button, summary, select, textarea, input:not([type="checkbox"], [type="radio"], [type="range"], [type="file"]), .pf-inline-segments label').all()) {
    if (!await control.isVisible()) continue;
    const { height, reach } = await measure(control);
    const field = await control.evaluate(node => node.matches('input, select, textarea, [aria-haspopup]'));
    const least = await control.evaluate(node => node.matches('.desktop-dialog-close')) ? 40 : 43;
    if (field ? height < 35.5 : height < 27.5 || reach < least) found.push(`${name} ${await control.evaluate(node => node.ariaLabel || node.textContent?.trim().slice(0, 20) || node.className)}: ${height} tall, hit over ${reach}`);
  }
  return found;
}

export async function expectTaps(targets: Locator[], reach: number) {
  const page = targets[0]!.page();
  await page.evaluate(() => {
    const seen = window as unknown as { tapped?: Element; tapsEnd: AbortController };
    seen.tapsEnd = new AbortController();
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'click']) addEventListener(type, event => {
      event.stopImmediatePropagation();
      if (!type.startsWith('touch')) event.preventDefault();
      if (type === 'click') seen.tapped ??= event.target as Element;
    }, { capture: true, passive: false, signal: seen.tapsEnd.signal });
  });
  for (const target of targets) for (const side of [-1, 1]) {
    const { x, y, width, height } = (await target.boundingBox())!;
    await page.evaluate(() => { delete (window as unknown as { tapped?: Element }).tapped; });
    await page.touchscreen.tap(x + width / 2, y + height / 2 + side * (reach / 2 - 2));
    await expect.poll(() => target.evaluate(node => {
      const { tapped } = window as unknown as { tapped?: Element };
      return !tapped ? 'no click' : node.contains(tapped) ? 'this' : tapped.closest('button, label, a')?.textContent ?? tapped.className;
    }), { message: `${target}, tapped ${side < 0 ? 'over' : 'under'} its box` }).toBe('this');
  }
  await page.evaluate(() => (window as unknown as { tapsEnd: AbortController }).tapsEnd.abort());
}

export const ink = (target: Locator) => target.evaluate(node => {
  const range = document.createRange(), texts = document.createTreeWalker(node, NodeFilter.SHOW_TEXT), rects: DOMRect[] = [];
  while (texts.nextNode()) {
    range.selectNodeContents(texts.currentNode);
    rects.push(...[...range.getClientRects()].filter(({ width }) => width > 0));
  }
  return { left: rects[0]!.left, top: rects[0]!.top, bottom: Math.max(...rects.map(rect => rect.bottom)), lines: new Set(rects.map(({ top }) => Math.round(top))).size };
});
export const bare = (target: Locator) => target.evaluate(node => {
  const { backgroundColor, borderTopWidth, borderBottomWidth, borderLeftWidth } = getComputedStyle(node);
  return backgroundColor === 'rgba(0, 0, 0, 0)' && [borderTopWidth, borderBottomWidth, borderLeftWidth].every(width => width === '0px');
});
