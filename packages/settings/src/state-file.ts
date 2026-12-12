import { randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { basename, dirname, join } from 'node:path';

// The small files the service keeps its state in: each is read whole and replaced whole.

/** What `readSmallFile` found at a path; the caller decides what each outcome means for its file. */
export type SmallFile =
  | { kind: 'missing' } // ENOENT
  | { kind: 'unopenable' } // any other open failure: a symbolic link is one (O_NOFOLLOW)
  | { kind: 'not-file' } // a directory, FIFO, socket or device
  | { kind: 'too-large' }
  | { kind: 'unreadable' } // stat or read failed once open
  | { kind: 'file'; bytes: Buffer; stat: BigIntStats; changed: boolean };

/**
 * Reads the regular file at `path` if it holds at most `maxBytes`, never following a link there nor blocking on a FIFO.
 * Never throws. `stat` is taken before the read; `changed` says its size, mtime or ctime moved while reading.
 */
export function readSmallFile(path: string, maxBytes: number): SmallFile {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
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

/**
 * Replaces `path` with `text`: a new 0600 file in the same directory, `.<file name>.<uuid>` unless `tempName` names it,
 * is written, fsynced and renamed over `path`; `beforeRename` runs between the fsync and the rename. On any failure
 * the temporary file, once created, is removed and the failure is rethrown as it was. `mode` replaces 0600 exactly,
 * whatever the umask.
 */
export function writeFileAtomic(path: string, text: string, { tempName, beforeRename, mode }: {
  tempName?: string; beforeRename?: () => void; mode?: number;
} = {}): void {
  const temp = join(dirname(path), tempName ?? `.${basename(path)}.${randomUUID()}`);
  let created = false;
  try {
    const fd = openSync(temp, 'wx', 0o600);
    created = true;
    try {
      if (mode !== undefined) fchmodSync(fd, mode);
      writeFileSync(fd, text, 'utf8');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    beforeRename?.();
    renameSync(temp, path);
  } catch (error) {
    if (created) {
      try { rmSync(temp, { force: true }); } catch { /* the write's own failure is the one to report */ }
    }
    throw error;
  }
}

/** Moves a damaged file aside as `<path>.damaged-<at>-<8 hex>`, keeping its bytes for inspection; throws what the rename throws. */
export function moveAside(path: string, at = Date.now()): void {
  renameSync(path, `${path}.damaged-${at}-${randomUUID().slice(0, 8)}`);
}
