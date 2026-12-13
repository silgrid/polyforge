/**
 * How the Mac app draws its window: an inset title bar keeps the traffic lights over the page's top left, `width` px
 * wide, and lets the page's toolbar move the window. Older apps and browsers have none.
 */
export type WindowChrome = {
  titleBar: 'inset';
  trafficLights: { width: number };
  /** Whether the window was full screen when the page loaded; macOS hides the traffic lights there. */
  fullScreen: boolean;
  /** Calls `listener` each time the window enters or leaves full screen; returns the unsubscribe function. */
  onFullScreenChange(listener: (fullScreen: boolean) => void): () => void;
};
export type WorkstationStatus = 'online' | 'offline' | 'host-mismatch' | 'unchecked';
export type SshFailureCode =
  | 'invalid' | 'busy' | 'not-found' | 'unreachable' | 'timeout'
  | 'host-unknown' | 'host-changed'
  | 'auth-rejected' | 'password-not-allowed' | 'key-not-accepted'
  | 'not-root' | 'disconnected' | 'cancelled' | 'remote-failed' | 'install-failed'
  /** A shared AIHub's upgrade did not become healthy; the AIHub runs its previous version again. */
  | 'rolled-back';

/**
 * What a phone app saves or shares: a route of the page's own host (`url`: '/api/…', or the same URL absolute; the app
 * refuses any other origin or path) read with the page's own login and way to the host, or bytes the page holds.
 */
export type AppFileSource = { url: string } | { bytes: Blob };

/**
 * How a save or share ended. 'cancelled': the user closed the share sheet; 'refused': not a source the app takes (another
 * origin or path, too large, Android before 10 without the storage permission); 'failed': the host answered `status`, or
 * reading or writing failed. `message` is a sentence in the page's language.
 */
export type AppFileResult = { ok: true } | { ok: false; code: 'cancelled' | 'refused' | 'failed'; message: string; status?: number };

export type PageBridge = {
  windowChrome?: WindowChrome;
  setThemeSource(theme: 'system' | 'light' | 'dark', canvas?: string): void;
  platform?: 'android' | 'ios';
  onBack?(listener: () => boolean): () => void;
  onBottomInset?(listener: (px: number) => void): () => void;
  saveFile?(source: AppFileSource, name: string, mime: string): Promise<AppFileResult>;
  readClipboard?(): Promise<{ text: string; truncated: boolean } | null>;
};
