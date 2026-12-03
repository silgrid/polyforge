// Workspace contract of the renderer. workstation/service/workspace-index.ts
// carries the same shapes for the service. The Bundle ships only the service
// directory, so the service cannot import this file; nor can this file import
// the service's: the release builds the web page (vite.web.config.ts, its own
// Bundle component) from client/src alone. test/workspaces-parity.test.ts fails when the two copies drift.
// A workspace is a directory the workstation registered; its Cell/project
// bindings are pf's [workspace."<path>"] sections, one per Cell.

export type Binding = { profile: string; projects: string[] };
/**
 * `disabled`: the owner set it aside (停用). Only the registry marks it: pf still maps it, its folder stays, its sessions
 * stay grouped under it, and the client hides it from the sidebar and every picker until it is enabled again.
 */
export type Workspace = { path: string; name: string; bindings: Binding[]; disabled?: true };
export type CellState = 'serving' | 'degraded' | 'invalid' | 'removed' | 'pending';
/** The host's built-in AIHub's state (workstation/service/host-aihub.ts); `unknown` when its supervisor did not say. */
export type BuiltinState = 'running' | 'starting' | 'stopped' | 'failed' | 'disabled' | 'unknown';
/**
 * `unreadable`: a serving or degraded Cell whose `pf config list` failed — its mappings are unknown, not absent.
 * `builtin`: the default Cell is the host's built-in AIHub, in this state; `placeholder`: the default Cell is pf's
 * unset placeholder (no AIHub listens there), so nothing is bound to it. Any other Cell has neither.
 */
export type CellRef = { profile: string; state: CellState; configHash: string | null; unreadable?: true; builtin?: BuiltinState; placeholder?: true };
export type WorkspaceIndex = {
  root: string;
  /** Where the root lives on the machine that runs the workstation (PF_STATION_WORKSPACE_HOST); null when unknown. */
  hostRoot: string | null;
  workspaces: Workspace[];
  /** pf mappings whose directory the workstation has not registered. */
  unregistered: (Binding & { path: string })[];
  cells: CellRef[];
  /** Set when pf could not be read; bindings are then empty. */
  unavailable?: string;
};
/**
 * A first-level folder of the root the add dialog offers (GET /api/workspaces/folders): `readonly` the workstation
 * cannot write it, `contains` a workspace or pf mapping lies below it. Hidden and registered folders are not listed.
 */
export type WorkspaceFolder = { name: string; state: 'free' | 'readonly' | 'contains' };
export type WorkspaceFolders = { folders: WorkspaceFolder[]; truncated: boolean };
/** POST /api/workspaces: a first-level folder of the root, made first when `create`, with the Cell projects to map. */
export type WorkspaceAddRequest = { name: string; create: boolean; bindings: Binding[] };
/** A binding the add could not write (pf's own text); the workspace stays registered. */
export type BindingError = { profile: string; error: string; code?: string };
/**
 * A project a binding asks for that the same Cell already maps to another directory (pf maps a project to one
 * workspace per Cell). `name`: the registered workspace there, null for a directory the workstation has not registered.
 */
export type BindingConflict = { profile: string; project: string; path: string; name: string | null };
/**
 * GET /api/workspaces/delete?path=: what deleting a workspace would do. `bindings` and `expect` (each Cell's config hash)
 * name the mappings that go; `sessions` stay as read-only history, `capsules` (pruned ones) go with the folder.
 * `blockers` says why it cannot be deleted now; empty when it can.
 */
export type WorkspaceDeletePlan = {
  path: string; name: string; bindings: Binding[]; expect: Record<string, string>; sessions: number; capsules: number; blockers: string[];
};
/** One `pf init` of a workspace: `notesFile` is the notes file pf chose (AGENTS.md, else CLAUDE.md); `error` is pf's own text. */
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
