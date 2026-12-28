// What a page asks its host while it shows and while it is hidden, for the specs of what reads by itself.
import type { Page, Request } from '@playwright/test';

export type PageRequest = { method: string; path: string };

/** The page's own requests to the host from now on, until `stop`. */
export function recorder(page: Page) {
  const seen: PageRequest[] = [];
  const listener = (request: Request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/')) seen.push({ method: request.method(), path });
  };
  page.on('request', listener);
  return { seen, stop: () => page.off('request', listener) };
}

/** Plays the page going to the background or coming back, as the browser reports it. */
export async function hide(page: Page, hidden: boolean) {
  await page.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value ? 'hidden' : 'visible' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}
