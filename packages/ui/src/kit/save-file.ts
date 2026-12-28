// In a phone app that offers saveFile the app saves it; everywhere else (a browser, a Mac app with its save panel,
// main/host-downloads.ts, a phone app without it) an <a download> hands it to the browser's downloads.
import type { AppFileResult, AppFileSource, PageBridge } from './page-bridge.ts';

type FileBridge = Pick<Partial<PageBridge>, 'saveFile' | 'readClipboard'>;
const appBridge = (): FileBridge | undefined => (window as Window & { polyforgeClient?: FileBridge }).polyforgeClient;

/** How long a saved blob's URL stays valid; the browser's download (the Mac app's save panel too) has the data by then. */
export const blobLifetimeMs = 60_000;

/** 'browser': its downloads own it from there. */
export type SaveOutcome = { ok: true; via: 'browser' | 'app' } | Extract<AppFileResult, { ok: false }>;

export type SaveOptions = {
  /** Inside an open modal dialog, as the page behind it is inert. Default: the body. */
  container?: Element;
  bridge?: FileBridge;
};

/** Where a phone app has none, a save would go nowhere. */
export const appSavesFiles = (bridge: FileBridge | undefined = appBridge()) => typeof bridge?.saveFile === 'function';

/**
 * Saves `source` (a route of this page's host, or bytes) as `name`; `mime` is its type ('' = the host's). Only a phone app's
 * failure comes back as `ok: false` (its sentence in `message`); a cancelled share sheet is code 'cancelled'.
 */
export async function saveFile(source: AppFileSource, name: string, mime: string, options: SaveOptions = {}): Promise<SaveOutcome> {
  const app = options.bridge ?? appBridge();
  if (typeof app?.saveFile === 'function') {
    const result = await app.saveFile(source, name, mime);
    return result.ok ? { ok: true, via: 'app' } : result;
  }
  const container = options.container ?? document.body;
  const doc = container.ownerDocument;
  const url = 'url' in source ? source.url : URL.createObjectURL(source.bytes);
  const link = doc.createElement('a');
  link.href = url;
  link.download = name;
  link.hidden = true;
  container.append(link);
  try { link.click(); }
  finally {
    link.remove();
    if (!('url' in source)) setTimeout(() => URL.revokeObjectURL(url), blobLifetimeMs);
  }
  return { ok: true, via: 'browser' };
}

export function clipboardReadable(bridge: FileBridge | undefined = appBridge(), nav: Navigator = navigator): boolean {
  return typeof bridge?.readClipboard === 'function' || typeof nav.clipboard?.readText === 'function';
}

/**
 * An empty string when the phone app finds no text or may not read it now; navigator.clipboard.readText throws when the
 * browser refuses.
 */
export async function readClipboardText(bridge: FileBridge | undefined = appBridge(), nav: Navigator = navigator): Promise<string> {
  if (typeof bridge?.readClipboard === 'function') return (await bridge.readClipboard())?.text ?? '';
  return nav.clipboard.readText();
}
