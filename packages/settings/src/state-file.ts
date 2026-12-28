import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, renameSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';

export type SmallFile =
  | { kind: 'missing' }
  | { kind: 'unopenable' }
  | { kind: 'not-file' }
  | { kind: 'too-large' }
  | { kind: 'unreadable' }
  | { kind: 'file'; bytes: Buffer; stat: BigIntStats; changed: boolean };

export function readSmallFile(path: string, maxBytes: number): SmallFile {
  let fd: number;
  try { fd = openSync(path, 'r'); }
  catch (error) { return { kind: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unopenable' }; }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) return { kind: 'not-file' };
    if (stat.size > BigInt(maxBytes)) return { kind: 'too-large' };
    const bytes = readFileSync(fd);
    const after = fstatSync(fd, { bigint: true });
    const changed = after.size !== stat.size || after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs;
    return { kind: 'file', bytes, stat, changed };
  } catch { return { kind: 'unreadable' }; }
  finally { closeSync(fd); }
}

export { writeFileAtomic } from '@polyforge/kernel';

export function moveAside(path: string, at = Date.now()): void {
  renameSync(path, `${path}.damaged-${at}-${randomUUID().slice(0, 8)}`);
}
