export type WorkspaceActivity = { busy(path: string): string[]; sessions(path: string): number; stop(path: string): Promise<void> };
export type Pair = { workspace: string; profile: string; project: string };
export interface WorkspaceScope {
  pairs(workspace?: string): Promise<Pair[] | undefined>;
}
