import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { failure, PfError } from '@polyforge/kernel';

export function contains(root: string, path: string): boolean {
  const name = relative(root, path);
  return !(isAbsolute(name) || name === '..' || name.startsWith(`..${sep}`));
}

export function authorizedCwd(root: string, path: string): string | undefined {
  if (!isAbsolute(path) || path.length > 4096) return;
  try {
    const dir = realpathSync(path);
    if (contains(root, dir) && statSync(dir).isDirectory()) return dir;
  } catch { /* missing or inaccessible */ }
}
