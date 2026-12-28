// The route modules' own types; the page's contract is packages/contract/src/workspaces.ts.

/** `busy`: what keeps it busy, one line each. */
export type WorkspaceActivity = { busy(path: string): string[]; sessions(path: string): number; stop(path: string): Promise<void> };
export type Pair = { workspace: string; profile: string; project: string };
/**
 * Undefined when pf cannot be read. Without `workspace`, the union over every registered one. An unregistered
 * `workspace` rejects with 404, a damaged registry with 503; the station answers these as they are.
 */
export interface WorkspaceScope {
  pairs(workspace?: string): Promise<Pair[] | undefined>;
}
