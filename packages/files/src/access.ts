import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { contains } from '@polyforge/kernel';

export function authorizedCwd(root: string, path: string): string | undefined {
  if (!isAbsolute(path) || path.length > 4096) return;
  try {
    const dir = realpathSync(path);
    if (contains(root, dir) && statSync(dir).isDirectory()) return dir;
  } catch { /* missing or inaccessible */ }
}
