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

/** window.polyforgeLocalWorkstation: present only on the desktop client's own local workstation page. */
export type LocalWorkstationBridge = LocalUpdateEvents & {
  /** Resolves when the update ends on this page; a page the update reloads or replaces learns the outcome from onUpdateResult. */
  update(): Promise<void>;
  /**
   * Opens `~/Kiri/<container>/workspace/<name>` (for null, `~/Kiri/<container>/workspace`) in Finder. Kiri mounts the
   * running container's files there read-only. `name` is one path segment; resolves false when the folder is not there,
   * e.g. Kiri's Finder mount is off or the host is not running.
   */
  revealWorkspace?(name: string | null): Promise<boolean>;
  /** Asks for a folder (default ~/Documents) and exports both data volumes there; the host pauses while it copies. */
  exportData?(): Promise<LocalExportResult>;
  /** Calls `listener` with each step of an export in progress; returns the unsubscribe function. */
  onExportProgress?(listener: (phase: LocalExportPhase) => void): () => void;
  /** Selects `file`, a backup exportData returned since the app started, in Finder; resolves false for any other path. */
  revealExport?(file: string): Promise<boolean>;
};
