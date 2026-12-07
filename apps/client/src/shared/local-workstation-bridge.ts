export const LOCAL_ORIGIN = 'http://127.0.0.1:30143';
export const UPDATE_LOCAL_WORKSTATION = 'local-workstation:update';

export function isLocalWorkstationEntry(address: string): boolean {
  // The entry can carry renderer deep links in the query or fragment.
  return address.split(/[?#]/, 1)[0] === `${LOCAL_ORIGIN}/app/`;
}

/** A local workstation update's current step (main → page). */
export type LocalUpdatePhase = {
  step: 'checking' | 'downloading' | 'switching' | 'installing' | 'reloading';
  /** One sentence for the page, e.g. 「正在更新本机 v0.4.0，服务会短暂中断…」. */
  text: string;
};

/** What the page shows when an update ends. A result that needs recovery goes to the launcher, never to the page. */
export type LocalUpdateResult = {
  status: 'switched' | 'rolled-back' | 'unchanged' | 'failed' | 'cancelled';
  /** One sentence for the page; empty for a cancelled update. */
  message: string;
};

export type LocalUpdateEvents = {
  /** Calls `listener` with each step of an update in progress; returns the unsubscribe function. */
  onUpdatePhase(listener: (phase: LocalUpdatePhase) => void): () => void;
  /**
   * Calls `listener` with each update's outcome; returns the unsubscribe function. An outcome that arrived while no
   * listener was subscribed, including the one that reloaded or reopened this page, goes to the next subscriber once.
   */
  onUpdateResult(listener: (result: LocalUpdateResult) => void): () => void;
};

/** Page → main: show a workspace (or, for null, the workspace root) read-only in Finder, through Kiri's ~/Kiri mount. */
export const REVEAL_LOCAL_WORKSPACE = 'local-workstation:reveal-workspace';
/** Page → main: export both data volumes to a folder the user picks. */
export const EXPORT_LOCAL_DATA = 'local-workstation:export-data';
/** Main → page: the running export's current step. */
export const LOCAL_EXPORT_PROGRESS = 'local-workstation:export-progress';
/** Page → main: select a backup file this app exported in Finder. */
export const REVEAL_LOCAL_EXPORT = 'local-workstation:reveal-export';

/** An export's steps, in order: check, pause the host, copy, resume it, done (only after a successful export). */
export const LOCAL_EXPORT_PHASES = ['preparing', 'pausing', 'copying', 'resuming', 'done'] as const;
export type LocalExportPhase = (typeof LOCAL_EXPORT_PHASES)[number];

/**
 * An export's outcome. `file` is the absolute path of the new `polyforge-backup-<UTC time>.tar.gz` (mode 0600), whose
 * top-level `state/` and `workspace/` hold the two volumes. The file holds the host's login credentials and keys
 * (AIHub tokens, model API keys, Claude and Pi logins): treat it like a password. `message` is one sentence for the page.
 */
export type LocalExportResult =
  | { ok: true; file: string; bytes: number }
  | { ok: false; canceled: true }
  | { ok: false; message: string };

/** Page → main: this Mac's Kiri limits (LocalResources). */
export const LOCAL_RESOURCES = 'local-workstation:resources';
/** Page → main: save the limits, or null for the defaults; they apply when the bundled Kiri engine next starts. */
export const SET_LOCAL_RESOURCES = 'local-workstation:set-resources';
/** Page → main: restart this Mac's host on a fresh bundled Kiri engine, so the saved limits apply. */
export const RESTART_LOCAL = 'local-workstation:restart';

/**
 * Page → main: this Mac's host key, the password the app signs in to its own host with (main/local-auth.ts
 * localSecret). Answered only to the owned local page (main/local-host-key.ts); never over any host HTTP route.
 */
export const LOCAL_HOST_KEY = 'local-workstation:host-key';
/** Page → main: put the host key on the clipboard; the app clears it after LOCAL_HOST_KEY_CLEAR_SECONDS if still there. */
export const COPY_LOCAL_HOST_KEY = 'local-workstation:copy-host-key';
/**
 * Page → main: the app's own update check, the menu's 「检查更新…」 (main/app-update.ts), with the menu's dialogs. Since
 * MACSPLIT (dev.31) the host image is not in the app: Settings → 主机 →「镜像版本」 upgrades it (UPGRADE_LOCAL_IMAGE).
 */
export const CHECK_APP_UPDATE = 'local-workstation:check-app-update';
/**
 * Page → main (MACSPLIT, dev.31): 「升级镜像」 on this Mac's own host, after the page's confirmation. The main process
 * downloads the channel's arm64 base, checks it and restarts the host on it (main/local-workstation.ts upgradeImage); the
 * steps and the outcome reach the page as an update's (onUpdatePhase, onUpdateResult). Only the owned local page; a
 * step agent cannot reach it (Electron IPC of the Mac app, no station or AIHub route).
 */
export const UPGRADE_LOCAL_IMAGE = 'local-workstation:upgrade-image';
/** The app update check's outcome, for the page's line under 「镜像版本」. */
export type AppUpdateCheck =
  | { status: 'latest'; current: string }
  | { status: 'offered'; current: string; version: string }
  | { status: 'failed' }
  /** Another check runs (the menu's), or the package has no release (no bundled base.json). */
  | { status: 'busy' } | { status: 'unavailable' };
/** How long the copied key stays on the clipboard, and how long the page shows it. */
export const LOCAL_HOST_KEY_CLEAR_SECONDS = 60;
/** copyHostKey's answer: never the key itself. */
export type LocalHostKeyCopy = { clearAfterSeconds: number };

/** The CPUs and the memory ceiling (MiB) of this Mac's Kiri VM. */
export type LocalResourceLimits = { cpus: number; memoryMiB: number };

/**
 * This Mac's Kiri VM limits. The app passes them to the bundled Kiri engine as KIRI_CPUS and KIRI_MEMORY_MIB, which
 * Kiri reads only when its engine starts: a saved change applies after restartLocal(), or when the engine next starts
 * (a later local start finds the VM without containers and restarts it, or the Mac restarts).
 */
export type LocalResources = {
  /** This Mac: CPU cores and memory (MiB). */
  machine: LocalResourceLimits;
  /** 70 % of this Mac, rounded down; at least 1 CPU. */
  defaults: LocalResourceLimits;
  /** The user's limits; null while the defaults apply. */
  saved: LocalResourceLimits | null;
  /** What setResources accepts, inclusive: cpus 1 … machine.cpus, memoryMiB 2048 … 90 % of machine.memoryMiB. */
  range: { cpus: { min: number; max: number }; memoryMiB: { min: number; max: number } };
  /**
   * What the VM runs with now, as Kiri reports it (`docker info` NCPU, and MemTotal, which sits a few percent under the
   * ceiling); undefined when Kiri does not say, e.g. the host is not running.
   */
  effective?: LocalResourceLimits;
  /**
   * Who started the running Kiri engine: 'bundled' this app's own Kiri (restartLocal can apply the limits), 'other' a
   * Kiri the user installed (restartLocal refuses with WORKSTATION_COPY.resources.userKiri), 'none' no engine found.
   */
  engine: 'bundled' | 'other' | 'none';
  /** Whether `effective` matches the wanted limits (saved ?? defaults); false also while `effective` is unknown. */
  applied: boolean;
};

export type LocalResourcesSaveResult = { ok: true } | { ok: false; message: string };
/** A failed restart; `engine: 'other'` (message WORKSTATION_COPY.resources.userKiri) stops nothing. */
export type LocalRestartResult = { ok: true } | { ok: false; message: string; engine?: 'other' };

/**
 * Page → main: how this Mac's host runs (LocalHostModeState). Only the owned local page; a step agent cannot reach it
 * (Electron IPC of the Mac app, no station or AIHub route).
 */
export const LOCAL_HOST_MODE = 'local-workstation:host-mode';
/** Page → main: save the mode for the next start of this Mac's host, and whether Polyforge opens at login. */
export const SET_LOCAL_HOST_MODE = 'local-workstation:set-host-mode';

/**
 * How this Mac's host runs. 'foreground' (the default): closing the window quits the app and stops the host.
 * 'background': closing the window leaves the app in the menu bar and the host running; quitting the app leaves the host
 * running too, and the menu bar's 「停止本机并退出」 stops it.
 */
export type LocalHostMode = 'foreground' | 'background';
export type LocalHostModeState = {
  /** What the next start of this Mac's host runs with. */
  saved: LocalHostMode;
  /** What the running host started with (a change applies after 「立即重启」); null while it does not run. */
  effective: LocalHostMode | null;
  /** Polyforge opens at login, into the menu bar, and starts this Mac's host (macOS login items). */
  openAtLogin: boolean;
  /** macOS waits for the user to allow the login item in 系统设置 › 通用 › 登录项. */
  loginApproval: boolean;
};
export type LocalHostModeChange = { mode: LocalHostMode; openAtLogin: boolean };
export type LocalHostModeSaveResult = { ok: true } | { ok: false; message: string };

/**
 * window.polyforgeLocalWorkstation: present only on the desktop client's own local workstation page. The page reads it
 * as Partial<LocalWorkstationBridge> and checks each member it uses: an older Mac app lacks some.
 */
export type LocalWorkstationBridge = LocalUpdateEvents & {
  /** Resolves when the update ends on this page; a page the update reloads or replaces learns the outcome from onUpdateResult. */
  update(): Promise<void>;
  /**
   * Opens `~/Kiri/<container>/workspace/<name>` (for null, `~/Kiri/<container>/workspace`) in Finder. Kiri mounts the
   * running container's files there read-only. `name` is one path segment; resolves false when the folder is not there,
   * e.g. Kiri's Finder mount is off or the host is not running.
   */
  revealWorkspace(name: string | null): Promise<boolean>;
  /** Asks for a folder (default ~/Documents) and exports both data volumes there; the host pauses while it copies. */
  exportData(): Promise<LocalExportResult>;
  /** Calls `listener` with each step of an export in progress; returns the unsubscribe function. */
  onExportProgress(listener: (phase: LocalExportPhase) => void): () => void;
  /** Selects `file`, a backup exportData returned since the app started, in Finder; resolves false for any other path. */
  revealExport(file: string): Promise<boolean>;
  /** This Mac's Kiri limits: defaults, saved and effective values (Settings → 主机). */
  resources(): Promise<LocalResources>;
  /** Saves `limits` (0600 in userData), or null to go back to the defaults; nothing restarts. */
  setResources(limits: LocalResourceLimits | null): Promise<LocalResourcesSaveResult>;
  /**
   * Stops the host, stops the bundled Kiri engine (never one the user's own Kiri started) and starts both again with the
   * saved limits. Ask first: running sessions and terminals stop. On success the app signs in again and reloads this
   * page, so the promise may not settle here; a failure that stopped the host leaves this page without a host:
   * polyforgeClient.workstations.open('local') starts it again.
   */
  restartLocal(): Promise<LocalRestartResult>;
  /** How this Mac's host runs: the saved mode, the running host's, and the login item. Absent in an older Mac app. */
  hostMode(): Promise<LocalHostModeState>;
  /** Saves the mode for the next start (nothing restarts) and the login item (at once). Absent in an older Mac app. */
  setHostMode(change: LocalHostModeChange): Promise<LocalHostModeSaveResult>;
  /**
   * Restarts this Mac's host container so the saved mode applies: stop, then start (the Kiri engine is left as it is).
   * Ask first: running sessions and terminals stop. Like restartLocal, a restart that works reloads this page.
   * Absent in an older Mac app.
   */
  restartForMode(): Promise<LocalRestartResult>;
  /**
   * This Mac's host key, for signing in to this host from a browser or the Android app (over Tailscale or 对外访问).
   * Ask first: anyone with it can sign in to this host. Show it masked, hide it after LOCAL_HOST_KEY_CLEAR_SECONDS and
   * when the page goes away, never log it.
   */
  hostKey(): Promise<string>;
  /** Copies the host key in the main process, which clears the clipboard after 60 s if it still holds the key. */
  copyHostKey(): Promise<LocalHostKeyCopy>;
  /**
   * The menu's 「检查更新…」 from Settings → 主机 →「镜像版本」: the same check and dialogs; resolves with its outcome once
   * the dialogs are answered. Absent in a Mac app before dev.27.
   */
  checkAppUpdate(): Promise<AppUpdateCheck>;
  /**
   * 「升级镜像」 on this Mac's own host (ask first: the host restarts, sessions and terminals stop). Resolves when the
   * upgrade ends on this page; a page the restart reloads learns the outcome from onUpdateResult. Absent in a Mac app
   * before dev.31, whose image ships inside the app.
   */
  upgradeImage(): Promise<void>;
};
