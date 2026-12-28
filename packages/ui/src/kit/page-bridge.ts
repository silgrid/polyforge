/**
 * An inset title bar keeps the traffic lights over the page's top left, `width` px wide, and lets the page's toolbar
 * move the window. Only the Mac app has it.
 */
export type WindowChrome = {
  titleBar: 'inset';
  trafficLights: { width: number };
  /** macOS hides the traffic lights in full screen. */
  fullScreen: boolean;
  /** Returns the unsubscribe. */
  onFullScreenChange(listener: (fullScreen: boolean) => void): () => void;
  /** The page draws a glass sidebar: the app lets the system's material show under this page. */
  glassRail(): void;
};
export type WorkstationStatus = 'online' | 'offline' | 'host-mismatch' | 'unchecked';
/** An unreachable host needs the row's port and the one after it (the preview port) let through the firewall. */
export type WorkstationOfflineReason = 'unreachable' | 'cert-untrusted' | 'cert-mismatch' | 'incompatible' | 'auth-expired' | 'https-required' | 'disconnected';
export type SshFailureCode =
  | 'invalid' | 'busy' | 'not-found' | 'unreachable' | 'timeout'
  | 'host-unknown' | 'host-changed'
  | 'auth-rejected' | 'password-not-allowed' | 'key-not-accepted'
  | 'not-root' | 'disconnected' | 'cancelled' | 'remote-failed' | 'install-failed'
  /** A shared AIHub's upgrade did not become healthy; the AIHub runs its previous version again. */
  | 'rolled-back';

/**
 * What a phone app saves: a route of the page's own host (`url`: '/api/…', or the same URL absolute; the app
 * refuses any other origin or path) read with the page's own login and way to the host, or bytes the page holds.
 */
export type AppFileSource = { url: string } | { bytes: Blob };

/**
 * How a save ended. 'cancelled': the user called it off; 'refused': not a source the app takes (another
 * origin or path, too large, Android before 10 without the storage permission); 'failed': the host answered `status`, or
 * reading or writing failed. `message` is a sentence in the page's language.
 */
export type AppFileResult = { ok: true } | { ok: false; code: 'cancelled' | 'refused' | 'failed'; message: string; status?: number };

/**
 * `status` is the app's last look. 'unchecked': not looked at since the app started; 'revoked': the host removed this phone,
 * so pair again in the app's own list. `detail` says why it is 'offline' or 'refused', in the page's language.
 */
export type AppHost = {
  id: string;
  name: string;
  origin: string;
  current: boolean;
  status: 'online' | 'offline' | 'refused' | 'checking' | 'unchecked' | 'revoked';
  detail?: string;
};

/**
 * 'not-found': the host is not saved. 'revoked': it removed this phone. 'tailscale': the app's embedded node is not
 * connected (log in or wait for approval in the app). 'refused': the host or Tailscale refused the phone. `message` is the
 * app's sentence.
 */
export type AppHostSwitchResult = { ok: true } | { ok: false; code: 'not-found' | 'revoked' | 'tailscale' | 'unreachable' | 'refused' | 'failed'; message: string };

/** The phone app's saved hosts, for the toolbar's host switcher. */
export type PhoneHostBridge = {
  /** In the app's own order. Asking also starts a fresh look at each, at most every 30 s, for the next call. */
  listHosts(): Promise<AppHost[]>;
  /**
   * The app logs the device in first; this page is replaced only once the host let it in (the answer may not arrive before).
   * On any failure this page stays and the answer says why. The page's own host: nothing happens, ok.
   */
  switchHost(id: string): Promise<AppHostSwitchResult>;
  /** The app's own list, where hosts are added (scan or manual entry) and removed. */
  openHostList(): void;
};

export type PhoneAppBridge = PhoneHostBridge & {
  platform: 'android';
  /** Android versionName. */
  version: string;
  onBack(listener: () => boolean): () => void;
  onBottomInset(listener: (px: number) => void): () => void;
  onKeyboard(listener: (px: number) => void): () => void;
  /**
   * The app's own recovery of the way to the host, for the page's one connection bar: `true` while it recovers. Registering
   * calls `listener` at once with the last value. One listener at a time.
   */
  onConnection(listener: (down: boolean) => void): () => void;
  /** Checks the way to the host now instead of at the app's next try. */
  retryConnection(): void;
  /**
   * After a 401: the app logs the device in again with its credential (POST /api/devices/login) and resolves true once the
   * new cookie is in the WebView's store, without reloading, so the page can send the request again. On false the app tells
   * the user itself. An app without it gets the page's host key prompt.
   */
  reauth(): Promise<boolean>;
  saveFile?(source: AppFileSource, name: string, mime: string): Promise<AppFileResult>;
  /** At most 262 144 characters, the rest cut off (`truncated`). */
  readClipboard(): Promise<{ text: string; truncated: boolean } | null>;
};

export type PageBridge = Partial<PhoneAppBridge> & {
  windowChrome?: WindowChrome;
  setThemeSource(theme: 'system' | 'light' | 'dark', canvas?: string): void;
};

/**
 * The Mac app's built-in Tailscale node, for 设置 › 对外访问 › 手机. 'publish': the login reached Running, Serve and the
 * address rewrite are under way; from 'signed-out' on they are the node's own health answers
 * (packages/host/src/tailscale-node.ts tailscaleHealth).
 */
export type MobileAccessPhase = 'off' | 'wait-login' | 'publish' | 'signed-out' | 'not-running' | 'unavailable' |
  'no-certificate' | 'serve-unavailable' | 'serve-not-ready' | 'serving';
export type MobileAccessState = {
  /** host.json's switch (default on). */
  enabled: boolean;
  phase: MobileAccessPhase;
  /** The login's default node name. */
  hostName: string;
  loginUrl?: string;
  /** The node's ts.net name once it runs with an HTTPS certificate. */
  dnsName?: string;
};
/** Why a login or a switch change was refused. 'https-unavailable': the tailnet has no HTTPS certificate. */
export type MobileAccessCode = 'busy' | 'login-timeout' | 'login-failed' | 'not-ready' | 'https-unavailable' |
  'serve-status-failed' | 'port-conflict' | 'serve-failed' | 'op-failed';
export type MobileAccessResult = { ok: true } | { ok: false; code: MobileAccessCode; message: string };
export type MobileAccessBridge = {
  /** As the app last read it. */
  state(): Promise<MobileAccessState>;
  /** Writes host.json's switch: off stops the node and hides its health row; on starts it again. */
  setEnabled(enabled: boolean): Promise<MobileAccessResult>;
  /** Logs in over the system browser (`hostname` the node's name, empty for this Mac's own) and, once Running,
   * publishes: Serve and the ts.net address rewrite. */
  login(hostname: string): Promise<MobileAccessResult>;
};
