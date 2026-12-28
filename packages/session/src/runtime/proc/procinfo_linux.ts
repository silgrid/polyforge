// Linux only; on a Mac: procinfo_darwin.ts.

import { readFile, readdir, stat } from 'node:fs/promises';
import { parseProcStat } from '@polyforge/kernel';

export const procRoot = '/proc';

/** `start`: starttime (field 22), in clock ticks since boot. */
export interface ProcStat {
  state: string;
  ppid: number;
  pgrp: number;
  start: number;
}

/** null when it is unreadable or malformed. */
export async function procStat(pid: number): Promise<ProcStat | null> {
  let s: string;
  try {
    s = await readFile(`${procRoot}/${pid}/stat`, 'latin1');
  } catch {
    return null;
  }
  const f = parseProcStat(s);
  if (f === null) return null;
  const ppid = parseInt64(f.ppid), pgrp = parseInt64(f.pgrp), start = parseInt64(f.start);
  if (ppid === null || pgrp === null || start === null) return null;
  return { state: f.state, ppid, pgrp, start };
}

function parseInt64(s: string): number | null {
  return /^[+-]?\d+$/.test(s) ? Number(s) : null;
}

/**
 * Every pid above 1. A read error rejects: the callers fail closed.
 *
 * Names only: with file types, an entry procfs lists as DT_UNKNOWN (a process exiting while the list is read) makes Node
 * lstat it, and the lstat of the vanished entry rejects the whole listing, so a busy machine read as an empty process
 * list.
 */
export async function procListAll(): Promise<number[]> {
  const out: number[] = [];
  for (const name of await readdir(procRoot)) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid > 1) out.push(pid);
  }
  return out;
}

/** Another uid's environ is unreadable (EACCES) and an exit race removes the file: both reject, and the callers skip the pid. */
export async function procEnviron(pid: number): Promise<string[]> {
  return (await readFile(`${procRoot}/${pid}/environ`, 'utf8')).split('\0');
}

/** Tells a vanished entry (skip) from a still-present one with an unreadable stat (fail closed). */
export async function procStillListed(pid: number): Promise<boolean> {
  return stat(`${procRoot}/${pid}`).then(() => true, () => false);
}
