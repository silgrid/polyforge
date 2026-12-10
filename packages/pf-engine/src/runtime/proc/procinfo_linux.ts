// procinfo_linux.ts — the /proc reads the cleanup layers and the orphan reap make (polyforge#286 dev.29 D1b).
// Go: internal/polyforge/runtime/procinfo_linux.go. Linux only: procinfo_darwin.go and its kern.procargs2
// parser (procargs.go) are not ported. Every read is async (F1 convention 1).

import { readFile, readdir, readlink, stat } from 'node:fs/promises';

/** The procfs mount. */
export const procRoot = '/proc';

/** One /proc/<pid>/stat read: state (field 3), ppid, pgrp and starttime (field 22, clock ticks since boot). */
export interface ProcStat {
  state: string;
  ppid: number;
  pgrp: number;
  start: number;
}

/**
 * Parses one /proc/<pid>/stat read; null when it is unreadable or malformed. The comm field may contain
 * spaces inside parentheses, so the split happens after the LAST ')'.
 */
export async function procStat(pid: number): Promise<ProcStat | null> {
  let s: string;
  try {
    s = await readFile(`${procRoot}/${pid}/stat`, 'latin1');
  } catch {
    return null;
  }
  const idx = s.lastIndexOf(')');
  if (idx < 0 || idx + 2 > s.length) return null;
  const fields = s.slice(idx + 2).split(/[ \t\n\v\f\r]+/).filter((f) => f !== '');
  if (fields.length < 20) return null;
  const ppid = parseInt64(fields[1]!), pgrp = parseInt64(fields[2]!), start = parseInt64(fields[19]!);
  if (ppid === null || pgrp === null || start === null) return null;
  return { state: fields[0]!, ppid, pgrp, start };
}

/** Go's strconv.ParseInt(s, 10, 64) for the decimal fields of a stat line (null = a parse error). */
function parseInt64(s: string): number | null {
  return /^[+-]?\d+$/.test(s) ? Number(s) : null;
}

/** The btime of /proc/stat (seconds since the epoch), 0 when unreadable: the starttime comparisons' anchor. */
export async function readBootTime(): Promise<number> {
  let raw: string;
  try {
    raw = await readFile(`${procRoot}/stat`, 'latin1');
  } catch {
    return 0;
  }
  for (const line of raw.split('\n')) {
    if (line.startsWith('btime ')) return parseInt64(line.slice('btime '.length).trim()) ?? 0;
  }
  return 0;
}

/**
 * The pids (> 1) of every listed process: the walker behind the L1 snapshot, the L2 group proofs and the
 * L4/L5 sweeps. A read error rejects (the callers fail closed).
 *
 * Names only: the numeric entries of /proc are the process directories. With file types, an entry procfs lists
 * as DT_UNKNOWN (a process exiting while the list is read) makes Node lstat it, and the lstat of the vanished
 * entry rejects the whole listing, so a busy machine read as an empty process list.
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

/**
 * The KEY=VALUE strings of /proc/<pid>/environ, UTF-8 decoded (the markers compared against them are
 * strings; an invalid byte cannot equal one). Another uid's environ is unreadable (EACCES) and an exit
 * race removes the file: both reject, and the callers skip the pid.
 */
export async function procEnviron(pid: number): Promise<string[]> {
  return (await readFile(`${procRoot}/${pid}/environ`, 'utf8')).split('\0');
}

/** The process's working directory (the cwd readlink). */
export async function procCwd(pid: number): Promise<string> {
  return readlink(`${procRoot}/${pid}/cwd`);
}

/**
 * Whether pid still has a procfs directory — groupEmpty's distinction between a vanished entry (skip) and
 * a still-present one with an unreadable stat (fail closed).
 */
export async function procStillListed(pid: number): Promise<boolean> {
  return stat(`${procRoot}/${pid}`).then(() => true, () => false);
}
