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
  name: string;
  path: string;
  enterable: boolean;
  link?: true;
};
export type WorkspaceBrowse = WorkspaceDirectoryVerdict & {
  path: string;
  home: string;
  parent: string | null;
  hidden: boolean;
  truncated: boolean;
  entries: WorkspaceBrowseEntry[];
};
export type WorkspaceFolder = WorkspaceDirectoryVerdict & { path: string };
export type WorkspaceFolderDeleted = { deleted: true; path: string };
export type Binding = { profile: string; projects: string[] };
export type Workspace = { id: string; path: string; name: string; bindings: Binding[]; disabled?: true };
export type HubState = 'serving' | 'degraded' | 'invalid' | 'removed' | 'pending';
export type CellRef = { profile: string; state: HubState; configHash: string | null; unreadable?: true; builtin?: 'unknown'; placeholder?: true };
export type WorkspaceIndex = {
  root: string;
  hostRoot: string | null;
  workspaces: Workspace[];
  unregistered: (Binding & { path: string })[];
  cells: CellRef[];
  unavailable?: string;
};
export type BindingConflict = { profile: string; project: string; path: string; name: string | null };
export type InitResult =
  | { ok: true; profile: string | null; notesFile: string; memoryPolicy: 'unchanged' | 'unmapped' }
  | { ok: false; profile: string | null; error: string };

export function matchWorkspace(list: readonly { path: string }[], cwd: string): string | undefined {
  let best: string | undefined;
  for (const { path } of list) {
    if (cwd !== path && !cwd.startsWith(path.endsWith('/') ? path : `${path}/`)) continue;
    if (best === undefined || path.length > best.length) best = path;
  }
  return best;
}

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
