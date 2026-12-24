// datalock.ts — the station's data-dir lock: one engine per Host data dir, so one owner per work item — taken BEFORE
// the socket probe, because the probe alone races (two engines can both see a dead socket and both bind it). An
// exclusive non-blocking flock on <data-dir>/daemon.lock (created 0600), the pid stamped inside.
//
// Node has no flock: a command takes it on the descriptor this process opened (lockCommand), and that descriptor keeps
// it. No child inherits the descriptor, so the station exiting or a kill -9 drops the lock — crash equals shutdown,
// nothing to take over.

import { spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { lockCommand, lockHeldExit } from '@polyforge/host';

/** The lock file under the Host data dir. */
export const HostLockFile = 'daemon.lock';

/** How long a refused start keeps retrying: the station it follows may still be exiting. */
const retryForMs = 1_000;

/** A held data-dir lock; release() drops it (idempotent). */
export interface DataDirLock {
  readonly path: string;
  release(): void;
}

/** Whether the lock was free, now held by the open `fd`. */
function tryLock(path: string, fd: number): boolean {
  const [file, args] = lockCommand(undefined, false);
  const result = spawnSync(file, args, { stdio: ['ignore', 'ignore', 'pipe', fd] });
  if (result.error) throw new Error(`the data-dir lock ${path}: ${result.error.message}`);
  if (result.status !== 0 && result.status !== lockHeldExit) {
    throw new Error(`the data-dir lock ${path}: ${file} exited ${result.status}: ${result.stderr.toString().trim()}`);
  }
  return result.status === 0;
}

/**
 * Takes the data-dir lock of dataDir, or rejects naming the holder's pid.
 */
export async function acquireDataDirLock(dataDir: string): Promise<DataDirLock> {
  const path = join(dataDir, HostLockFile);
  let fd: number | undefined = openSync(path, 'a', 0o600);
  function release() {
    if (fd !== undefined) closeSync(fd);
    fd = undefined;
  }
  try {
    for (const until = Date.now() + retryForMs; !tryLock(path, fd); ) {
      if (Date.now() >= until) {
        const pid = (await readFile(path, 'latin1').catch(() => '')).trim();
        throw new Error(`daemon: another daemon${pid !== '' ? ` (pid ${pid})` : ''} holds the data-dir lock ${path}`);
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    // The pid stamp names the holder to a refused engine; the lock itself is the guard.
    await writeFile(path, `${process.pid}\n`);
  } catch (error) {
    release();
    throw error;
  }
  return { path, release };
}
