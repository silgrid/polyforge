import { accessSync, constants, statSync } from 'node:fs';
import { resolve } from 'node:path';

/** PATH without the directories that provide `command`; a test's PATH must not depend on tools installed on the host. */
export function pathWithout(command: string, path = process.env.PATH ?? ''): string {
  return path.split(':').filter(dir => {
    if (!dir) return false;
    const file = resolve(dir, command);
    try {
      if (!statSync(file).isFile()) return true;
      accessSync(file, constants.X_OK);
      return false;
    } catch {
      return true;
    }
  }).join(':');
}
