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

/** The reads `matches` names get no answer until `restore`; the connection bar says so and the rest of the page keeps its answers. */
export async function outage(page: Page, matches: (url: URL) => boolean) {
  let down = true;
  await page.route(matches, route => down ? route.abort('internetdisconnected') : route.fallback());
  return {
    /** The read `open` starts failed, and the page had time to say so. */
    async during(open: () => Promise<void>) {
      const failed = page.waitForEvent('requestfailed', { predicate: request => matches(new URL(request.url())) });
      await open();
      await failed;
      await page.waitForTimeout(500);
    },
    restore() { down = false; },
  };
}
