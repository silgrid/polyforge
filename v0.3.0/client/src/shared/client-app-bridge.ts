// The Electron client exposes this bridge to the workstation page it shows; a browser tab has none.
// The app checks and installs its own updates from its menu, so the page never reads or drives them.
export const releasesUrl = 'https://github.com/silgrid/polyforge/releases';
/** GitHub's device-code page, which 设置 → 常规 → GitHub opens for a gh login (workstation/service/github.ts). */
export const githubDeviceUrl = 'https://github.com/login/device';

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
  /** The calling window shows this host. */
  current: boolean;
  status: WorkstationStatus;
  install?: WorkstationInstall;
};

export type WorkstationFailureCode =
  | 'invalid' | 'duplicate' | 'not-found' | 'busy'
  | 'unreachable' | 'timeout' | 'tls' | 'not-workstation' | 'host-mismatch'
  | 'key-rejected' | 'rate-limited' | 'load-failed';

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
/** An empty or missing key keeps the saved one: a generated key is shown only once. */
export type WorkstationChange = { name?: string; origin?: string; key?: string };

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
  /** Saves nothing: reachable, a Polyforge host, Host matches, key accepted. With `id` and no `key`, uses the saved key. */
  test(input: { origin: string; key?: string; id?: WorkstationId }): Promise<WorkstationResult>;
  /** Checks, signs in, saves, then opens; any failure saves nothing. */
  add(draft: WorkstationDraft): Promise<WorkstationResult<{ id: WorkstationId }>>;
  /** Shows `id`, signing in with its saved key first; the calling window hides and stays open. */
  open(id: WorkstationId): Promise<WorkstationResult>;
  /** Changes the name, address or key; a new address of the shown host reopens it; `options.open` opens it after saving. */
  update(id: WorkstationId, change: WorkstationChange, options?: { open?: boolean }): Promise<WorkstationResult>;
  /** Removes a remote host from this Mac: never 'local', never the one shown. */
  remove(id: WorkstationId): Promise<WorkstationResult>;
  /** After a 401 on the page: signs the window's host in again with the saved key and reloads the page. */
  signInAgain(): Promise<WorkstationResult>;
  /**
   * Where 「新建 Docker 主机」 downloads the Linux installer: `url` on the Bundle channel of this Mac's own host image
   * and `version`, that image's version (vX.Y.Z-dev.N), for the installer's --version. Null when this app has no own
   * host or its image names neither; the page then hides 「新建 Docker 主机」.
   */
  installerSource(): Promise<{ url: string; version: string } | null>;
};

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
  | 'disconnected' | 'cancelled' | 'remote-failed' | 'install-failed';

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
  | 'port' | 'disk' | 'dirs' | 'download' | 'registry' | 'selinux' | 'cgroup';
export type HostCheck = {
  id: HostCheckId;
  /** 'fail' blocks the install; 'warn' does not. */
  status: 'pass' | 'warn' | 'fail';
  message: string;
  /** Commands to run on the server as root, one per line. */
  fix?: string;
  /** On the failed 'docker' check when the app can install Docker (PrecheckResult.dockerInstall.auto). */
  action?: 'install-docker';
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
  storage: 'directories' | 'volumes';
  state: 'running' | 'stopped' | 'restarting';
  health?: 'healthy' | 'unhealthy' | 'starting';
  /** vX.Y.Z[-dev.N|-gmi.N] from the image tag; absent when no tag names it. */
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
};

/** WorkstationInstall plus optional resource limits; absent = the installer's default (70 % of the server). */
export type InstallPlan = WorkstationInstall & { cpus?: number; memoryMiB?: number };
/** 'keep' reads the key from that container on the server (upgrade, keeps browser logins). */
export type InstallKey = { kind: 'new'; key: string } | { kind: 'keep'; container: string };

/** What a run does: install Docker, or install the Polyforge host. */
export type RemoteRunKind = 'docker' | 'host';
export type HostInstallPhase = 'download' | 'install' | 'verify' | 'open';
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
   */
  connect(input: SshTarget & { auth: SshAuth; trust?: string; replace?: boolean }):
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
  /** Starts the installer; progress and the outcome arrive through onEvent. */
  install(session: string, input: { name: string; plan: InstallPlan; key: InstallKey }): Promise<SshResult<{ run: string }>>;
  /** Ctrl-C to the run's process group; resolves when the run has ended. */
  cancel(run: string): Promise<void>;
  /** docker update on the station container; takes effect at once. */
  updateResources(session: string, input: { container: string; cpus: number; memoryMiB: number }): Promise<SshResult>;
  /** Calls `listener` with every run's events; returns the unsubscribe function. */
  onEvent(listener: (event: RemoteInstallEvent) => void): () => void;
  /** Ends the session (also when the window goes away). */
  close(session: string): Promise<void>;
};

export type ClientAppBridge = {
  /** Present in a Mac app with an inset title bar. */
  windowChrome?: WindowChrome;
  /**
   * Sets the app's theme (Electron nativeTheme.themeSource) and the window background to match the page's theme.
   * Throws a TypeError for any other value. Present in every client app of this version; older apps have none.
   */
  setThemeSource?(theme: 'system' | 'light' | 'dark'): void;
  /** Switching between and adding hosts; present on each host page's main frame in a new Mac app, absent elsewhere. */
  workstations?: ClientWorkstations;
  /** Installing a remote host over SSH; the page checks `typeof remoteInstall?.connect === 'function'`. */
  remoteInstall?: RemoteInstall;
};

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
  installerSource: 'client-workstations:installer-source',
} as const;

/**
 * The SSH install channels, for the host preload and the main process only. `identity` and `targets` answer any
 * host window; the rest only the shown one, and a session or run only the window that started it.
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
  /** Main → page: RemoteInstallEvent, to the window that started the run only. */
  event: 'client-remote-install:event',
  close: 'client-remote-install:close',
} as const satisfies Record<Exclude<keyof RemoteInstall, 'onEvent'> | 'event', string>;
