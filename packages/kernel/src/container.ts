import { existsSync } from 'node:fs';
import { join } from 'node:path';

export function inContainer(root = '/'): boolean {
  return existsSync(join(root, '.dockerenv'));
}
