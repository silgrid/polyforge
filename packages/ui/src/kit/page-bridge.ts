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
  /** The page draws a glass sidebar: the app lets the system's material show under this page. Older apps have none. */
  glassRail?(): void;
};
export type WorkstationStatus = 'online' | 'offline' | 'host-mismatch' | 'unchecked';
/**
 * Why a saved remote host is offline: the reasons the existing probes and sign-ins already classify — a host that
 * cannot be reached (firewall the row's port and the one after it, the preview port), a pinned certificate the host
 * does not serve, a host version this client cannot work with, or a saved key the host refused.
 */
export type WorkstationOfflineReason = 'unreachable' | 'cert-untrusted' | 'cert-mismatch' | 'incompatible' | 'auth-expired' | 'https-required' | 'disconnected';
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
  onKeyboard?(listener: (px: number) => void): () => void;
  saveFile?(source: AppFileSource, name: string, mime: string): Promise<AppFileResult>;
  readClipboard?(): Promise<{ text: string; truncated: boolean } | null>;
};

// ---- The Mac app's built-in Tailscale node (设置 › 主机 › 对外访问 › 手机) ----

/** The node's one state as the 手机 section reads it: 'off' the switch is off; 'wait-login' a browser login runs;
 * 'publish' login reached Running and Serve plus the address rewrite are under way; the rest are the node's own
 * health answers (tailscale-node.ts tailscaleHealth). */
export type MobileAccessPhase = 'off' | 'wait-login' | 'publish' | 'signed-out' | 'not-running' | 'unavailable' |
  'no-certificate' | 'serve-unavailable' | 'serve-not-ready' | 'serving';
export type MobileAccessState = {
  /** host.json's switch (default on). */
  enabled: boolean;
  phase: MobileAccessPhase;
  /** This Mac's own hostname, the login's default node name. */
  hostName: string;
  /** The login link while a browser login waits for the user. */
  loginUrl?: string;
  /** The node's ts.net name once it runs with an HTTPS certificate. */
  dnsName?: string;
};
/** Why a login or a switch change was refused. 'https-unavailable': the tailnet has no HTTPS certificate. */
export type MobileAccessCode = 'busy' | 'login-timeout' | 'login-failed' | 'not-ready' | 'https-unavailable' |
  'serve-status-failed' | 'port-conflict' | 'serve-failed' | 'op-failed';
export type MobileAccessResult = { ok: true } | { ok: false; code: MobileAccessCode; message: string };
export type MobileAccessBridge = {
  /** The node's state as the app last read it. */
  state(): Promise<MobileAccessState>;
  /** Writes host.json's switch: off stops the node and hides its health row; on starts it again. */
  setEnabled(enabled: boolean): Promise<MobileAccessResult>;
  /** Logs in over the system browser (`hostname` the node's name, empty for this Mac's own) and, once Running,
   * publishes: Serve and the ts.net address rewrite. */
  login(hostname: string): Promise<MobileAccessResult>;
};
