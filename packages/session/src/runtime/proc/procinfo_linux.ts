import { readFile, readdir, stat } from 'node:fs/promises';
import { parseProcStat } from '@polyforge/kernel';

export const procRoot = '/proc';

export interface ProcStat {
  state: string;
  ppid: number;
  pgrp: number;
  start: number;
}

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

/** Names only: with file types Node lstats a DT_UNKNOWN entry, and a process that just exited rejects the whole listing. */
export async function procListAll(): Promise<number[]> {
  const out: number[] = [];
  for (const name of await readdir(procRoot)) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid > 1) out.push(pid);
  }
  return out;
}

export async function procEnviron(pid: number): Promise<string[]> {
  return (await readFile(`${procRoot}/${pid}/environ`, 'utf8')).split('\0');
}

export async function procStillListed(pid: number): Promise<boolean> {
  return stat(`${procRoot}/${pid}`).then(() => true, () => false);
}
