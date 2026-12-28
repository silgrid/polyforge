import type { BrowserWindow } from 'electron';

type PageWindow = Pick<BrowserWindow, 'show' | 'focus' | 'loadURL'> & {
  once(event: 'closed', listener: () => void): unknown;
  readonly webContents: Pick<BrowserWindow['webContents'], 'getURL' | 'reload'> & {
    once(event: 'did-stop-loading', listener: () => void): unknown;
  };
};

function parts(address: string): { page: string; hash: string } | undefined {
  const url = URL.parse(address);
  return url ? { page: `${url.pathname}${url.search}`, hash: url.hash } : undefined;
}

/** Loading an address whose page is already there only scrolls to its fragment: reload first, then the fragment. */
function loadAnew(window: PageWindow, address: string, { page, hash }: { page: string; hash: string }): void {
  const at = parts(window.webContents.getURL());
  if (at?.page !== page || (!hash && at.hash)) return void window.loadURL(address);
  window.webContents.reload();
  if (hash) window.webContents.once('did-stop-loading', () => void window.loadURL(address));
}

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

export function oncePerSecond(open: (address: string) => void, now: () => number = Date.now): (address: string) => void {
  let last = -Infinity;
  return address => {
    if (now() - last < 1_000) return;
    last = now();
    open(address);
  };
}
