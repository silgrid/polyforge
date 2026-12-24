// What a host page's new windows become besides a 网页 tab (index.ts): one window for each preview address the host page
// opens, and the system browser for a page off the host. Keep this module free of Electron runtime imports: index.ts
// hands it the windows and the browser, the tests stand-ins.
import type { BrowserWindow } from 'electron';

/** The window's part this module uses. */
type PageWindow = Pick<BrowserWindow, 'show' | 'focus' | 'loadURL'> & {
  once(event: 'closed', listener: () => void): unknown;
  readonly webContents: Pick<BrowserWindow['webContents'], 'getURL' | 'reload'> & {
    once(event: 'did-stop-loading', listener: () => void): unknown;
  };
};

/**
 * An address as its page (without the fragment) and its fragment, the same through the host origin or its preview origin
 * (the host sends the one on to the other).
 */
function parts(address: string): { page: string; hash: string } | undefined {
  const url = URL.parse(address);
  return url ? { page: `${url.pathname}${url.search}`, hash: url.hash } : undefined;
}

/**
 * Loads `address` anew in `window`. Loading an address whose page is already there only scrolls to its fragment, so the
 * page reloads first and goes to the fragment once it is loaded.
 */
function loadAnew(window: PageWindow, address: string, { page, hash }: { page: string; hash: string }): void {
  const at = parts(window.webContents.getURL());
  if (at?.page !== page || (!hash && at.hash)) return void window.loadURL(address);
  window.webContents.reload();
  if (hash) window.webContents.once('did-stop-loading', () => void window.loadURL(address));
}

/**
 * One window for each host and full address: opened again, its window comes to the front with the page loaded anew,
 * until that window closes.
 */
export function createPreviewWindows() {
  const windows = new Map<string, PageWindow>();
  return {
    open(origin: string, address: string, create: () => PageWindow): void {
      const named = parts(address);
      if (!named) return;
      const key = `${origin} ${named.page}${named.hash}`;
      const shown = windows.get(key);
      if (shown) {
        loadAnew(shown, address, named);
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
