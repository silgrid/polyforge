// The Electron client exposes this bridge to the workstation page it shows; a browser tab has none.
// The app checks and installs its own updates from its menu, so the page never reads or drives them.
export const releasesUrl = 'https://github.com/silgrid/polyforge/releases';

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
