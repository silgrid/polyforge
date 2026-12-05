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
// writer takes it over).
//
// Names and the holder record stay as dev.29 wrote them: a CLI or station
// rolled back to dev.29 must still contend on the same entry (never Go's
// flock names, which meant something else to the dev.28 Go pf):
//   cli.toml, cli-<profile>.toml  →  <file>.wlock       (Go: <file>.lock)
//   <workspace>/.polyforge.yaml   →  <workspace>/.polyforge.wlock
//                                                       (Go: .polyforge.lock)
// The workspace one is a dot-entry the layout convention tolerates; it does
// not start with ".polyforge.yaml." (the disposable-backup prefix
// layout/workspace.ts strayEntries reports), so `pf doctor` never lists it.
//
// pf-core does not import pf-engine: the /proc reads are local.

import * as fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { base, dir, join } from '../gostd/filepath.ts';
import { mkdirAll } from '../gostd/fs.ts';
import { decodeGoString, fsPath } from '../gostd/text.ts';
import { errnoCode, pathError } from '../gostd/oserr.ts';

/** The suffix of a cli.toml / cli-<profile>.toml lock directory: `<file>.wlock`. */
export const ConfigLockSuffix = '.wlock';

/** The lock directory of a workspace `.polyforge.yaml`: `.polyforge.wlock` beside it. */
export const WorkspaceLockName = '.polyforge.wlock';

/** The holder record inside a lock directory: one line `<pid> <starttime> <boot id>`. */
export const LockOwnerFile = 'owner';

/** The workspace-level defaults file (workspace.FileName). */
const WorkspaceFile = '.polyforge.yaml';

/** A takeover's marker inside a stale lock: only the breaker whose mkdir made it may remove the lock. */
const BreakMarker = 'break';

/**
 * How long a lock directory without a readable holder record (or a break
 * marker) may stand before it counts as left by a crash: the holder writes
 * its record right after its mkdir, so only a dead process stays there.
 */
export const OwnerlessGraceMs = 10_000;

const PollMinMs = 2;
const PollMaxMs = 50;

/**
 * writeLockDir answers the lock directory of the config file at path:
 * `<dir>/.polyforge.wlock` for a workspace `.polyforge.yaml`, `<path>.wlock`
 * for every other file (cli.toml, cli-<profile>.toml).
 */
export function writeLockDir(path: string): string {
  return base(path) === WorkspaceFile ? join(dir(path), WorkspaceLockName) : path + ConfigLockSuffix;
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

/** One /proc/<pid>/stat read: its state (field 3) and starttime (field 22); null = no such process (or no /proc). */
function procStat(pid: number): { state: string; start: string } | null {
  let s: string;
  try {
    s = fs.readFileSync(`/proc/${pid}/stat`, 'latin1');
  } catch {
    return null;
  }
  // the comm field may hold spaces and parentheses: split after the last ')'
  const fields = s.slice(s.lastIndexOf(')') + 2).split(/\s+/);
  if (fields.length < 20 || !/^\d+$/.test(fields[19]!)) return null;
  return { state: fields[0]!, start: fields[19]! };
}

let bootCache: string | undefined;

/** This boot's id ("" without /proc). */
function bootId(): string {
  if (bootCache === undefined) {
    try {
      bootCache = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'latin1').trim();
    } catch {
      bootCache = '';
    }
  }
  return bootCache;
}

/** Whether this system has a /proc to judge pids by. */
function hasProc(): boolean {
  return procStat(process.pid) !== null;
}

/** selfHolder answers this process as a lock holder. */
export function selfHolder(): LockHolder {
  return { pid: process.pid, starttime: procStat(process.pid)?.start ?? '', boot: bootId() };
}

function encodeHolder(h: LockHolder): string {
  return `${h.pid} ${h.starttime} ${h.boot}\n`;
}

function sameHolder(a: LockHolder, b: LockHolder): boolean {
  return a.pid === b.pid && a.starttime === b.starttime && a.boot === b.boot;
}

/**
 * readLockHolder answers the holder a lock directory records; null when
 * there is no readable record (the holder is between its mkdir and its
 * record, or died there).
 */
export function readLockHolder(lockDir: string): LockHolder | null {
  let text: string;
  try {
    text = decodeGoString(fs.readFileSync(fsPath(join(lockDir, LockOwnerFile))));
  } catch {
    return null;
  }
  const nl = text.indexOf('\n');
  if (nl < 0) return null; // a record not yet complete
  const f = text.slice(0, nl).split(' ');
  if (f.length !== 3 || !/^[1-9]\d*$/.test(f[0]!) || !/^\d*$/.test(f[1]!)) return null;
  return { pid: Number(f[0]), starttime: f[1]!, boot: f[2]! };
}

/**
 * holderAlive reports whether a recorded holder still runs: the same boot,
 * a live pid that is not a zombie, and the same starttime. False is proof
 * the lock is stale.
 */
export function holderAlive(h: LockHolder): boolean {
  const boot = bootId();
  if (h.boot !== '' && boot !== '' && h.boot !== boot) return false;
  const st = procStat(h.pid);
  if (st !== null) {
    if (st.state === 'Z' || st.state === 'X' || st.state === 'x') return false; // exited, not yet reaped: holds nothing
    return h.starttime === '' || st.start === h.starttime;
  }
  if (hasProc()) return false;
  try {
    process.kill(h.pid, 0);
    return true;
  } catch (err) {
    return errnoCode(err) === 'EPERM';
  }
}

/** The age of a path's last change in ms (null = it is gone). */
function ageMs(path: string): number | null {
  try {
    return Date.now() - fs.statSync(fsPath(path)).mtimeMs;
  } catch {
    return null;
  }
}

function removeQuiet(path: string): void {
  try {
    fs.rmSync(fsPath(path), { recursive: true, force: true });
  } catch {
    // best effort: a later writer judges what is left
  }
}

/**
 * takeOver removes the lock directory when it is stale; true = gone (by
 * this call or already), so the caller retries its mkdir at once.
 */
function takeOver(lockDir: string): boolean {
  const judged = readLockHolder(lockDir);
  if (judged !== null) {
    if (holderAlive(judged)) return false;
  } else {
    const age = ageMs(lockDir);
    if (age === null) return true;
    if (age <= OwnerlessGraceMs) return false;
  }
  const marker = join(lockDir, BreakMarker);
  try {
    fs.mkdirSync(fsPath(marker), { mode: 0o700 });
  } catch (err) {
    const code = errnoCode(err);
    if (code === 'ENOENT') return true; // the lock went away meanwhile
    if (code === 'EEXIST') {
      // another takeover is under way — or its breaker died: a marker past the grace is removed
      const age = ageMs(marker);
      if (age !== null && age > OwnerlessGraceMs) {
        try {
          fs.rmdirSync(fsPath(marker));
        } catch {
          // someone else removed it first
        }
      }
    }
    return false;
  }
  // under the marker: the lock is still the one judged stale (a fresh lock
  // has a live holder, or is younger than the grace), so it is removed
  const again = readLockHolder(lockDir);
  const same = judged === null ? again === null : again !== null && sameHolder(again, judged);
  if (!same) {
    try {
      fs.rmdirSync(fsPath(marker));
    } catch {
      // the lock went away with it
    }
    return false;
  }
  removeQuiet(lockDir);
  return true;
}

/** Takes the lock directory of path; answers the record written. */
async function acquire(path: string, lockDir: string, signal: AbortSignal | undefined): Promise<LockHolder> {
  // Go's lockConfigFile: a cli.toml's directory is created, a workspace's never
  if (base(path) !== WorkspaceFile) mkdirAll(dir(path), 0o755);
  const me = selfHolder();
  let delay = PollMinMs;
  for (;;) {
    signal?.throwIfAborted();
    try {
      fs.mkdirSync(fsPath(lockDir), { mode: 0o700 });
    } catch (err) {
      if (errnoCode(err) !== 'EEXIST') throw pathError('mkdir', lockDir, err);
      let isDir = false;
      try {
        isDir = fs.lstatSync(fsPath(lockDir)).isDirectory();
      } catch {
        continue; // gone again: retry the mkdir
      }
      if (!isDir) throw pathError('mkdir', lockDir, { code: 'ENOTDIR' });
      if (takeOver(lockDir)) {
        delay = PollMinMs;
        continue;
      }
      await sleep(delay, undefined, { signal });
      delay = Math.min(delay * 2, PollMaxMs);
      continue;
    }
    try {
      fs.writeFileSync(fsPath(join(lockDir, LockOwnerFile)), encodeHolder(me), { mode: 0o600, flag: 'wx' });
    } catch (err) {
      removeQuiet(lockDir);
      throw pathError('open', join(lockDir, LockOwnerFile), err);
    }
    return me;
  }
}

/** Removes the lock directory if it is still this holder's. */
function release(lockDir: string, me: LockHolder): void {
  const h = readLockHolder(lockDir);
  if (h === null || !sameHolder(h, me)) return;
  removeQuiet(lockDir);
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
export async function withWriteLock<T>(path: string, fn: () => T | Promise<T>, opts: WriteLockOptions = {}): Promise<T> {
  const lockDir = writeLockDir(path);
  const me = await acquire(path, lockDir, opts.signal);
  try {
    return await fn();
  } finally {
    release(lockDir, me);
  }
}
