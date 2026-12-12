// Private files in userData: one owner (this process's uid), mode 0600 in a 0700 directory, never a link. Written
// through a temporary file and a rename, then the directory is synced; read without following a link and refused
// unless it is a single-link regular file of this owner and mode. The remote host keys, the host list, the last host,
// the SSH key and known_hosts, the update channel and a native host operation's intent all go through here.
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import type * as fsPromises from 'node:fs/promises';
import { dirname } from 'node:path';

/** The file-system calls these helpers make; a test replaces one to make it fail. */
export type PrivateFs = Pick<typeof fsPromises, 'open' | 'writeFile' | 'rename' | 'rm' | 'mkdir' | 'lstat'>;

/** The uid that must own the files; absent off POSIX. */
const uid = () => process.getuid?.();

/** A file or directory that is not what a private one must be. */
export class PrivateFileError extends Error {}

/** A promise queue for a store's file work: each task starts once the one before it has settled. */
export function serialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let queue: Promise<unknown> = Promise.resolve();
  return task => {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  };
}

async function syncDirectory(fs: PrivateFs, path: string): Promise<void> {
  const dir = await fs.open(path, constants.O_RDONLY);
  try { await dir.sync(); } finally { await dir.close(); }
}

/**
 * Whether `path` is a 0700 directory of this uid (not a link); with `create`, a missing one is made (and its parent
 * synced). Throws a PrivateFileError for anything else there.
 */
export async function privateDirectory(fs: PrivateFs, path: string, create: boolean, message = 'Invalid private directory.'): Promise<boolean> {
  const st = await fs.lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  if (!st) {
    if (!create) return false;
    await fs.mkdir(path, { mode: 0o700 });
    await syncDirectory(fs, dirname(path));
    return true;
  }
  if (!st.isDirectory() || (st.mode & 0o777) !== 0o700 || st.uid !== uid()) throw new PrivateFileError(message);
  return true;
}

/** Writes `bytes` to `path` (0600) through a temporary file and a rename, then syncs `directory`. */
export async function writePrivateAtomic(fs: PrivateFs, path: string, bytes: Uint8Array, directory = dirname(path)): Promise<void> {
  const pending = `${path}.${randomBytes(8).toString('hex')}`;
  try {
    await fs.writeFile(pending, bytes, { mode: 0o600, flag: 'wx', flush: true });
    await fs.rename(pending, path);
  } finally { await fs.rm(pending, { force: true }); }
  await syncDirectory(fs, directory);
}

/**
 * The bytes of `path` if it is a regular 0600 file of this uid with one link and at most `maxBytes`; a missing file
 * rejects with ENOENT as is, anything else there with a PrivateFileError.
 */
export async function readPrivateFile(fs: PrivateFs, path: string, maxBytes: number, message = 'Invalid private file.'): Promise<Buffer> {
  const file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    // O_NOFOLLOW on a link: ELOOP (Linux) or EMLINK / EFTYPE (BSD).
    throw error.code === 'ENOENT' ? error : new PrivateFileError(message);
  });
  try {
    const st = await file.stat();
    if (!st.isFile() || (st.mode & 0o777) !== 0o600 || st.uid !== uid() || st.nlink !== 1 || st.size > maxBytes) {
      throw new PrivateFileError(message);
    }
    return await file.readFile();
  } finally { await file.close(); }
}
