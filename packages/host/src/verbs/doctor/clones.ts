import { join } from 'node:path';
import { isRepoClone, repoCloneDir, ReposDir } from '@polyforge/workspace';
import { readDir, type DirEntry } from './gofs.ts';

export interface MappedClone {
  ws: string;
  name: string;
  dir: string;
  /** False for a clone linked into .repo/. */
  isDir: boolean;
}

/** Every workspace's clones; a workspace whose .repo/ cannot be listed has none. */
export function mappedClones(workspaces: readonly string[]): MappedClone[] {
  return workspaces.flatMap(ws => {
    let entries: DirEntry[];
    try {
      entries = readDir(join(ws, ReposDir));
    } catch {
      return [];
    }
    return entries.map(({ name, isDir }) => ({ ws, name, dir: repoCloneDir(ws, name), isDir })).filter(clone => isRepoClone(clone.dir));
  });
}
