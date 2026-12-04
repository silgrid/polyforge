// datalock.ts — the station's data-dir guard (Go daemon.go acquireDataDirLock + cellcfg/hostlock.go, M5): one station
// per Host data dir, taken BEFORE the socket probe, because the probe alone races (two stations can both see a dead
// socket and both bind it). Go flock'd <data-dir>/daemon.lock; Node has no flock, so the guard is R1's mechanism
// (pf-core config/writelock.ts): a mkdir-atomic lock DIRECTORY holding its holder (pid, /proc starttime, boot id).
// A holder that no longer runs is stale and is taken over — a kill -9 leaves the directory, the next start takes it
// (crash equals shutdown). The name is not Go's (daemon.lock), so a rolled-back dev.28 never contends with it.
// (polyforge#286 dev.29 E6)

import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LockOwnerFile, OwnerlessGraceMs, holderAlive, readLockHolder, selfHolder } from '@polyforge/pf-core/config';

/** The lock directory under the data dir. */
export const StationLockDir = 'station.lock';

/** A held data-dir guard; release() removes it (idempotent). */
export interface DataDirLock {
  readonly path: string;
  release(): Promise<void>;
}

/**
 * Takes the guard of dataDir (created 0755 first), or rejects naming the live holder — another station, the same
 * refusal text Go gave (`another daemon (pid N) … holds the data-dir lock <path>`).
 */
export async function acquireDataDirLock(dataDir: string): Promise<DataDirLock> {
  await mkdir(dataDir, { recursive: true, mode: 0o755 });
  const path = join(dataDir, StationLockDir);
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(path, { mode: 0o755 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 2) throw err;
    }
    const holder = readLockHolder(path);
    if (holder === null) {
      // between a holder's mkdir and its record: a start in progress, unless the directory is older than the grace
      // R1 gives an ownerless lock (a start that died there)
      let ageMs = Infinity;
      try {
        ageMs = Date.now() - (await stat(path)).mtimeMs;
      } catch {
        continue; // gone meanwhile: try again
      }
      if (ageMs < OwnerlessGraceMs) throw new Error(`daemon: another daemon is starting on this data dir (the data-dir lock ${path} has no holder record yet)`);
      await rm(path, { recursive: true, force: true });
      continue;
    }
    if (holderAlive(holder) && holder.pid !== process.pid) {
      throw new Error(`daemon: another daemon (pid ${holder.pid}), or a running \`pf migrate cell-layout\`, holds the data-dir lock ${path}`);
    }
    await rm(path, { recursive: true, force: true }); // stale: its holder is gone
  }
  const me = selfHolder();
  await writeFile(join(path, LockOwnerFile), `${me.pid} ${me.starttime} ${me.boot}\n`);
  let released = false;
  return {
    path,
    async release() {
      if (released) return;
      released = true;
      await rm(path, { recursive: true, force: true });
    },
  };
}
