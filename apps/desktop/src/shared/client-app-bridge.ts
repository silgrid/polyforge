import type { AppFileResult, AppFileSource, MobileAccessBridge, PageBridge, SshFailureCode, WorkstationOfflineReason, WorkstationStatus } from '@polyforge/ui/kit/browser';
// The Electron client exposes this bridge to the host page it shows; a browser tab has none.
import type { AihubCheck, AihubUpgradeInput, AihubUpgradeJob } from './aihub-upgrade.ts';

export const androidDownloadUrl = 'https://polyforge.silgrid.ai/#android';
/** The only site the launcher's dialogs may open (main/workstation-url.ts isTailscaleLoginPage). */
export const tailscaleLoginHost = 'login.tailscale.com';

/** 'local' is this Mac's own host; a remote one is 'r-' and 16 lowercase hex digits, kept when its address changes. */
export type WorkstationId = string;

/** A row never carries the key. */
export type ClientWorkstation = {
  id: WorkstationId;
  local: boolean;
  name: string;
  origin: string;
    /** The calling page shows this host. */
  current: boolean;
  status: WorkstationStatus;
    /** Absent on this Mac's own row and when nothing explains it: a plain offline badge then. */
  offlineReason?: WorkstationOfflineReason;
    /** The remote host's pinned certificate; absent when it uses system trust. */
  certificate?: { fingerprint256: string; validTo?: string };
    /** How this Mac reaches a remote host; absent for its own (always direct) and in an older app. */
  proxy?: 'system' | 'direct';
    /** This Mac's own host only. 'unfinished': an operation stopped halfway, and only installing again goes on. 'stopped': the
     * supervisor is not running. */
  localPhase?: 'absent' | 'unfinished' | 'stopped' | 'running';
    /** On a tailnet (*.ts.net): this app has no node that reaches it, so the row only offers its removal. */
  legacy?: true;
};

export type WorkstationFailureCode =
  | 'invalid' | 'duplicate' | 'not-found' | 'busy'
  | 'unreachable' | 'timeout' | 'tls' | 'not-workstation' | 'host-mismatch' | 'https-required'
  | 'key-rejected' | 'rate-limited' | 'load-failed'
    /** The page abandoned the call (abort). */
  | 'cancelled';

/** A value, so its sentence reaches the page without Electron's IPC error wrapping. */
export type WorkstationFailure = {
  ok: false;
  code: WorkstationFailureCode;
    /** From WORKSTATION_COPY; the page shows it as is for a code it does not know. */
  message: string;
  field?: 'name' | 'origin' | 'key' | 'install';
    /** Seconds, for 'rate-limited'. */
  retryAfter?: number;
    /** code === 'tls' 时：服务器叶证书，供用户核对后回传 cert 重试/添加。 */
  certificate?: { pem: string; fingerprint256: string; validTo?: string };
    /** This Mac's own host did not start: the end of its station log. */
  log?: string;
};
export type WorkstationResult<T extends object = object> = ({ ok: true } & T) | WorkstationFailure;

export type WorkstationDraft = { name: string; origin: string; key: string; cert?: string; attempt?: string };
/** An empty or missing key keeps the saved one: a generated key is shown only once. A new `proxy` needs no sign-in. */
export type WorkstationChange = { name?: string; origin?: string; key?: string; proxy?: 'system' | 'direct' };

/** Absent in older apps and browsers. */
export type ClientWorkstations = {
    /** In the order added; stale ones are probed in the background and the result arrives through onChange. */
  list(): Promise<ClientWorkstation[]>;
    /** Probes every remote host now, 5 s each. */
  refresh(): Promise<ClientWorkstation[]>;
    /** The page's connection bar went down or recovered; main probes once before marking the row disconnected. */
  reportConnection?(down: boolean): void;
  onChange(listener: (rows: ClientWorkstation[]) => void): () => void;
    /** base64url of 32 random bytes. */
  generateKey(): Promise<string>;
    /** Saves nothing. With `id` and no `key`, uses the saved key. `attempt`: the page's id for this call, which abort() abandons. */
  test(input: { origin: string; key?: string; id?: WorkstationId; cert?: string; attempt?: string }): Promise<WorkstationResult>;
    /** Any failure, or an abort before saving, saves nothing. */
  add(draft: WorkstationDraft & { attempt?: string }): Promise<WorkstationResult<{ id: WorkstationId }>>;
    /** Stops a test's or add's requests to the host at once ('cancelled'); an add already saving goes on. */
  abort?(attempt: string): Promise<void>;
    /** Signs in with the saved key first; the calling page is detached and kept. */
  open(id: WorkstationId): Promise<WorkstationResult>;
    /** This Mac's own host only: the launcher shows in place of the calling page, with the progress and any failure in its row.
     * 'install' reinstalls too. */
  localAction?(action: 'install' | 'start'): Promise<WorkstationResult>;
    /** A new address of the shown host reopens it; `options.open` opens the host after saving. */
  update(id: WorkstationId, change: WorkstationChange, options?: { open?: boolean }): Promise<WorkstationResult>;
    /** Never 'local', never the one shown. */
  remove(id: WorkstationId): Promise<WorkstationResult>;
    /** After a 401, with the saved key; reloads the page unless `reload: false` (the page then sends its request again). An older
     * app always reloads. */
  signInAgain(options?: { reload: false }): Promise<WorkstationResult>;
};

// The page sends structured values only; the main process builds every remote script and checks each value again.

/** Every field a failure can point at. */
export type RemoteInstallField = 'name' | 'address' | 'port' | 'key' | 'sshHost' | 'sshPort' | 'sshUser' | 'password';

/** `host` is lowercase without a trailing dot: a DNS name, IPv4, or IPv6 without brackets. */
export type SshTarget = { host: string; port: number; user: string };
/** OpenSSH's algorithm name ('ssh-ed25519') and fingerprint ('SHA256:…', no '=' padding). */
export type SshHostKey = { algorithm: string; fingerprint: string };
/** The password is used for this one login, then dropped; it is never saved or logged. */
export type SshAuth = { method: 'key' } | { method: 'password'; password: string };

export type SshFailure = {
  ok: false;
  code: SshFailureCode;
    /** From WORKSTATION_COPY; the page shows it as is for a code it does not know. */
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
    /** A structured refusal the page branches on instead of comparing sentences. */
  reason?: 'not-installed' | 'root-install';
};
export type SshResult<T extends object = object> = ({ ok: true } & T) | SshFailure;

/** One key for every server. */
export type SshIdentity = {
    /** 'ssh-ed25519 AAAA… polyforge-mac-YYYYMMDD' */
  publicKey: string;
  fingerprint: string;
    /** authorizedKeyCommand(publicKey): one line to paste on the server as root. */
  appendCommand: string;
    /** The key was unreadable and has been made again: it must be added to the servers again. */
  regenerated?: boolean;
};

export type RemoteInstall = {
    /** The key is created on first use. */
  identity(): Promise<SshIdentity>;
  targets(): Promise<Record<WorkstationId, SshTarget>>;
    /**
     * An unknown server returns 'host-unknown' with its key; call again with `trust` set to that fingerprint (and `replace`
     * for a changed one). A password login adds the app key to /root/.ssh/authorized_keys and checks it. `attempt`: the
     * page's id for this login, which close() abandons while it runs (16–64 of A–Z a–z 0–9 _ -).
     */
  connect(input: SshTarget & { auth: SshAuth; trust?: string; replace?: boolean; attempt?: string }):
    Promise<SshResult<{ session: string; hostKey: SshHostKey; keyAdded: boolean }>>;
    /** By AIHub address (aihubAddress). */
  aihubTargets?(): Promise<Record<string, SshTarget>>;
    /** Saves the target of `session`, a root login on the AIHub's server. */
  saveAihubTarget?(session: string, aihub: string): Promise<SshResult<{ target: SshTarget }>>;
  forgetAihubTarget?(aihub: string): Promise<void>;
    /** Over the AIHub's saved target. */
  checkAihubUpgrade?(aihub: string): Promise<SshResult<AihubCheck>>;
    /** An upgrade needs a drill of the same version and container by this app first, and deletes the old backups that drill named.
     * `follow`: takes up the run 「检查」 found on the server. A start while the AIHub's job runs attaches to it. */
  startAihubUpgrade?(aihub: string, input: AihubUpgradeInput & { follow?: boolean }): Promise<SshResult<{ job: AihubUpgradeJob; attached: boolean }>>;
    /** Running, or ended and not dismissed; null when there is none. */
  aihubUpgradeJob?(aihub: string): Promise<AihubUpgradeJob | null>;
    /** A running job stays. */
  dismissAihubUpgrade?(aihub: string): Promise<void>;
    /** `job` null: dismissed. */
  onAihubUpgrade?(listener: (aihub: string, job: AihubUpgradeJob | null) => void): () => void;
  onCheckProgress?(listener: (event: import('./native-remote.ts').NativeRemoteProgress) => void): () => void;
    /** Also when the page goes away: the request or login `attempt` still running is dropped at once ('cancelled'). */
  close(session: string): Promise<void>;
};

/** A page reads it as Partial<ClientAppBridge> and checks each member it uses: an older Mac app lacks some, a browser has none. */
export type ClientAppBridge = PageBridge & {
    /** The Linux app only. */
  linuxSandbox?(): Promise<import('./linux-sandbox.ts').LinuxSandbox>;
  workstations: ClientWorkstations;
    /** The Mac app's built-in Tailscale node: the phones' way to this Mac's host. */
  mobileAccess?: MobileAccessBridge;
  remoteInstall: RemoteInstall;
  nativeRemote?: import('./native-remote-bridge.ts').NativeRemoteBridge;
    /** The menu's 「设置…」, while this page is the one shown. Subscribing tells the app the page can open its 设置; without a listener
     * the menu shows the launcher's host list. */
  onSettingsRequest(listener: () => void): () => void;
    /** Also on a remote host's page, as it is this Mac's app. Absent in an older Mac app, a phone app and a browser. */
  appUpdate?: ClientAppUpdate;
    /** Absent in an older Mac app, a phone app and a browser. */
  updateChannel?: ClientUpdateChannel;
    // The phone app (Android) only, from here on. It has no workstations or remoteInstall: it keeps its own host list.
    /** Android versionName. */
  version?: string;
    /** After a 401: the app logs the device in again with its credential (POST /api/devices/login) and resolves true once the
     * new cookie is in the WebView's store, without reloading, so the page can send the request again. On false the app tells
     * the user itself. An app without it gets the page's host key prompt. */
  reauth?(): Promise<boolean>;
    /** The app's own recovery of the way to the host, for the page's one connection bar: `true` while it recovers. Registering
     * calls `listener` at once with the last value. One listener at a time. */
  onConnection?(listener: (down: boolean) => void): () => void;
    /** Checks the way to the host now instead of at the app's next try. */
  retryConnection?(): void;
    /** The system share sheet with `text`, or with a file read as saveFile reads one. */
  share?(input: { text: string } | { source: AppFileSource; name: string; mime: string }): Promise<AppFileResult>;
    /** The hosts the app has saved, in its own order. Asking also starts a fresh look at each, at most every 30 s, for the next
     * call. */
  listHosts?(): Promise<AppHost[]>;
    /** The app logs the device in first; this page is replaced only once the host let it in (the answer may not arrive before).
     * On any failure this page stays and the answer says why. The page's own host: nothing happens, ok. */
  switchHost?(id: string): Promise<AppHostSwitchResult>;
    /** The app's own list, where hosts are added (scan or manual entry) and removed. */
  openHostList?(): void;
};

/** `status` is the app's last look. 'unchecked': not looked at since the app started; 'revoked': the host removed this phone,
 * so pair again in the app's own list. `detail` says why it is 'offline' or 'refused', in the page's language. */
export type AppHost = {
  id: string;
  name: string;
  origin: string;
  current: boolean;
  status: 'online' | 'offline' | 'refused' | 'checking' | 'unchecked' | 'revoked';
  detail?: string;
};

/** 'not-found': the host is not saved. 'revoked': it removed this phone. 'tailscale': the app's embedded node is not connected
 * (log in or wait for approval in the app). 'refused': the host or Tailscale refused the phone. `message` is the app's sentence. */
export type AppHostSwitchResult = { ok: true } | { ok: false; code: 'not-found' | 'revoked' | 'tailscale' | 'unreachable' | 'refused' | 'failed'; message: string };

/** The rest is cut off (`truncated`). */
export const CLIPBOARD_MAX_CHARS = 262_144;

/** It only finds a newer release: the app replaces itself after the native dialog of 「检查更新…」, never at a page's word. */
export type ClientAppUpdate = {
    /** What the last background check found; null when there is none, or none is known (offline, failed). */
  state(): Promise<string | null>;
  onChange(listener: (version: string | null) => void): () => void;
    /** The menu's 「检查更新…」: resolves when it, and the update it leads to, ends. */
  check(): Promise<void>;
};

/** `state` and `check` page → main, `changed` main → every host page. Electron IPC of the Mac app, not a host or AIHub route:
 * a step agent cannot reach it. */
export const CLIENT_APP_UPDATE = {
  state: 'client-app-update:state',
  check: 'client-app-update:check',
  changed: 'client-app-update:changed',
} as const;

/** One channel for the app's own update, host images and shared AIHubs: its name is the channel's directory (/channels/<name>)
 * and every payload's `channel`. */
import type { ChannelName, UpdateChannel } from '@polyforge/contract';
export type { ChannelName, UpdateChannel };
export const UPDATE_CHANNEL_LABELS: Readonly<Record<ChannelName, string>> = { release: '正式版', rc: '预览版', dev: '开发' };

/** A switch only moves forward: the app updates once the newest of the chosen channel and every steadier one is newer than it,
 * never downgraded. */
export type ClientUpdateChannel = {
  get(): Promise<{ channel: ChannelName; choices: ChannelName[] }>;
  set(channel: ChannelName): Promise<{ ok: true } | { ok: false; message: string }>;
};

/** Electron IPC of the Mac app: a step agent cannot reach it. */
export const CLIENT_UPDATE_CHANNEL = {
  get: 'client-update-channel:get',
  set: 'client-update-channel:set',
} as const;

/** For the host preload and the main process only; the launcher has its own. */
export const CLIENT_WORKSTATIONS = {
  list: 'client-workstations:list',
  refresh: 'client-workstations:refresh',
  reportConnection: 'client-workstations:report-connection',
  changed: 'client-workstations:changed',
  generateKey: 'client-workstations:generate-key',
  test: 'client-workstations:test',
  add: 'client-workstations:add',
  open: 'client-workstations:open',
  localAction: 'client-workstations:local-action',
  update: 'client-workstations:update',
  remove: 'client-workstations:remove',
  signInAgain: 'client-workstations:sign-in-again',
  abort: 'client-workstations:abort',
} as const;

/** `ready`, page → main, a boolean: the page has a listener now, or none any more. `request`, main → page: the menu item was
 * chosen. */
export const CLIENT_SETTINGS = {
  ready: 'client-settings:ready',
  request: 'client-settings:request',
} as const;

/** Page → main, for the host preload and the Mac app's own host only. */
export const CLIENT_MOBILE_ACCESS = {
  state: 'client-mobile-access:state',
  setEnabled: 'client-mobile-access:set-enabled',
  login: 'client-mobile-access:login',
} as const;

/** `identity` and `targets` answer any host page; the rest only the shown one, and a session only the page that started it. */
export const CLIENT_REMOTE_INSTALL = {
  identity: 'client-remote-install:identity',
  targets: 'client-remote-install:targets',
  connect: 'client-remote-install:connect',
  aihubTargets: 'client-remote-install:aihub-targets',
  saveAihubTarget: 'client-remote-install:save-aihub-target',
  forgetAihubTarget: 'client-remote-install:forget-aihub-target',
  checkAihubUpgrade: 'client-remote-install:check-aihub-upgrade',
  startAihubUpgrade: 'client-remote-install:start-aihub-upgrade',
  aihubUpgradeJob: 'client-remote-install:aihub-upgrade-job',
  dismissAihubUpgrade: 'client-remote-install:dismiss-aihub-upgrade',
    /** Main → every host page that used this bridge: (AIHub address, AihubUpgradeJob | null). */
  aihubUpgradeEvent: 'client-remote-install:aihub-upgrade',
  close: 'client-remote-install:close',
} as const satisfies Record<Exclude<keyof RemoteInstall, 'onAihubUpgrade' | 'onCheckProgress'> | 'aihubUpgradeEvent', string>;
