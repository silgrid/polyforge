// carries: apps/desktop/src/renderer/app-shell.css, packages/ui/src/kit/desktop-surfaces.css
// A press in a drag region never reaches the page, and a browser has none: ask where a press would land.
import type { Locator, Page } from '@playwright/test';

export type Point = { x: number; y: number };

export async function centre(target: Locator): Promise<Point> {
  const box = (await target.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

export function regionAt(page: Page, point: Point, { underneath = false } = {}): Promise<string> {
  return page.evaluate(({ x, y, underneath }) => {
    const marks = (item: Element) => {
      const value = getComputedStyle(item).getPropertyValue('-webkit-app-region');
      const rect = item.getBoundingClientRect();
      return (value === 'drag' || value === 'no-drag') && item.checkVisibility() &&
        x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
    };
    const top = [...document.querySelectorAll('dialog:modal')];
    const inPage = [...document.querySelectorAll('*')].filter(item => !top.some(dialog => dialog.contains(item)) && marks(item));
    const layered = underneath ? [] : top.flatMap(dialog => [dialog, ...dialog.querySelectorAll('*')].filter(marks));
    const last = [...inPage, ...layered].at(-1);
    return last ? getComputedStyle(last).getPropertyValue('-webkit-app-region') : 'none';
  }, { ...point, underneath });
}
