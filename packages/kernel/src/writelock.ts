import * as fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { dirname, join } from 'node:path';
import { byteText, pathBytes } from './text.ts';
import { codeOf, ensureParent, fileError } from './file-errors.ts';
import { parseProcStat } from './proc/index.ts';

export const ConfigLockSuffix = '.wlock';

export const LockOwnerFile = 'owner';

const BreakMarker = 'break';

export const OwnerlessGraceMs = 10_000;

const PollMinMs = 2;
const PollMaxMs = 50;

export function writeLockDir(path: string): string {
  return path + ConfigLockSuffix;
}

export interface LockHolder {
  pid: number;
  starttime: string;
  boot: string;
}

function procStat(pid: number): { state: string; start: string } | null {
  let s: string;
  try {
    s = fs.readFileSync(`/proc/${pid}/stat`, 'latin1');
  } catch {
    return null;
  }
  const f = parseProcStat(s);
  if (f === null || !/^\d+$/.test(f.start)) return null;
  return { state: f.state, start: f.start };
}

let bootCache: string | undefined;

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

function hasProc(): boolean {
  return procStat(process.pid) !== null;
}

export function selfHolder(): LockHolder {
  return { pid: process.pid, starttime: procStat(process.pid)?.start ?? '', boot: bootId() };
}

function encodeHolder(h: LockHolder): string {
  return `${h.pid} ${h.starttime} ${h.boot}\n`;
}

function sameHolder(a: LockHolder, b: LockHolder): boolean {
  return a.pid === b.pid && a.starttime === b.starttime && a.boot === b.boot;
}

export function readLockHolder(lockDir: string): LockHolder | null {
  let text: string;
  try {
    text = byteText(fs.readFileSync(pathBytes(join(lockDir, LockOwnerFile))));
  } catch {
    return null;
  }
  const nl = text.indexOf('\n');
  if (nl < 0) return null;
  const f = text.slice(0, nl).split(' ');
  if (f.length !== 3 || !/^[1-9]\d*$/.test(f[0]!) || !/^\d*$/.test(f[1]!)) return null;
  return { pid: Number(f[0]), starttime: f[1]!, boot: f[2]! };
}

export function holderAlive(h: LockHolder): boolean {
  const boot = bootId();
  if (h.boot !== '' && boot !== '' && h.boot !== boot) return false;
  const st = procStat(h.pid);
  if (st !== null) {
    if (st.state === 'Z' || st.state === 'X' || st.state === 'x') return false;
    return h.starttime === '' || st.start === h.starttime;
  }
  if (hasProc()) return false;
  try {
    process.kill(h.pid, 0);
    return true;
  } catch (err) {
    return codeOf(err) === 'EPERM';
  }
}

function ageMs(path: string): number | null {
  try {
    return Date.now() - fs.statSync(pathBytes(path)).mtimeMs;
  } catch {
    return null;
  }
}

function removeQuiet(path: string): void {
  try {
    fs.rmSync(pathBytes(path), { recursive: true, force: true });
  } catch {}
}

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
    fs.mkdirSync(pathBytes(marker), { mode: 0o700 });
  } catch (err) {
    const code = codeOf(err);
    if (code === 'ENOENT') return true;
    if (code === 'EEXIST') {
      const age = ageMs(marker);
      if (age !== null && age > OwnerlessGraceMs) {
        try {
          fs.rmdirSync(pathBytes(marker));
        } catch {}
      }
    }
    return false;
  }
  const again = readLockHolder(lockDir);
  const same = judged === null ? again === null : again !== null && sameHolder(again, judged);
  if (!same) {
    try {
      fs.rmdirSync(pathBytes(marker));
    } catch {}
    return false;
  }
  removeQuiet(lockDir);
  return true;
}

async function acquire(path: string, lockDir: string, signal: AbortSignal | undefined): Promise<LockHolder> {
  ensureParent(dirname(path));
  const me = selfHolder();
  let delay = PollMinMs;
  for (;;) {
    signal?.throwIfAborted();
    try {
      fs.mkdirSync(pathBytes(lockDir), { mode: 0o700 });
    } catch (err) {
      if (codeOf(err) !== 'EEXIST') throw fileError('mkdir', lockDir, err);
      let isDir = false;
      try {
        isDir = fs.lstatSync(pathBytes(lockDir)).isDirectory();
      } catch {
        continue;
      }
      if (!isDir) throw fileError('mkdir', lockDir, { code: 'ENOTDIR' });
      if (takeOver(lockDir)) {
        delay = PollMinMs;
        continue;
      }
      await sleep(delay, undefined, { signal });
      delay = Math.min(delay * 2, PollMaxMs);
      continue;
    }
    try {
      fs.writeFileSync(pathBytes(join(lockDir, LockOwnerFile)), encodeHolder(me), { mode: 0o600, flag: 'wx' });
    } catch (err) {
      removeQuiet(lockDir);
      throw fileError('open', join(lockDir, LockOwnerFile), err);
    }
    return me;
  }
}

function release(lockDir: string, me: LockHolder): void {
  const h = readLockHolder(lockDir);
  if (h === null || !sameHolder(h, me)) return;
  removeQuiet(lockDir);
}

export interface WriteLockOptions {
  signal?: AbortSignal;
}

/** Not reentrant: callers must serialize writes to the same path. */
export async function withWriteLock<T>(path: string, fn: () => T | Promise<T>, opts: WriteLockOptions = {}): Promise<T> {
  const lockDir = writeLockDir(path);
  const me = await acquire(path, lockDir, opts.signal);
  try {
    return await fn();
  } finally {
    release(lockDir, me);
  }
}
