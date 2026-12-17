// The workspace contract the host service answers (its workspaces.ts, /api/workspaces) and the page reads.
// Bindings group the projects of one config.toml workspace section by their hub.

export type WorkspaceDirectoryState =
  | 'ok'
  | 'registered'
  | 'protected'
  | 'contains-registered'
  | 'inside-registered';
export type WorkspaceProtectedReason =
  | 'root'
  | 'system'
  | 'home'
  | 'host-install'
  | 'host-state'
  | 'pf-config'
  | 'library'
  | 'mac-home'
  | 'name-invalid';
export type WorkspaceRef = { path: string; name: string };
export type WorkspaceDirectoryVerdict =
  | { state: 'ok' }
  | { state: 'registered'; workspace: WorkspaceRef }
  | { state: 'protected'; reason: WorkspaceProtectedReason }
  | { state: 'contains-registered'; workspaces: WorkspaceRef[] }
  | { state: 'inside-registered'; workspace: WorkspaceRef };
export type WorkspaceBrowseEntry = WorkspaceDirectoryVerdict & {
  /** The entry's name in the listed directory (a symlink shows the link name). */
  name: string;
  /** The real path; a symlink resolves to its target, and this is the path a selection registers. */
  path: string;
  /** False inside a protected directory: it cannot be entered, only selected to show the reason. */
  enterable: boolean;
  /** The entry is a symlink to a directory; its path is the target and it cannot be renamed or deleted. */
  link?: true;
};
export type WorkspaceBrowse = WorkspaceDirectoryVerdict & {
  path: string;
  home: string;
  /** The current directory's real parent; null at `/`. */
  parent: string | null;
  hidden: boolean;
  truncated: boolean;
  /** Subdirectories only (including links to directories), sorted by name, at most 1000. */
  entries: WorkspaceBrowseEntry[];
};
export type WorkspaceFolder = WorkspaceDirectoryVerdict & { path: string };
export type WorkspaceFolderDeleted = { deleted: true; path: string };
export type Binding = { profile: string; projects: string[] };
/**
 * `disabled` retains the bindings and session history but excludes the directory from active routing.
 */
export type Workspace = { path: string; name: string; bindings: Binding[]; disabled?: true };
export type HubState = 'serving' | 'degraded' | 'invalid' | 'removed' | 'pending';
/** The host's built-in AIHub's state (the host service's host-aihub.ts); `unknown` when its supervisor did not say. */
export type BuiltinState = 'running' | 'starting' | 'stopped' | 'failed' | 'disabled' | 'unknown';
/**
 * `configHash` covers the hub and workspace revisions used for binding. An `unreadable` hub cannot be edited.
 * `builtin`: the default Cell is the host's built-in AIHub, in this state; `placeholder`: the default Cell is pf's
 * unset placeholder (no AIHub listens there), so nothing is bound to it. Any other Cell has neither.
 */
export type CellRef = { profile: string; state: HubState; configHash: string | null; unreadable?: true; builtin?: BuiltinState; placeholder?: true };
export type WorkspaceIndex = {
  root: string;
  /** Where the root lives on the machine that runs the workstation (PF_STATION_WORKSPACE_HOST); null when unknown. */
  hostRoot: string | null;
  workspaces: Workspace[];
  /** pf mappings whose directory the workstation has not registered. */
  unregistered: (Binding & { path: string })[];
  cells: CellRef[];
  /** The connection registry could not be read. */
  unavailable?: string;
};
/**
 * A project a binding asks for that the same Cell already maps to another directory (pf maps a project to one
 * workspace per Cell). `name`: the registered workspace there, null for a directory the workstation has not registered.
 */
export type BindingConflict = { profile: string; project: string; path: string; name: string | null };
/** Registration keeps the workspace even when initializing its layout fails. */
export type InitResult =
  | { ok: true; profile: string | null; notesFile: string; memoryPolicy: 'inserted' | 'unchanged' | 'unmapped' }
  | { ok: false; profile: string | null; error: string };

/** The registered workspace path that equals cwd or contains it (longest wins). */
export function matchWorkspace(list: readonly { path: string }[], cwd: string): string | undefined {
  let best: string | undefined;
  for (const { path } of list) {
    if (cwd !== path && !cwd.startsWith(path.endsWith('/') ? path : `${path}/`)) continue;
    if (best === undefined || path.length > best.length) best = path;
  }
  return best;
}

/**
 * The projects Cell `profile` maps to a directory other than `path`, each with that directory and its registered name
 * (null when unregistered): pf maps a project to one directory per Cell, so binding one of them here is refused.
 */
export function takenProjects(index: Pick<WorkspaceIndex, 'workspaces' | 'unregistered'>, profile: string, path?: string) {
  const taken = new Map<string, { path: string; name: string | null }>();
  for (const workspace of index.workspaces) {
    if (workspace.path === path) continue;
    for (const binding of workspace.bindings) {
      if (binding.profile === profile) for (const project of binding.projects) taken.set(project, { path: workspace.path, name: workspace.name });
    }
  }
  for (const row of index.unregistered) {
    if (row.profile === profile && row.path !== path) for (const project of row.projects) taken.set(project, { path: row.path, name: null });
  }
  return taken;
}
