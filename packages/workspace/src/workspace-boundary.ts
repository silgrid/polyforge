import type { ConfigFile } from '@polyforge/settings';
import { contains } from '@polyforge/settings/service';

/** The registered workspace a path conflicts with: one contains the other, either way round. */
export function conflictingWorkspace(path: string, workspaces: readonly string[]): string | undefined {
  return workspaces.find(workspace => contains(workspace, path) || contains(path, workspace));
}

/** The registered workspace paths in config.toml, read through the settings config file interface. */
export function registeredWorkspacePaths(file: ConfigFile): string[] {
  try { return Object.keys(file.routing().workspace); } catch { return []; }
}
