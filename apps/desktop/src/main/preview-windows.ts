// What a host page's new windows become besides a 网页 tab (index.ts): one window for each preview address the host page
// opens, and the system browser for a page off the host. Keep this module free of Electron runtime imports: index.ts
// hands it the windows and the browser, the tests stand-ins.
import type { BrowserWindow } from 'electron';

/** The window's part this module uses. */
type PageWindow = Pick<BrowserWindow, 'show' | 'focus' | 'loadURL'> & {
  once(event: 'closed', listener: () => void): unknown;
  readonly webContents: Pick<BrowserWindow['webContents'], 'getURL' | 'reload'>;
};

/** The same page through the host origin or its preview origin (the host sends the one on to the other). */
function addressKey(origin: string, address: string): string | undefined {
  const url = URL.parse(address);
  return url ? `${origin} ${url.pathname}${url.search}${url.hash}` : undefined;
}

/**
 * One window for each host and full address: opened again, its window comes to the front with the page loaded anew,
 * until that window closes.
 */
export function createPreviewWindows() {
  const windows = new Map<string, PageWindow>();
  return {
    open(origin: string, address: string, create: () => PageWindow): void {
      const key = addressKey(origin, address);
      if (!key) return;
      const shown = windows.get(key);
      if (shown) {
        // Its page may have moved on; `loadURL` of the address it is at would only scroll to a fragment.
        if (addressKey(origin, shown.webContents.getURL()) === key) shown.webContents.reload();
        else void shown.loadURL(address);
        shown.show();
        shown.focus();
        return;
      }
      const window = create();
      windows.set(key, window);
      window.once('closed', () => { windows.delete(key); });
    },
  };
}

/** `open` at most once a second: a script that opens links in a loop opens one. */
export function oncePerSecond(open: (address: string) => void, now: () => number = Date.now): (address: string) => void {
  let last = -Infinity;
  return address => {
    if (now() - last < 1_000) return;
    last = now();
    open(address);
  };
}
