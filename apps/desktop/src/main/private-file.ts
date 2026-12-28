import { constants } from 'node:fs';
import type * as fsPromises from 'node:fs/promises';
import { dirname } from 'node:path';
import { writeAsync } from '@polyforge/kernel';

export type PrivateFs = Pick<typeof fsPromises, 'open' | 'writeFile' | 'rename' | 'rm' | 'mkdir' | 'lstat'>;

const uid = () => process.getuid?.();

export class PrivateFileError extends Error {}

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

export async function writePrivateAtomic(fs: PrivateFs, path: string, bytes: Uint8Array): Promise<void> {
  await writeAsync(path, bytes, 0o600, undefined, undefined, { ...fs, stat: fs.lstat, unlink: name => fs.rm(name, { force: true }) });
}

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
