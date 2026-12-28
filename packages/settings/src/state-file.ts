import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, renameSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';

/** The caller decides what each outcome means for its file. */
export type SmallFile =
  | { kind: 'missing' } // ENOENT
  | { kind: 'unopenable' } // any other open failure
  | { kind: 'not-file' } // a directory, FIFO, socket or device
  | { kind: 'too-large' }
  | { kind: 'unreadable' } // stat or read failed once open
  | { kind: 'file'; bytes: Buffer; stat: BigIntStats; changed: boolean };

/**
 * `path` is one of the service's own state files. Never throws. `changed`: its size, mtime or ctime moved while
 * reading.
 */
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

/** As `<path>.damaged-<at>-<8 hex>`, its bytes kept for inspection; throws what the rename throws. */
export function moveAside(path: string, at = Date.now()): void {
  renameSync(path, `${path}.damaged-${at}-${randomUUID().slice(0, 8)}`);
}
