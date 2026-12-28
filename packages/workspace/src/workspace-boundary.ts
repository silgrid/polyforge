import { contains } from '@polyforge/kernel';
import type { ConfigFile } from '@polyforge/settings';

export function conflictingWorkspace(path: string, workspaces: readonly string[]): string | undefined {
  return workspaces.find(workspace => contains(workspace, path) || contains(path, workspace));
}

export function registeredWorkspacePaths(file: ConfigFile): string[] {
  try { return Object.keys(file.routing().workspace); } catch { return []; }
}
