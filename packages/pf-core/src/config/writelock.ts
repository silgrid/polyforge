// writelock.ts — the cross-process writer lock of the config files
// (polyforge#286 dev.29 C4: TS-SPLIT F16, the main session's ruling R1).
//
// The Go pf serialized the writers of one config file with a flock on a
// sibling file (cli/config_write.go lockConfigFile: `<file>.lock`, a
// workspace yaml's `.polyforge.lock`). dev.29 keeps ONE write path that
// the CLI and the station share: a mkdir-atomic lock DIRECTORY beside the
// file, holding a record of its holder (pid, /proc starttime, boot id). A
// lock whose holder no longer runs (gone, a zombie, a reused pid, another
// boot) is stale and is taken over; a live holder is waited for, as the
// flock waited. The lock directory is removed when the write is done, so
// the on-disk format of the config files is unchanged and nothing is left
// beside them; a lock directory a crash leaves behind is harmless (the next
// writer takes it over; a rolled-back dev.28 never looks at it).
//
// Names (never Go's flock names, so a dev.28 and a dev.29 never contend
// over one entry with two meanings):
//   cli.toml, cli-<profile>.toml  →  <file>.wlock       (Go: <file>.lock)
//   <workspace>/.polyforge.yaml   →  <workspace>/.polyforge.wlock
//                                                       (Go: .polyforge.lock)
// The workspace one is a dot-entry the layout convention tolerates; it does
// not start with ".polyforge.yaml." (the disposable-backup prefix
// layout/workspace.ts strayEntries reports), so `pf doctor` never lists it.
//
// pf-core does not import pf-engine: the /proc reads are local.

/** The suffix of a cli.toml / cli-<profile>.toml lock directory: `<file>.wlock`. */
export const ConfigLockSuffix = '.wlock';

/** The lock directory of a workspace `.polyforge.yaml`: `.polyforge.wlock` beside it. */
export const WorkspaceLockName = '.polyforge.wlock';

/** The holder record inside a lock directory: one line `<pid> <starttime> <boot id>`. */
export const LockOwnerFile = 'owner';

/**
 * writeLockDir answers the lock directory of the config file at path:
 * `<dir>/.polyforge.wlock` for a workspace `.polyforge.yaml`, `<path>.wlock`
 * for every other file (cli.toml, cli-<profile>.toml).
 */
export function writeLockDir(path: string): string {
  void path;
  throw new Error('unimplemented: writeLockDir');
}

/**
 * Who holds a lock: the holder's pid, its start time as the kernel records
 * it (/proc/<pid>/stat field 22, clock ticks since boot, decimal text) and
 * the boot id (/proc/sys/kernel/random/boot_id). "" = unreadable on this
 * system (no /proc): liveness then rests on the pid alone.
 */
export interface LockHolder {
  pid: number;
  starttime: string;
  boot: string;
}

/** selfHolder answers this process as a lock holder. */
export function selfHolder(): LockHolder {
  throw new Error('unimplemented: selfHolder');
}

/**
 * readLockHolder answers the holder a lock directory records; null when
 * there is no readable record (the holder is between its mkdir and its
 * record, or died there).
 */
export function readLockHolder(lockDir: string): LockHolder | null {
  void lockDir;
  throw new Error('unimplemented: readLockHolder');
}

/**
 * holderAlive reports whether a recorded holder still runs: the same boot,
 * a live pid that is not a zombie, and the same starttime. False is proof
 * the lock is stale.
 */
export function holderAlive(h: LockHolder): boolean {
  void h;
  throw new Error('unimplemented: holderAlive');
}

export interface WriteLockOptions {
  /** gives up waiting for a live holder (the lock is not taken; fn does not run) */
  signal?: AbortSignal;
}

/**
 * withWriteLock runs fn while this process holds the cross-process lock of
 * the config file at path, and removes the lock directory afterwards
 * (whether fn returned or threw). Taking it: mkdir the lock directory (a
 * cli.toml's parent directory is created 0o755 first, as Go's flock did; a
 * workspace's never is), then write the holder record. An existing lock is
 * waited for while its holder lives, taken over when it is stale (a holder
 * record whose holder no longer runs, or no record for longer than a grace
 * period). Waiting polls; it never blocks the event loop. Within one
 * process the callers of one path must already be serialized
 * (withConfigWriter does it): the lock is not re-entrant.
 */
export function withWriteLock<T>(path: string, fn: () => T | Promise<T>, opts?: WriteLockOptions): Promise<T> {
  void path;
  void fn;
  void opts;
  throw new Error('unimplemented: withWriteLock');
}
