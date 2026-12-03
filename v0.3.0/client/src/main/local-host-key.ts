// This Mac's host key (main/local-auth.ts, read only) for the owned local page only, and the one sender rule of all the
// local page's requests (local-ipc.ts). Free of Electron runtime imports, so the rule and the clipboard timer are unit
// tested (test/local-host-key.test.ts). Nothing here logs the key.
import { isLocalWorkstationEntry, LOCAL_HOST_KEY_CLEAR_SECONDS } from '../shared/local-workstation-bridge.ts';
import type { LocalHostKeyCopy } from '../shared/local-workstation-bridge.ts';
import { WORKSTATION_COPY } from '../shared/workstation-copy.ts';
import { readLocalSecret } from './local-auth.ts';

/** The owned local page as local-ipc.ts sees it (WebContents and its BaseWindow). */
export type OwnedLocalPage = { contents: { mainFrame: unknown; isDestroyed(): boolean }; window: { isDestroyed(): boolean } };
/** What an IPC event says about its sender (IpcMainInvokeEvent). */
export type LocalSender = { sender: unknown; senderFrame?: { url: string } | null };

/**
 * Returns `current` when the request comes from its main frame on the local entry URL while it is the page shown and
 * the host runs; throws `refusal` otherwise.
 */
export function ownedLocalSender<T extends OwnedLocalPage>(event: LocalSender, current: T | undefined, running: boolean, refusal: string): T {
  if (!running || !current || current.contents.isDestroyed() || current.window.isDestroyed()) throw new Error(refusal);
  const frame = event.senderFrame;
  if (event.sender !== current.contents || !frame || frame !== current.contents.mainFrame || !isLocalWorkstationEntry(frame.url)) {
    throw new Error(refusal);
  }
  return current;
}

/** Electron's clipboard (its readText and writeText are asynchronous since Electron 45). */
export type KeyClipboard = { readText(): Promise<string> | string; writeText(text: string): Promise<void> | void; clear(): void };

/**
 * `allowed` throws for any sender but the owned local page; `secret` reads the key (storedHostKey on userData). copy()
 * writes the clipboard here, in the main process, so the 60 s clearing outlives the page; it clears only while the
 * clipboard still holds the key. clearClipboard() does the same at once (the app quits).
 */
export function localHostKey<E extends LocalSender>(options: { allowed(event: E): void; secret(): Promise<string>; clipboard: KeyClipboard }) {
  const { allowed, secret, clipboard } = options;
  let copied: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function clearClipboard() {
    if (timer) clearTimeout(timer);
    timer = undefined;
    const key = copied;
    copied = undefined;
    if (key !== undefined && await Promise.resolve(clipboard.readText()).catch(() => '') === key) clipboard.clear();
  }
  return {
    async reveal(event: E): Promise<string> {
      allowed(event);
      return secret();
    },
    async copy(event: E): Promise<LocalHostKeyCopy> {
      allowed(event);
      const key = await secret();
      allowed(event);
      if (timer) clearTimeout(timer);
      await clipboard.writeText(key);
      copied = key;
      timer = setTimeout(() => void clearClipboard(), LOCAL_HOST_KEY_CLEAR_SECONDS * 1000);
      return { clearAfterSeconds: LOCAL_HOST_KEY_CLEAR_SECONDS };
    },
    clearClipboard,
  };
}

/**
 * The key the local host runs with, read from userData and never created: localSecret would write a new one when the
 * file is missing, which is not the running host's password (that happens only right before a start, local-workstation.ts).
 */
export async function storedHostKey(userData: string): Promise<string> {
  const key = await readLocalSecret(userData);
  if (key === undefined) throw new Error(WORKSTATION_COPY.hostKey.missing);
  return key;
}
