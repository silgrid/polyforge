// carries: v0.3.0/client/src/renderer/app-shell.css, v0.3.0/client/src/renderer/desktop-surfaces.css
// The Mac app's inset title bar (app-shell.css): a press in a drag region moves the window and never reaches the page,
// and a browser has no drag regions, so a spec asks where a press would land instead of clicking.
import type { Locator, Page } from '@playwright/test';

export type Point = { x: number; y: number };

/** The centre of an element's box, in the viewport. */
export async function centre(target: Locator): Promise<Point> {
  const box = (await target.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/**
 * The title-bar region a press at `point` lands in, as Chromium (Electron) decides it: only elements whose own
 * -webkit-app-region is drag or no-drag mark a region (it is not inherited), and a later one wins where they overlap —
 * the page in tree order, then the top layer (open modal dialogs; nested ones come later in the tree). 'drag' moves
 * the window; 'none' and 'no-drag' reach the page. `underneath` leaves the top layer out: what the page alone gives there.
 * Not modelled: a modal <dialog> element marked itself frees the whole window in Electron (measured, 45.5), so the specs
 * keep dialogs unmarked and mark their head band (desktop-surfaces.css).
 */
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
