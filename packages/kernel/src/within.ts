import { isAbsolute, relative, sep } from 'node:path';

/** `path` is `root` or below it. Neither is resolved. */
export function contains(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}
