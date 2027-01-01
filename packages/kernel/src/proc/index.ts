import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { runFile } from '../tool.ts';

export const procRoot = '/proc';

const walkConcurrency = 16;
// One -o per column: BSD ps takes everything after a column's = as its header.
export const darwinListArgs = ['-Ax', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'stat='];

export interface StatFields {
  state: string;
  ppid: string;
  pgrp: string;
  start: string;
}

export interface ProcStat {
  state: string;
  ppid: number;
  pgrp: number;
  start: number;
}

export interface DarwinProcess {
  pid: number;
  ppid: number;
  pgrp: number;
  state: string;
}

export function parseProcStat(text: string): StatFields | null {
  const idx = text.lastIndexOf(')');
  if (idx < 0) return null;
  const fields = text.slice(idx + 2).split(/[ \t\n\v\f\r]+/).filter((f) => f !== '');
  if (fields.length < 20) return null;
  return { state: fields[0]!, ppid: fields[1]!, pgrp: fields[2]!, start: fields[19]! };
}

function parseInt64(s: string): number | null {
  return /^[+-]?\d+$/.test(s) ? Number(s) : null;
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
  const ppid = parseInt64(f.ppid);
  const pgrp = parseInt64(f.pgrp);
  const start = parseInt64(f.start);
  if (ppid === null || pgrp === null || start === null) return null;
  return { state: f.state, ppid, pgrp, start };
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

export async function procStillListed(pid: number): Promise<boolean> {
  return stat(`${procRoot}/${pid}`).then(() => true, () => false);
}

export const darwinPs = {
  async read(args: string[]): Promise<string> {
    const ran = await runFile('/bin/ps', args, { timeoutMs: 10_000, env: { LC_ALL: 'C' }, maxBuffer: 64 * 1024 * 1024 });
    if (ran.code !== 0) throw new Error(`ps failed: ${ran.error}`);
    return ran.stdout;
  },
};

export function parseDarwinProcesses(text: string): DarwinProcess[] {
  return text.split('\n').flatMap(line => {
    const [, pid, ppid, pgrp, state] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S)/.exec(line) ?? [];
    return pid === undefined ? [] : [{ pid: Number(pid), ppid: Number(ppid), pgrp: Number(pgrp), state }];
  });
}

export async function darwinProcesses(): Promise<DarwinProcess[]> {
  return parseDarwinProcesses(await darwinPs.read(darwinListArgs)).filter(p => p.pid > 1 && p.state !== 'Z');
}

export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export async function groupEmpty(pgid: number): Promise<boolean> {
  if (process.platform !== 'linux') {
    return darwinProcesses().then(live => live.every(p => p.pgrp !== pgid), () => false);
  }
  let pids: number[];
  try {
    pids = await procListAll();
  } catch {
    return false;
  }
  const stats = await mapLimit(pids, walkConcurrency, procStat);
  for (let i = 0; i < pids.length; i++) {
    const st = stats[i];
    if (!st) {
      if (await procStillListed(pids[i]!)) return false;
      continue;
    }
    if (st.state !== 'Z' && st.pgrp === pgid) return false;
  }
  return true;
}

export function processStart(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (process.platform === 'linux') {
    try {
      const parsed = parseProcStat(readFileSync(`${procRoot}/${pid}/stat`, 'latin1'));
      return parsed && parsed.state !== 'Z' && /^\d+$/.test(parsed.start) ? parsed.start : undefined;
    } catch {
      return undefined;
    }
  }
  const ran = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    env: { LC_ALL: 'C' },
    timeout: 5000,
  });
  const text = ran.status === 0 ? ran.stdout.trim() : '';
  return text || undefined;
}
