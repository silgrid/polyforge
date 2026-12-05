// The page's one way to save a file (owner Q3, dev.30 M-BRIDGE): the files panel's 「下载」, an image's 「下载」, a
// diagram's 「SVG」 and the migration kit all come here. In a phone app that offers saveFile the app saves it (Android:
// 「下载」 and its 「打开」; iPhone: the share sheet); everywhere else — a browser, a Mac app (its save panel,
// main/host-downloads.ts), a phone app before dev.30 — an <a download> hands it to the browser's downloads as before.
// Also the clipboard read behind the terminal's 「粘贴」: the phone app's readClipboard, else the browser's own.
import type { AppFileResult, AppFileSource, ClientAppBridge } from '../shared/client-app-bridge.ts';

type FileBridge = Pick<Partial<ClientAppBridge>, 'saveFile' | 'readClipboard'>;
const appBridge = (): FileBridge | undefined => (window as Window & { polyforgeClient?: FileBridge }).polyforgeClient;

/** How long a saved blob's URL stays valid; the browser's download (the Mac app's save panel too) has the data by then. */
export const blobLifetimeMs = 60_000;

/** 'browser': handed to the browser's downloads, which own it from there; 'app': the phone app saved it. */
export type SaveOutcome = { ok: true; via: 'browser' | 'app' } | Extract<AppFileResult, { ok: false }>;

export type SaveOptions = {
  /** Where the <a download> goes: inside an open modal dialog, as the page behind it is inert. Default: the body. */
  container?: Element;
  /** The phone app's bridge; default window.polyforgeClient. */
  bridge?: FileBridge;
};

/** Whether the phone app saves files itself (its saveFile): where a phone app has none, a save would go nowhere. */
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

/** Whether 粘贴 can read the clipboard at all here: the phone app's readClipboard, or the browser's navigator.clipboard. */
export function clipboardReadable(bridge: FileBridge | undefined = appBridge(), nav: Navigator = navigator): boolean {
  return typeof bridge?.readClipboard === 'function' || typeof nav.clipboard?.readText === 'function';
}

/**
 * The clipboard's text for 粘贴: through the phone app where it offers readClipboard (an empty string when it holds no
 * text or the app may not read it now), else navigator.clipboard.readText, which throws when the browser refuses.
 */
export async function readClipboardText(bridge: FileBridge | undefined = appBridge(), nav: Navigator = navigator): Promise<string> {
  if (typeof bridge?.readClipboard === 'function') return (await bridge.readClipboard())?.text ?? '';
  return nav.clipboard.readText();
}
