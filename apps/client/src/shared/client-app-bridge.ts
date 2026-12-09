// The Electron client exposes this bridge to the workstation page it shows; a browser tab has none.
// The app checks and installs its own updates from its menu, so the page never reads or drives them.
import type { ManifestSummary } from '@polyforge/shared';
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
  install?: WorkstationInstall;
  /**
   * A remote host: whether this Mac reaches it through its system proxy (the default) or directly; update() changes it
   * and the host's page uses it at once. Absent for this Mac's host (always direct) and in a Mac app before dev.29.
   */
  proxy?: 'system' | 'direct';
  /**
   * An HTTPS host installed or connected over SSH: the SHA-256 fingerprint ('AB:CD:…') of its internal CA, which only
   * this host's page trusts (RemoteInstall.fetchHostCa reads it again). Absent when none is saved.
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

export type WorkstationDraft = { name: string; origin: string; key: string; install?: WorkstationInstall };
/**
 * An empty or missing key keeps the saved one: a generated key is shown only once. `proxy` (a remote host's, see
 * ClientWorkstation.proxy) needs no sign-in; a Mac app before dev.29 ignores it.
 */
export type WorkstationChange = { name?: string; origin?: string; key?: string; proxy?: 'system' | 'direct' };

/** Present on each host page's main frame in a Mac app of this version; older apps and browsers have none. */
export type ClientWorkstations = {
  /** This Mac's host (if bundled) first, then remote hosts in the order added; stale ones are probed in the background and the result arrives through onChange. */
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
   * Removes the remote host the calling page shows (`id`, its own), from that page only: first the window shows this
   * Mac's host (a stopped one starts, the launcher showing its progress), then the record, key and SSH target go and,
   * after this answer, the calling page closes. Nothing on the server is touched. Any failure to show this Mac's host
   * (no own host, busy, a failed start or load, another host or the launcher taking the window meanwhile) deletes
   * nothing. Absent in a Mac app before dev.26: the page then offers no removal of the shown host.
   */
  removeCurrent?(id: WorkstationId): Promise<WorkstationResult>;
  /**
   * After a 401 on the page: signs the page's host in again with the saved key and reloads the page; `reload: false`
   * keeps the page, which sends the request that met the 401 again (renderer/host-login.ts). An app before it reloads.
   */
  signInAgain(options?: { reload: false }): Promise<WorkstationResult>;
  /**
   * Where 「新建 Docker 主机」 downloads the Linux installer: the installer of this app's own release on its channel, from
   * the channel's signed installer manifest (main/installer-source.ts). Null when this app has no own host or the
   * channel has no installer for its release; the page then hides 「新建 Docker 主机」. A Mac app before dev.26 answers
   * without `sha256` (its installer took --version and pulled from ghcr.io): the page treats that as null too.
   */
  installerSource(): Promise<InstallerSource | null>;
};

/** The installer bundle of an app's release: `version` is vX.Y.Z[-dev.N|-rc.N]; `sha256` and `size` are the bundle's. */
export type InstallerSource = { url: string; version: string; sha256: string; size: number };

// ---- Installing a remote host over SSH (Mac app) ----
// The page sends structured values only; the main process builds every remote script from the pure functions in
// shared/workstation-install.ts and checks each value again with them. Phase one logs in as root only.

/** Every field of the add dialog a failure can point at. */
export type RemoteInstallField =
  | 'name' | 'address' | 'port' | 'dataDir' | 'workspaceDir' | 'key' | 'cpus' | 'memoryMiB'
  | 'sshHost' | 'sshPort' | 'sshUser' | 'password'
  | 'dataRoot' | 'logMaxSize' | 'logMaxFile';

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
  | 'not-root' | 'docker-present' | 'docker-unsupported'
  | 'disconnected' | 'cancelled' | 'remote-failed' | 'install-failed'
  /** An image upgrade: the installer exited 10, the new image did not become healthy; the host runs its previous image again. */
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
  /** updateResources, an image upgrade: what the failed command printed (its last lines), for 「详情」 to show and copy. */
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

/** Precheck items in display order; 'root' comes first and a non-root login blocks everything after it. */
export type HostCheckId =
  | 'root' | 'os' | 'bash' | 'tools' | 'docker' | 'docker-service' | 'engine' | 'compose'
  | 'port' | 'disk' | 'dirs' | 'user' | 'download' | 'selinux' | 'cgroup';
export type HostCheck = {
  id: HostCheckId;
  /** 'fail' blocks the install; 'warn' does not. */
  status: 'pass' | 'warn' | 'fail';
  message: string;
  /** Commands to run on the server as root, one per line. */
  fix?: string;
  /**
   * 'install-docker': on the failed 'docker' check when the app can install Docker (PrecheckResult.dockerInstall.auto).
   * 'use-port': on the failed 'port' check, `port` is the first free one above it (「改用 N」 checks again with it).
   */
  action?: 'install-docker' | 'use-port';
  port?: number;
};
export type HostFacts = {
  /** os-release PRETTY_NAME, e.g. 'Ubuntu 24.04.1 LTS'. */
  system: string;
  cpus: number;
  /** MemTotal in MiB, rounded down. */
  memoryMiB: number;
  docker?: string;
  compose?: string;
};

/** Whether the app may install Docker on a server without it; only then is installDocker allowed. */
export type DockerInstallOffer =
  | { auto: true }
  /** 'system': get.docker.com does not support this distribution; 'systemd': no systemd to run the service. */
  | { auto: false; reason: 'system' | 'systemd' };

/**
 * /etc/docker/daemon.json for a Docker the app installs (never written when Docker is already there):
 * data-root, and the json-file log driver with these log-opts.
 */
export type DockerInstallOptions = {
  /** An absolute directory; default /var/lib/docker. */
  dataRoot: string;
  /** log-opts max-size: digits and k, m or g; default '10m'. */
  logMaxSize: string;
  /** log-opts max-file: 1–100; default 3. */
  logMaxFile: number;
};

export type HostVersionComparison = 'same' | 'older' | 'newer' | 'unknown';

/** A Polyforge host found on the server (a pf-station-<24 hex> Compose project's station container). */
export type ExistingHost = {
  /** Full container id; the handle for connectExisting / startExisting / install keep / updateResources. */
  container: string;
  origin: string;
  dataDir: string;
  /** Unknown for a pre-dev.19 install kept in Docker volumes. */
  workspaceDir?: string;
  /**
   * 'volumes' (and an absent workspaceDir): transition code of the volume to directory migration (install-workstation.sh's
   * migration block); delete with that block, after the first formal v0.3.0 tag is released and every owner machine
   * has migrated.
   */
  storage: 'directories' | 'volumes';
  state: 'running' | 'stopped' | 'restarting';
  health?: 'healthy' | 'unhealthy' | 'starting';
  /** vX.Y.Z[-dev.N|-rc.N|-gmi.N] from the image tag; absent when no tag names it. */
  version?: string;
  /** compareHostVersions(version, installerSource().version): 'older' means this host is older than the app's. */
  compare: HostVersionComparison;
  /** Current limits; absent when unlimited. */
  cpus?: number;
  memoryMiB?: number;
  /** This Mac already lists a host with the same origin. */
  savedId?: WorkstationId;
};

export type PrecheckResult = {
  checks: HostCheck[];
  facts: HostFacts;
  hosts: ExistingHost[];
  /** Present only while Docker is missing; the checks that need Docker are left out until it is there. */
  dockerInstall?: DockerInstallOffer;
  /**
   * The container of the host whose data directory the plan names (the same Compose project): installing reinstalls
   * that host with a new key, so the page offers connecting to it first and install() takes only a confirmed `replace`.
   */
  target?: string;
};

/**
 * WorkstationInstall plus optional resource limits (absent = the installer's default, 70 % of the server) and
 * `aihub: true`, the installer's --aihub: start the built-in AIHub once the host is up (absent = leave it as it is). A
 * Mac app before it ignores `aihub` and installs without it; the main process adds the Mac account as --aihub-owner.
 */
export type InstallPlan = WorkstationInstall & { cpus?: number; memoryMiB?: number; aihub?: true };
/** 'keep' reads the key from that container on the server (upgrade, keeps browser logins). */
export type InstallKey = { kind: 'new'; key: string } | { kind: 'keep'; container: string };

/** What a run of the add dialog does: install Docker or install the Polyforge host. */
export type RemoteRunKind = 'docker' | 'host';
export type HostInstallPhase = 'download' | 'install' | 'verify' | 'open';
/** An image upgrade: downloading and checking the installer, then install-workstation.sh --upgrade. */
export type ImageUpgradePhase = 'download' | 'install';

/**
 * The image upgrade of one host, a job of the Mac main process (one per host): it runs on when the page that started it
 * closes or reloads, and its outcome stays until dismissed (lost when the app quits). A snapshot; startImageUpgrade,
 * imageUpgradeJob and onImageUpgrade give it.
 */
export type ImageUpgradeJob = {
  host: WorkstationId;
  /** 'connect': logging in over SSH, finding the host's container and reading its key; then the installer run's. */
  phase: 'connect' | ImageUpgradePhase;
  /** The installer's version, once the channel's envelope is read. */
  version?: string;
  /** The run's last 200 stdout lines (ANSI stripped, the key masked), for installerProgress. */
  lines: string[];
  /** Date.now() at the start and at the end. */
  started: number;
  finished?: number;
  /** Present once it ended: done, 'rolled-back' (exit 10) or why not, a failure with the installer's lines as `detail`. */
  result?: SshResult<{ version: string }>;
  /**
   * Set just before `result` when the installer moved the HTTP host to HTTPS on the same host and port (dev.31): its new
   * origin, which the saved host now has (its CA read over SSH, its shown page opened there); with `error`, why the app
   * could not follow (the host is to be connected over SSH once). A page before dev.31 ignores it.
   */
  moved?: { origin: string; error?: string };
};
export type DockerInstallPhase = 'config' | 'download' | 'install' | 'start' | 'verify';

export type RemoteInstallEvent =
  | { run: string; kind: 'host'; type: 'phase'; phase: HostInstallPhase }
  | { run: string; kind: 'docker'; type: 'phase'; phase: DockerInstallPhase }
  /** stdout/stderr lines, ANSI stripped, batched every 100 ms; a line holding the key is masked. */
  | { run: string; kind: RemoteRunKind; type: 'log'; stream: 'out' | 'err'; lines: string[] }
  | { run: string; kind: 'host'; type: 'done'; result: WorkstationResult<{ id: WorkstationId }> | SshFailure }
  /** After a Docker install the page runs precheck again for the versions. */
  | { run: string; kind: 'docker'; type: 'done'; result: SshResult };

/** Present on each host page's main frame in a Mac app with SSH install; absent in older apps and browsers. */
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
  /** Read-only checks for `plan` ('root' first), the server's facts and its Polyforge hosts. Reconnects first. */
  precheck(session: string, plan: InstallPlan): Promise<SshResult<PrecheckResult>>;
  /** The server's Polyforge hosts only (settings: resource limits). */
  hosts(session: string): Promise<SshResult<{ facts: HostFacts; hosts: ExistingHost[] }>>;
  /**
   * Installs Docker with get.docker.com, writing daemon.json first: exactly dockerInstallPreview(options), which the
   * page showed and the user confirmed. Refused ('docker-present') when Docker is there. Progress arrives through onEvent.
   */
  installDocker(session: string, options: DockerInstallOptions): Promise<SshResult<{ run: string }>>;
  /** Reads the host's key from its container and adds (or re-keys) and opens it; the key never reaches the page. */
  connectExisting(session: string, input: { container: string; name: string }):
    Promise<WorkstationResult<{ id: WorkstationId }> | SshFailure>;
  /** docker start, waits for health (≤ 180 s), then connectExisting. */
  startExisting(session: string, input: { container: string; name: string }):
    Promise<WorkstationResult<{ id: WorkstationId }> | SshFailure>;
  /**
   * Starts the installer; progress and the outcome arrive through onEvent. A plan whose data directory holds a host
   * already (PrecheckResult.target) is refused unless `key` keeps that host's key (an upgrade) or `replace` names its
   * container (the reinstall the user confirmed).
   */
  install(session: string, input: { name: string; plan: InstallPlan; key: InstallKey; replace?: string }): Promise<SshResult<{ run: string }>>;
  /** Ctrl-C to the run's process group; resolves when the run has ended. */
  cancel(run: string): Promise<void>;
  /**
   * docker update on the station container (`container` from hosts()): CPUs and memory together, at once, without
   * recreating it. A memory limit below what the host uses now makes the kernel kill its processes, and Docker then
   * restarts the container. 'disconnected': the connection dropped, so whether it ran is unknown.
   */
  updateResources(session: string, input: { container: string; cpus: number; memoryMiB: number }): Promise<SshResult>;
  /**
   * Starts the image upgrade of the saved host `host` (a remote host with a saved SSH target), a job of the main process:
   * over SSH with the app key, the host's container found by its address, the channel's newest signed installer
   * envelope (installer/manifest.json) downloaded and its sha256 checked on the server, then
   * `install-workstation.sh --upgrade --data-dir <the host's> --key-stdin`, the key read from the container. The station
   * container restarts; the state on the data directory stays. While the host's job runs, a start attaches to it
   * (`attached: true`) instead of starting another; a start after an outcome replaces it. Absent before dev.27.
   */
  startImageUpgrade?(host: WorkstationId): Promise<SshResult<{ job: ImageUpgradeJob; attached: boolean }>>;
  /** The host's image upgrade job, running or ended and not dismissed; null when there is none. */
  imageUpgradeJob?(host: WorkstationId): Promise<ImageUpgradeJob | null>;
  /** Drops the host's ended job (its outcome); a running job stays. */
  dismissImageUpgrade?(host: WorkstationId): Promise<void>;
  /**
   * Reads the internal CA of the saved HTTPS host `host` again over SSH (the saved target, the app key): the root
   * certificate of the Caddy front of the host's Compose project, found on the server by the host's address. It replaces
   * the saved one; the host's page opens again in a partition that trusts it (when it changed), and nothing else trusts
   * it. Refused for an HTTP host or one without a saved SSH target. Absent before dev.29.
   */
  fetchHostCa?(host: WorkstationId): Promise<SshResult<{ fingerprint: string }>>;
  /** Calls `listener` with each change of any host's job (null: dismissed); returns the unsubscribe function. */
  onImageUpgrade?(listener: (host: WorkstationId, job: ImageUpgradeJob | null) => void): () => void;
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
  /** Calls `listener` with every run's events; returns the unsubscribe function. */
  onEvent(listener: (event: RemoteInstallEvent) => void): () => void;
  /**
   * Ends the session (also when the page goes away): its run gets Ctrl-C, or the request still running on it is
   * abandoned, its SSH connection dropped at once ('cancelled'). A login `attempt` still running is abandoned the same way.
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
  /** The data migration panel's main-process half (Mac app, dev.29 and later); absent in browsers, phone apps and older Mac apps. */
  migration?: ClientMigration;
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
export type UpdateChannel = 'release' | 'rc' | 'dev';
export const UPDATE_CHANNELS: readonly UpdateChannel[] = ['release', 'rc', 'dev'];
/** Every preview is published to rc. */
export const DEFAULT_UPDATE_CHANNEL: UpdateChannel = 'rc';
export const UPDATE_CHANNEL_LABELS: Readonly<Record<UpdateChannel, string>> = { release: '正式版', rc: '预览版', dev: '开发版' };
export const isUpdateChannel = (value: unknown): value is UpdateChannel => UPDATE_CHANNELS.includes(value as UpdateChannel);

/**
 * polyforgeClient.updateChannel: the saved choice, and saving another. A switch only moves forward: what runs is
 * updated once the chosen channel's newest is newer than it, never downgraded. dev is offered and read only while the
 * shown host is eligible (`eligible`, its GET /api/host/dev-channel-eligibility answer); a saved dev reads rc otherwise.
 */
export type ClientUpdateChannel = {
  get(): Promise<UpdateChannel>;
  set(channel: UpdateChannel): Promise<{ ok: true } | { ok: false; message: string }>;
  /** This page's host's dev channel eligibility, after each check. */
  eligible(eligible: boolean): void;
};

/** polyforgeClient.updateChannel's channels (page → main). Electron IPC of the Mac app: a step agent cannot reach it. */
export const CLIENT_UPDATE_CHANNEL = {
  get: 'client-update-channel:get',
  set: 'client-update-channel:set',
  eligible: 'client-update-channel:eligible',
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
  removeCurrent: 'client-workstations:remove-current',
  signInAgain: 'client-workstations:sign-in-again',
  installerSource: 'client-workstations:installer-source',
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
  precheck: 'client-remote-install:precheck',
  hosts: 'client-remote-install:hosts',
  installDocker: 'client-remote-install:install-docker',
  connectExisting: 'client-remote-install:connect-existing',
  startExisting: 'client-remote-install:start-existing',
  install: 'client-remote-install:install',
  cancel: 'client-remote-install:cancel',
  updateResources: 'client-remote-install:update-resources',
  startImageUpgrade: 'client-remote-install:start-image-upgrade',
  imageUpgradeJob: 'client-remote-install:image-upgrade-job',
  dismissImageUpgrade: 'client-remote-install:dismiss-image-upgrade',
  fetchHostCa: 'client-remote-install:fetch-host-ca',
  aihubTargets: 'client-remote-install:aihub-targets',
  saveAihubTarget: 'client-remote-install:save-aihub-target',
  forgetAihubTarget: 'client-remote-install:forget-aihub-target',
  checkAihubUpgrade: 'client-remote-install:check-aihub-upgrade',
  startAihubUpgrade: 'client-remote-install:start-aihub-upgrade',
  aihubUpgradeJob: 'client-remote-install:aihub-upgrade-job',
  dismissAihubUpgrade: 'client-remote-install:dismiss-aihub-upgrade',
  /** Main → page: RemoteInstallEvent, to the page that started the run only. */
  event: 'client-remote-install:event',
  /** Main → every host page that used this bridge: (host, ImageUpgradeJob | null) on each change of a job. */
  imageUpgradeEvent: 'client-remote-install:image-upgrade',
  /** Main → every host page that used this bridge: (AIHub address, AihubUpgradeJob | null) on each change of a job. */
  aihubUpgradeEvent: 'client-remote-install:aihub-upgrade',
  close: 'client-remote-install:close',
} as const satisfies Record<Exclude<keyof RemoteInstall, 'onEvent' | 'onImageUpgrade' | 'onAihubUpgrade'> | 'event' | 'imageUpgradeEvent' | 'aihubUpgradeEvent', string>;

// ---- Data migration (Mac app, dev.29; MIGX design §1.1, §2, §6, appendix A.3) ----
// The panel lives in the shown host's page; a job belongs to its target host B. To a target other than its own host
// the page goes through the main process, which forwards only B's /api/migrations routes with B's own login (B's
// partition, signed in again once on a lost login). The main process also installs and removes B's one-time key on a
// saved host with the app key, saves B's export kit, and moves a package from this Mac's Docker (or files) into this
// Mac's host. Structured values only; a browser has none of this.

export type MigrationMethod = 'GET' | 'POST' | 'DELETE';

/** One request to B: `path` is '/api/migrations…' as the relay table allows, query included; `body` with POST only. */
export type MigrationRequest = { method: MigrationMethod; path: string; body?: unknown };

export type MigrationFailureCode =
  // Reaching and signing in to the target host: remote-auth.ts authFailure's codes, its sentence in `message`.
  | 'not-found' | 'unreachable' | 'timeout' | 'tls' | 'key-rejected' | 'rate-limited' | 'host-mismatch' | 'not-workstation'
  // B answered an error to a step the main process ran (connectSaved, saveKit): `status` and B's error body.
  | 'host-error'
  // SSH to a saved source host with the app key (connectSaved, removeKey); `message` from the SSH install's copy.
  | 'no-ssh-target' | 'ssh-host-unknown' | 'ssh-host-changed' | 'ssh-key-rejected' | 'ssh-unreachable' | 'ssh-timeout'
  | 'ssh-failed'
  // saveKit: the save panel was dismissed; the bytes do not match B's X-Kit-SHA256.
  | 'cancelled' | 'kit-corrupt'
  // This Mac's Docker and files (local*, pumpLocal, cancelLocal, installKit).
  | 'no-local-host' | 'engine-missing' | 'container-missing' | 'container-stopped' | 'not-package' | 'docker-failed' | 'state'
  // installKit: the install script failed in the container or on this Mac (`detail`: its last stderr line).
  | 'install-failed';

/** A failure comes back as a value; a refused sender or argument rejects the promise instead (REFUSED). */
export type MigrationFailure = {
  ok: false;
  code: MigrationFailureCode;
  /** The shared sentence for the target host's codes and the SSH codes; absent for the rest (the page's MIGRATION_COPY). */
  message?: string;
  /** 'host-error': B's HTTP status and its error body as is ({ error, ok:false, code }). */
  status?: number;
  body?: unknown;
  /** connectSaved: the job B made before a later step failed; the page shows it (and may cancel or retry it). */
  jobId?: string;
  /** 'ssh-failed', 'docker-failed', 'install-failed': the last stderr line. */
  detail?: string;
  /** 'rate-limited': seconds. */
  retryAfter?: number;
};
export type MigrationResult<T extends object = object> = ({ ok: true } & T) | MigrationFailure;

/** B's answer as is: its HTTP status and JSON body (A.1: { job }, { jobs }, { containers }, …, or { error, ok:false, code }). */
export type MigrationRelayResult = MigrationResult<{ status: number; body: unknown }>;

/**
 * The engines on this Mac the main process probes, each a fixed socket under the user's home or /var/run:
 * docker-desktop ~/.docker/run/docker.sock, docker /var/run/docker.sock, orbstack ~/.orbstack/run/docker.sock,
 * colima ~/.colima/default/docker.sock. 'mac' is this Mac's own files (a bare-metal v0.2 pf): a typed path only.
 */
export type LocalEngineId = 'docker-desktop' | 'docker' | 'orbstack' | 'colima';
export type LocalSourceKind = LocalEngineId | 'mac';
/** An engine that answered; two sockets of one engine (a symlink) are listed once. */
export type LocalEngine = { id: LocalEngineId; socket: string; version: string };
/** `id`: the full 64-hex container id; `candidate`: looks like the old environment (compose service workstation*, or an image naming polyforge/workstation). */
export type LocalContainer = { id: string; name: string; image: string; state: string; candidate: boolean };
/**
 * `mtime` in ms; `sha256` from the `.sha256` file beside it (a mac-local job needs it); `manifest`: what the package
 * says of itself, absent when its manifest runs past the head the app reads.
 */
export type LocalPackage = { path: string; size: number; mtime: number; sha256?: string; manifest?: ManifestSummary };

/** window.polyforgeClient.migration in a Mac app of dev.29 or later. */
export type ClientMigration = {
  /** Forwards one request to `host`'s /api/migrations routes (relay table); GET from any host page, POST and DELETE from the shown one. */
  relay(host: WorkstationId, request: MigrationRequest): Promise<MigrationRelayResult>;
  /**
   * A saved host as the source (shown page only): POST /api/migrations on `target` with the source's SSH target and the
   * app's known_hosts line, B's one-time public key appended on `source` over SSH with the app key, then
   * POST …/login { method:'installed', confirmHostKey:true }. `job` is B's MigrationJob after the login.
   */
  connectSaved(input: { target: WorkstationId; source: WorkstationId; workspace: string }): Promise<MigrationResult<{ job: unknown }>>;
  /** Removes job `jobId`'s key line (tag 'pf-migx:<jobId>:') from `source`'s authorized_keys over SSH (shown page only). */
  removeKey(input: { source: WorkstationId; jobId: string }): Promise<MigrationResult>;
  /** Downloads `host`'s GET /api/migrations/kit, asks where to save it and writes it (shown page only). */
  saveKit(host: WorkstationId): Promise<MigrationResult<{ file: string; sha256: string }>>;
  /** The engines that answer now (any host page). */
  localEngines(): Promise<MigrationResult<{ engines: LocalEngine[] }>>;
  /** docker ps -a of `engine` (any host page). */
  localContainers(engine: LocalEngineId): Promise<MigrationResult<{ containers: LocalContainer[] }>>;
  /**
   * Packages in a running container (find under /workspace, /root and /home, PACKAGE_FIND's depth, 20 s), or the one at `path` (also in a
   * stopped container, or on this Mac with engine 'mac'). Any host page.
   */
  localPackages(input: { engine: LocalSourceKind; container?: string; path?: string }): Promise<MigrationResult<{ packages: LocalPackage[] }>>;
  /**
   * Starts (or attaches to) moving mac-local job `jobId`'s package into this Mac's host, from the offset B reports, and
   * on until B has it all, then POST …/pumped. Arguments must equal the job's source. Shown page only. Progress: the
   * job's own (relay GET). The app resumes such jobs by itself when it starts.
   */
  pumpLocal(input: { jobId: string; engine: LocalSourceKind; container?: string; path: string }): Promise<MigrationResult>;
  /** Stops the job's pump, then POST /api/migrations/<jobId>/cancel on this Mac's host; B's answer as relay's. Shown page only. */
  cancelLocal(jobId: string): Promise<MigrationRelayResult>;
  /**
   * The export tool (dev.30): this Mac's host's export kit into a running container of `engine`, as its default user, or
   * with engine 'mac' and no container (polyforge#319) into this Mac's user's own: Pi's and Claude Code's skills
   * directories get export-v02 (`installed`: their paths there). Shown page only. A Mac app of dev.29 has no such member:
   * the page checks for it before offering the button; one of dev.30–dev.31 refuses engine 'mac' (REFUSED).
   */
  installKit(input: { engine: LocalEngineId; container: string } | { engine: 'mac' }): Promise<MigrationResult<{ installed: string[] }>>;
};

/** The migration channels, for the host preload and the main process only. */
export const CLIENT_MIGRATION = {
  relay: 'client-migration:relay',
  connectSaved: 'client-migration:connect-saved',
  removeKey: 'client-migration:remove-key',
  saveKit: 'client-migration:save-kit',
  localEngines: 'client-migration:local-engines',
  localContainers: 'client-migration:local-containers',
  localPackages: 'client-migration:local-packages',
  pumpLocal: 'client-migration:pump-local',
  cancelLocal: 'client-migration:cancel-local',
  installKit: 'client-migration:install-kit',
} as const satisfies Record<keyof ClientMigration, string>;
