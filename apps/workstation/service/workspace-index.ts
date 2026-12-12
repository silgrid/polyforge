import type { IncomingMessage, ServerResponse } from 'node:http';

// The workspace route modules' own types. The contract the page reads (Workspace, WorkspaceIndex, matchWorkspace, …)
// is @polyforge/contract's (packages/contract/src/workspaces.ts).

/** The station's sessions and terminals in a directory: what keeps it busy (one line each), and how many sessions it holds. */
export type WorkspaceActivity = { busy(path: string): string[]; sessions(path: string): number };
/** One (workspace, Cell, project) scope a data view reads. */
export type Pair = { workspace: string; profile: string; project: string };
/**
 * The (workspace, Cell, project) pairs a request may read; undefined when pf cannot be read. Without `workspace`,
 * the union over every registered workspace. An unregistered `workspace` rejects with an HttpError 404 (a damaged
 * registry with 503), which the station answers as is.
 */
export interface WorkspaceScope {
  pairs(workspace?: string): Promise<Pair[] | undefined>;
}

/** A route module's handler: true when it answered the request. */
export type RouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  /** `origin` is the one the request's Host matched (origins.ts): a write that needs an explicit Origin names it. */
  ctx: { token: string; verify(): void; origin: URL },
) => Promise<boolean>;
