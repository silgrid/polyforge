// The Electron client exposes this bridge to the workstation page it shows; a browser tab has none.
// The app checks and installs its own updates from its menu, so the page never reads or drives them.
import type { AihubCheck, AihubUpgradeInput, AihubUpgradeJob } from './aihub-upgrade.ts';

export const releasesUrl = 'https://github.com/silgrid/polyforge/releases';
/** GitHub's device-code page, which 设置 › 主机 › Git 与 GitHub opens for a gh login (workstation/service/github.ts). */
export const githubDeviceUrl = 'https://github.com/login/device';
/**
 * 反馈's two GitHub pages (renderer/feedback): the repository's new-issue form, prefilled through its title and body
 * query, and the signed-in user's own issues there. Keep in step with pf-core feedback ISSUE_NEW_URL and MY_ISSUES_URL
 * (the page bundle does not import pf-core).
 */
export const feedbackIssueNewUrl = 'https://github.com/silgrid/polyforge/issues/new';
export const feedbackMyIssuesUrl = 'https://github.com/silgrid/polyforge/issues?q=is%3Aissue+author%3A%40me';
/** The Android app's download page, which 「下载安卓 App」 opens (设置 › 主机 › 对外访问 › 手机, the pairing page; renderer/settings/android-app.ts). */
export const androidDownloadUrl = 'https://polyforge.silgrid.ai/#android';
/**
 * Tailscale's login site, whose login, admin-console and HTTPS-enable pages 设置 › 主机 › 对外访问 opens: only `https:` on
 * exactly this host (main/workstation-url.ts isTailscaleLoginPage).
 */
export const tailscaleLoginHost = 'login.tailscale.com';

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

/** 'local' is this Mac's own host; a remote host is 'r-' and 16 lowercase hex digits, kept when its address changes. */
export type WorkstationId = string;

/**
 * How a Docker host made from the add dialog was installed: install-workstation.sh's --scheme, --host, --port (the
 * published port), --data-dir and --workspace-dir. A path is absolute or starts with '~/' (the installing user's home).
 */
export type WorkstationInstall = {
  scheme: 'https' | 'http';
  host: string;
  port: number;
  dataDir: string;
  workspaceDir: string;
};

export type WorkstationStatus = 'online' | 'offline' | 'host-mismatch' | 'unchecked';

/** One row of the host list. A row never carries the key. */
export type ClientWorkstation = {
  id: WorkstationId;
  local: boolean;
  name: string;
  origin: string;
  /** The calling page shows this host. */
  current: boolean;
  status: WorkstationStatus;
  /**
   * A remote host: whether this Mac reaches it through its system proxy (the default) or directly; update() changes it
   * and the host's page uses it at once. Absent for this Mac's host (always direct) and in a Mac app before dev.29.
   */
  proxy?: 'system' | 'direct';
  /**
   * An HTTPS host with a saved internal CA: its SHA-256 fingerprint ('AB:CD:…'), which only this host's page trusts.
   * Absent when none is saved.
   */
  ca?: { fingerprint: string };
};

export type WorkstationFailureCode =
  | 'invalid' | 'duplicate' | 'not-found' | 'busy'
  | 'unreachable' | 'timeout' | 'tls' | 'not-workstation' | 'host-mismatch'
  | 'key-rejected' | 'rate-limited' | 'load-failed'
  /** The page abandoned the call (abort): its dialog closed meanwhile. */
  | 'cancelled';

/** A failure comes back as a value, so its sentence reaches the page without Electron's IPC error wrapping. */
export type WorkstationFailure = {
  ok: false;
  code: WorkstationFailureCode;
  /** From shared/workstation-copy.ts; the page shows it as is for a code it does not know. */
  message: string;
  field?: 'name' | 'origin' | 'key' | 'install';
  /** Seconds, for 'rate-limited'. */
  retryAfter?: number;
};
export type WorkstationResult<T extends object = object> = ({ ok: true } & T) | WorkstationFailure;

export type WorkstationDraft = { name: string; origin: string; key: string };
/**
 * An empty or missing key keeps the saved one: a generated key is shown only once. `proxy` (a remote host's, see
 * ClientWorkstation.proxy) needs no sign-in; a Mac app before dev.29 ignores it.
 */
export type WorkstationChange = { name?: string; origin?: string; key?: string; proxy?: 'system' | 'direct' };

/** Present on each host page's main frame in a Mac app of this version; older apps and browsers have none. */
export type ClientWorkstations = {
  /** The remote hosts in the order added; stale ones are probed in the background and the result arrives through onChange. */
  list(): Promise<ClientWorkstation[]>;
  /** Probes every remote host now (in parallel, 5 s each). */
  refresh(): Promise<ClientWorkstation[]>;
  /** Calls `listener` whenever the list or a status changes; returns the unsubscribe function. */
  onChange(listener: (rows: ClientWorkstation[]) => void): () => void;
  /** A new key: base64url of 32 random bytes. */
  generateKey(): Promise<string>;
  /**
   * Saves nothing: reachable, a Polyforge host, Host matches, key accepted. With `id` and no `key`, uses the saved key.
   * `attempt`: the page's id for this call, which abort() abandons.
   */
  test(input: { origin: string; key?: string; id?: WorkstationId; attempt?: string }): Promise<WorkstationResult>;
  /** Checks, signs in, saves, then opens; any failure saves nothing. `attempt` as test's: abandoned before saving, nothing is saved. */
  add(draft: WorkstationDraft & { attempt?: string }): Promise<WorkstationResult<{ id: WorkstationId }>>;
  /**
   * Abandons this page's test or add `attempt` still running (its dialog closed): its requests to the host stop at once
   * and it ends as 'cancelled'; an add already saving goes on. Absent before dev.28: the call then runs to its end.
   */
  abort?(attempt: string): Promise<void>;
  /** Shows `id` in the app's window, signing in with its saved key first; the calling page is detached and kept. */
  open(id: WorkstationId): Promise<WorkstationResult>;
  /** Changes the name, address or key; a new address of the shown host reopens it; `options.open` opens it after saving. */
  update(id: WorkstationId, change: WorkstationChange, options?: { open?: boolean }): Promise<WorkstationResult>;
  /** Removes a remote host from this Mac: never 'local', never the one shown. */
  remove(id: WorkstationId): Promise<WorkstationResult>;
  /**
   * After a 401 on the page: signs the page's host in again with the saved key and reloads the page; `reload: false`
   * keeps the page, which sends the request that met the 401 again (renderer/host-login.ts). An app before it reloads.
   */
  signInAgain(options?: { reload: false }): Promise<WorkstationResult>;
};

// ---- Logging in to a server over SSH (Mac app) ----
// The page sends structured values only; the main process builds every remote script and checks each value again.

/** Every field of the add dialog and the SSH login a failure can point at. */
export type RemoteInstallField = 'name' | 'address' | 'port' | 'key' | 'sshHost' | 'sshPort' | 'sshUser' | 'password';

/** Where to log in over SSH. `host` is lowercase without a trailing dot: a DNS name, IPv4, or IPv6 without brackets. */
export type SshTarget = { host: string; port: number; user: string };
/** A server's host key: OpenSSH algorithm name ('ssh-ed25519') and fingerprint ('SHA256:…', no '=' padding). */
export type SshHostKey = { algorithm: string; fingerprint: string };
/** The password is used for this one login, then dropped; it is never saved or logged. */
export type SshAuth = { method: 'key' } | { method: 'password'; password: string };

export type SshFailureCode =
  | 'invalid' | 'busy' | 'not-found' | 'unreachable' | 'timeout'
  | 'host-unknown' | 'host-changed'
  | 'auth-rejected' | 'password-not-allowed' | 'key-not-accepted'
  | 'not-root' | 'disconnected' | 'cancelled' | 'remote-failed' | 'install-failed'
  /** A shared AIHub's upgrade did not become healthy; the AIHub runs its previous version again. */
  | 'rolled-back';

export type SshFailure = {
  ok: false;
  code: SshFailureCode;
  /** From shared/workstation-copy.ts; the page shows it as is for a code it does not know. */
  message: string;
  field?: RemoteInstallField;
  /** host-unknown / host-changed: the key the server presented now. */
  hostKey?: SshHostKey;
  /** host-changed: the key remembered for this server. */
  knownHostKey?: SshHostKey;
  /** Commands to run on the server as root, one per line. */
  fix?: string;
  /** What the failed command printed (its last lines), for 「详情」 to show and copy. */
  detail?: string;
};
export type SshResult<T extends object = object> = ({ ok: true } & T) | SshFailure;

/** This Mac's one SSH key for every server (userData/ssh/id_ed25519). */
export type SshIdentity = {
  /** 'ssh-ed25519 AAAA… polyforge-mac-YYYYMMDD' */
  publicKey: string;
  fingerprint: string;
  /** authorizedKeyCommand(publicKey): one line to paste on the server as root. */
  appendCommand: string;
  /** The key was unreadable and has been made again: it must be added to the servers again. */
  regenerated?: boolean;
};

/** A directory on a remote host and its subdirectories' names. */
export type HostDirectories = { path: string; home: string; directories: string[]; truncated: boolean };

/** Present on each host page's main frame in the Mac app; absent in browsers. */
export type RemoteInstall = {
  /** The app's SSH public key, created on first use. */
  identity(): Promise<SshIdentity>;
  /** SSH targets saved for added hosts, by host id. */
  targets(): Promise<Record<WorkstationId, SshTarget>>;
  /**
   * Logs in. An unknown server returns 'host-unknown' with its key; call again with `trust` set to that fingerprint
   * (and `replace` for a changed one). A password login adds the app key to /root/.ssh/authorized_keys and checks it.
   * `attempt`: the page's id for this login, which close() abandons while it runs (16–64 of A–Z a–z 0–9 _ -).
   */
  connect(input: SshTarget & { auth: SshAuth; trust?: string; replace?: boolean; attempt?: string }):
    Promise<SshResult<{ session: string; hostKey: SshHostKey; keyAdded: boolean }>>;
  /**
   * The subdirectories of `path` ('.' the login's home) on the saved host `host`, read over SFTP with its saved SSH
   * target and the app key; read-only. Refused for a host without a saved SSH target.
   */
  listDirectories?(host: WorkstationId, path: string): Promise<SshResult<HostDirectories>>;
  /** The shared AIHubs' SSH targets saved in this Mac app, by AIHub address (aihubAddress). Absent before rc.1. */
  aihubTargets?(): Promise<Record<string, SshTarget>>;
  /** 「设置 SSH 登录…」: saves the target of `session` (connect, root on the AIHub's server) for the AIHub at `aihub`. */
  saveAihubTarget?(session: string, aihub: string): Promise<SshResult<{ target: SshTarget }>>;
  forgetAihubTarget?(aihub: string): Promise<void>;
  /** 「检查」 over the AIHub's saved target: its containers and versions, a run on the server, the channel's newest. */
  checkAihubUpgrade?(aihub: string): Promise<SshResult<AihubCheck>>;
  /**
   * Starts a drill or the upgrade of the shared AIHub at `aihub` (main/aihub-upgrade.ts), a job of the main process; an
   * upgrade only for the version (and container) this app drilled last, deleting the old backups that drill named.
   * `follow`: the job follows the run 「检查」 found on the server. A start while the AIHub's job runs attaches to it.
   */
  startAihubUpgrade?(aihub: string, input: AihubUpgradeInput & { follow?: boolean }): Promise<SshResult<{ job: AihubUpgradeJob; attached: boolean }>>;
  /** The AIHub's upgrade job, running or ended and not dismissed; null when there is none. */
  aihubUpgradeJob?(aihub: string): Promise<AihubUpgradeJob | null>;
  /** Drops the AIHub's ended job; a running job stays. */
  dismissAihubUpgrade?(aihub: string): Promise<void>;
  /** Calls `listener` with each change of any AIHub's upgrade job (null: dismissed); returns the unsubscribe function. */
  onAihubUpgrade?(listener: (aihub: string, job: AihubUpgradeJob | null) => void): () => void;
  /**
   * Ends the session (also when the page goes away): the request still running on it is abandoned, its SSH connection
   * dropped at once ('cancelled'). A login `attempt` still running is abandoned the same way.
   */
  close(session: string): Promise<void>;
};

/**
 * window.polyforgeClient on each host page's main frame, as this app's preload provides it. A page reads it as
 * Partial<ClientAppBridge> and checks each member it uses: an older Mac app lacks some, a browser has none.
 */
export type ClientAppBridge = {
  /** Present in a Mac app with an inset title bar. */
  windowChrome?: WindowChrome;
  /** Present in the Linux app: whether this computer restricts the Chromium sandbox and has the AppArmor profile. */
  linuxSandbox?(): Promise<import('./linux-sandbox.ts').LinuxSandbox>;
  /**
   * Sets the app's theme (Electron nativeTheme.themeSource) and the window background to match the page's theme.
   * Throws a TypeError for any other value. `canvas` (`#rrggbb`) is the page's --canvas for a palette it picked (雾青
   * goes as light with its own colour): the Mac app paints its window with it, the Android app its system bars, instead
   * of the scheme's colour. Anything but `#rrggbb` is ignored; so is the argument in the iPhone app and in apps older
   * than dev.30.
   */
  setThemeSource(theme: 'system' | 'light' | 'dark', canvas?: string): void;
  /** Switching between and adding hosts. */
  workstations: ClientWorkstations;
  /** Installing a remote host over SSH. */
  remoteInstall: RemoteInstall;
  nativeRemote?: import('./native-remote-bridge.ts').NativeRemoteBridge;
  /**
   * The app menu's 「检查主机更新…」 for a remote host: calls `listener` each time it is chosen while this page is the
   * one shown, and the page then runs its own update of its host (its version popover). Subscribing tells the app the
   * page can, which enables the item for this host; the returned function unsubscribes. The local host's page updates
   * through polyforgeLocalWorkstation instead.
   */
  onHostUpdateRequest(listener: () => void): () => void;
  /**
   * The app menu's 「设置…」 (⌘,, S5): calls `listener` each time it is chosen while this page is the one shown, and the
   * page opens its 设置. Subscribing tells the app the page can (an older page has no listener: the menu shows the
   * launcher's host list there); the returned function unsubscribes.
   */
  onSettingsRequest(listener: () => void): () => void;
  /**
   * The Mac app's own newer release (polyforge#313): the main process checks the channel's signed mac manifest every 6
   * hours, once for all its pages (main/app-update.ts watchAppUpdate), and every host page reads the answer here — a
   * remote host's page too, as it is this Mac's app. Absent in a Mac app before rc.1, a phone app and a browser.
   */
  appUpdate?: ClientAppUpdate;
  /** The Mac app's 「更新频道」 (main/channel.ts); absent in an older Mac app, a phone app and a browser. */
  updateChannel?: ClientUpdateChannel;
  // ---- Phone apps: Android (plan-android §2.3) and iPhone (plan-ios §3, V/ios/PolyforgeCore/Sources/PolyforgeCore/
  // Bridge.swift); a Mac app and a browser have none of these. Neither phone app offers workstations, remoteInstall or
  // onHostUpdateRequest: each keeps its own host list (from dev.30 the page's host menu reads it, listHosts below). ----
  /**
   * 'android' in the Android app, 'ios' in the iPhone app: the page marks <html data-shell="android|ios"> and hides what
   * phones do not offer (mobile-shell.ts). Without it the page reads the user agent's ` PolyforgeAndroid/<v>` or
   * ` PolyforgeIOS/<v>`.
   */
  platform?: 'android' | 'ios';
  /** The phone app's version (Android versionName, iOS CFBundleShortVersionString and build). */
  version?: string;
  /**
   * The system back gesture or button (Android), the left-edge swipe (iPhone): the app calls `listener` first (and waits
   * at most 300 ms). `true`: the page closed something (a dialog, a menu, a panel, the drawer, a detail) or went back in
   * its own history; `false`: the page has nothing to close, so the app goes on (Android: back to its host list, else to
   * the background; iPhone: back to its host list). Returns the unsubscribe function; one listener at a time, a later
   * one replaces it. Before the page registers one, the app goes on as on `false`.
   */
  onBack?(listener: () => boolean): () => void;
  /**
   * A request of the page met a lost login (401): the phone app logs the device in again with its credential
   * (POST /api/devices/login, one at a time per device), puts the new cookie in the WebView's cookie store (the iPhone
   * app: the host's own WKWebsiteDataStore) and resolves true once it is there, without reloading; the page then sends
   * the request again (renderer/host-login.ts). False when it could not (device removed or host key rotated, offline, rate-limited): the app tells the user itself. An app
   * without it gets the page's host key prompt.
   */
  reauth?(): Promise<boolean>;
  /**
   * Android: the app's own recovery of the way to the host (its Tailscale node, a host answering 503 while it
   * reconnects) as the page's one connection bar shows it (ConnectionBar.tsx, the `shell` source). `listener` hears
   * `true` while the app is recovering and `false` once it is through; registering calls it at once with the last value
   * the app sent. One listener at a time; returns the unsubscribe function. While no page is loaded the app shows this on
   * its own loading screen instead.
   */
  onConnection?(listener: (down: boolean) => void): () => void;
  /** Android: the bar's 「立即重试」 — the app checks the way to the host now instead of waiting for its next try. */
  retryConnection?(): void;
  /**
   * Android: registering says the page pads its own bottom, so the app lays the WebView under the navigation bar and
   * `listener` hears that bar's height in CSS pixels (0 while the keyboard covers it), at once and on each change. A
   * page that never registers keeps a WebView that ends above the bar. Returns the unsubscribe function.
   */
  onBottomInset?(listener: (px: number) => void): () => void;
  /**
   * Phone apps of dev.30 and later (owner Q3): saves `source` as a file named `name` (`mime` its type; '' = the host's
   * Content-Type, else by the name's extension). Android writes it into 「下载」 and shows 「已存到「下载」 · <name>」 with
   * 「打开」 itself; the iPhone app opens the share sheet (存储到"文件", 拷贝, other apps). Resolves once saved, or once
   * the share sheet closed. The page reaches it through save-file.ts only, which uses <a download> where it is absent
   * (a browser, a Mac app, a phone app before dev.30).
   */
  saveFile?(source: AppFileSource, name: string, mime: string): Promise<AppFileResult>;
  /** Phone apps of dev.30 and later: the system share sheet with `text`, or with a file read as saveFile reads one. */
  share?(input: { text: string } | { source: AppFileSource; name: string; mime: string }): Promise<AppFileResult>;
  /**
   * Phone apps of dev.30 and later: the system clipboard's text, read natively because the page's own
   * navigator.clipboard.readText is refused in the Android app (M-SPIKE §2). Called only from a tap (终端「粘贴」):
   * Android refuses a read more than a moment after the last touch; the iPhone may ask 「允许粘贴」 first. Null when the
   * clipboard holds no text or the app may not read it now; `truncated` when it held more than CLIPBOARD_MAX_CHARS.
   */
  readClipboard?(): Promise<{ text: string; truncated: boolean } | null>;
  /**
   * Phone apps of dev.30 and later (owner 12-05 「乙」, the toolbar's host switcher): the hosts the app has saved, in its
   * own list's order, `current` for this page's. Nothing new is stored: the app's host list and its last look at each
   * host (asking also starts a fresh look, at most every 30 s, for the next call). The page reaches these three through
   * app-hosts.ts; a Mac app has `workstations` instead (client-workstations.ts).
   */
  listHosts?(): Promise<AppHost[]>;
  /**
   * Phone apps of dev.30 and later: shows saved host `id`. The app logs the device in first (Android: the embedded
   * Tailscale node too); only once the host let it in is this page replaced by that host's page (the answer may not
   * arrive before). On any failure this page stays and the answer says why. The page's own host: nothing happens, ok.
   */
  switchHost?(id: string): Promise<AppHostSwitchResult>;
  /** Phone apps of dev.30 and later: back to the app's own host list, where hosts are added (scan or manual entry) and removed. */
  openHostList?(): void;
};

// ---- Saving, sharing and the clipboard in the phone apps (dev.30, M-BRIDGE) ----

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

/**
 * A host in a phone app's saved list. `status` is the app's last look: 'online'; 'offline' or 'refused' (`detail` says
 * why, in the page's language); 'checking'; 'unchecked' (not looked at since the app started); 'revoked' (the host
 * removed this phone: pair again in the app's own list).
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
 * Why switchHost did not switch: 'not-found' (no longer saved), 'revoked' (the host removed this phone), 'tailscale'
 * (the embedded Tailscale node is not connected: log in or wait for approval in the app), 'unreachable' (no answer, or
 * the host is reconnecting), 'refused' (the host or Tailscale refused the phone), 'failed' (anything else). `message` is
 * the app's sentence.
 */
export type AppHostSwitchResult = { ok: true } | { ok: false; code: 'not-found' | 'revoked' | 'tailscale' | 'unreachable' | 'refused' | 'failed'; message: string };

/** The most text readClipboard hands over; the rest is cut off (`truncated`). */
export const CLIPBOARD_MAX_CHARS = 262_144;

/**
 * The Mac app's own newer release, as polyforgeClient.appUpdate gives it to a host page. It only finds one: installing
 * stays the menu's 「检查更新…」 (install-mac.sh in Terminal), and the app never replaces itself (no Squirrel until a
 * Developer ID signs it, dev.25).
 */
export type ClientAppUpdate = {
  /** The newer release the last background check found; null when there is none, or none is known (offline, failed). */
  state(): Promise<string | null>;
  /** Calls `listener` with each change of that answer; returns the unsubscribe function. */
  onChange(listener: (version: string | null) => void): () => void;
  /** The menu's 「检查更新…」: the same check and native dialog; resolves when it ends. */
  check(): Promise<void>;
};

/**
 * polyforgeClient.appUpdate's channels, for the host preload and the main process only: `state` and `check` (page →
 * main, invoke), `changed` (main → every host page, the version or null). Electron IPC of the Mac app, not a host or
 * AIHub route: a step agent cannot reach it.
 */
export const CLIENT_APP_UPDATE = {
  state: 'client-app-update:state',
  check: 'client-app-update:check',
  changed: 'client-app-update:changed',
} as const;

/**
 * The distribution channel the Mac app follows for its own update, new hosts' installer, host images and shared AIHubs:
 * its name is the channel's directory (/channels/<name>) and every payload's `channel`.
 */
export type UpdateChannel = 'release' | 'rc';
export const UPDATE_CHANNELS: readonly UpdateChannel[] = ['release', 'rc'];
/** Every preview is published to rc. */
export const DEFAULT_UPDATE_CHANNEL: UpdateChannel = 'rc';
export const UPDATE_CHANNEL_LABELS: Readonly<Record<UpdateChannel, string>> = { release: '正式版', rc: '预览版' };
export const isUpdateChannel = (value: unknown): value is UpdateChannel => UPDATE_CHANNELS.includes(value as UpdateChannel);

/**
 * polyforgeClient.updateChannel: the channel the app reads and what it may pick, and saving another. A switch only
 * moves forward: the app updates once the newest of the chosen channel and every steadier one is newer than it, never
 * downgraded.
 */
export type ClientUpdateChannel = {
  get(): Promise<{ channel: UpdateChannel; choices: UpdateChannel[] }>;
  set(channel: UpdateChannel): Promise<{ ok: true } | { ok: false; message: string }>;
};

/** polyforgeClient.updateChannel's channels (page → main). Electron IPC of the Mac app: a step agent cannot reach it. */
export const CLIENT_UPDATE_CHANNEL = {
  get: 'client-update-channel:get',
  set: 'client-update-channel:set',
} as const;

/** The host page's IPC channels, for the host preload and the main process only; the launcher has its own. */
export const CLIENT_WORKSTATIONS = {
  list: 'client-workstations:list',
  refresh: 'client-workstations:refresh',
  changed: 'client-workstations:changed',
  generateKey: 'client-workstations:generate-key',
  test: 'client-workstations:test',
  add: 'client-workstations:add',
  open: 'client-workstations:open',
  update: 'client-workstations:update',
  remove: 'client-workstations:remove',
  signInAgain: 'client-workstations:sign-in-again',
  abort: 'client-workstations:abort',
} as const;

/**
 * 「检查主机更新…」 for a remote host, for the host preload and the main process only. `ready` (page → main, a boolean):
 * the page has a listener now, or none any more; `request` (main → page): the menu item was chosen.
 */
export const CLIENT_HOST_UPDATE = {
  ready: 'client-host-update:ready',
  request: 'client-host-update:request',
} as const;

/**
 * 「设置…」, for the host preload and the main process only. `ready` (page → main, a boolean): the page has a listener
 * now, or none any more; `request` (main → page): the menu item was chosen.
 */
export const CLIENT_SETTINGS = {
  ready: 'client-settings:ready',
  request: 'client-settings:request',
} as const;

/**
 * The SSH install channels, for the host preload and the main process only. `identity` and `targets` answer any
 * host page; the rest only the shown one, and a session or run only the page that started it.
 */
export const CLIENT_REMOTE_INSTALL = {
  identity: 'client-remote-install:identity',
  targets: 'client-remote-install:targets',
  connect: 'client-remote-install:connect',
  listDirectories: 'client-remote-install:list-directories',
  aihubTargets: 'client-remote-install:aihub-targets',
  saveAihubTarget: 'client-remote-install:save-aihub-target',
  forgetAihubTarget: 'client-remote-install:forget-aihub-target',
  checkAihubUpgrade: 'client-remote-install:check-aihub-upgrade',
  startAihubUpgrade: 'client-remote-install:start-aihub-upgrade',
  aihubUpgradeJob: 'client-remote-install:aihub-upgrade-job',
  dismissAihubUpgrade: 'client-remote-install:dismiss-aihub-upgrade',
  /** Main → every host page that used this bridge: (AIHub address, AihubUpgradeJob | null) on each change of a job. */
  aihubUpgradeEvent: 'client-remote-install:aihub-upgrade',
  close: 'client-remote-install:close',
} as const satisfies Record<Exclude<keyof RemoteInstall, 'onAihubUpgrade'> | 'aihubUpgradeEvent', string>;
