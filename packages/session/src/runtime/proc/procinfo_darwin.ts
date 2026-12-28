// macOS hides the environment of its own programs (/bin/sh, /bin/sleep), so the markers alone miss a step's commands.

import { runFile } from '@polyforge/kernel';
import { macPs } from '../../pi-extensions/common.ts';

export interface DarwinProcess { pid: number; ppid: number; pgrp: number; state: string }

export const darwinPs = {
  async read(args: string[]): Promise<string> {
    const ran = await runFile('/bin/ps', args, { timeoutMs: 10_000, env: { LC_ALL: 'C' }, maxBuffer: 64 * 1024 * 1024 });
    if (ran.code !== 0) throw new Error(`ps failed: ${ran.error}`);
    return ran.stdout;
  },
};

// One -o per column: BSD ps takes everything after a column's = as its header.
const listArgs = ['-Ax', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'stat='];

function parseList(text: string): DarwinProcess[] {
  return text.split('\n').flatMap(line => {
    const [, pid, ppid, pgrp, state] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S)/.exec(line) ?? [];
    return pid === undefined ? [] : [{ pid: Number(pid), ppid: Number(ppid), pgrp: Number(pgrp), state }];
  });
}

export async function darwinProcesses(): Promise<DarwinProcess[]> {
  return parseList(await darwinPs.read(listArgs)).filter(p => p.pid > 1 && p.state !== 'Z');
}

async function markedPids(markers: readonly string[]): Promise<Set<number>> {
  const found = new Set<number>();
  for (const line of (await darwinPs.read(['-Ax', '-E', '-ww', '-o', 'pid=', '-o', 'command='])).split('\n')) {
    const words = line.trim().split(/\s+/);
    if (markers.every(marker => words.includes(marker))) found.add(Number(words[0]));
  }
  return found;
}

function family(list: readonly DarwinProcess[], seeds: Iterable<number>, groups: ReadonlySet<number>): Set<number> {
  const found = new Set(seeds);
  for (let size = -1; size !== found.size;) {
    size = found.size;
    for (const p of list) {
      if (p.pid !== process.pid && (found.has(p.ppid) || found.has(p.pgrp) || groups.has(p.pgrp))) found.add(p.pid);
    }
  }
  return found;
}

const noted = new Map<string, { pids: Map<number, number>; groups: Set<number> }>();

/** Right before the harness ends: the children of an exited process belong to launchd, and nothing names their step any more. */
export function noteStepProcesses(env: Readonly<Record<string, string>> | undefined, pid: number | undefined): void {
  const token = env?.PF_STEP_TOKEN;
  if (process.platform !== 'darwin' || !token || pid === undefined) return;
  let list: DarwinProcess[];
  try { list = parseList(macPs.read(listArgs)); } catch { return; }
  const pids = family(list, [pid], new Set());
  const own = list.find(p => p.pid === process.pid)?.pgrp;
  const members = list.filter(p => pids.has(p.pid));
  noted.set(token, { pids: new Map(members.map(p => [p.pid, p.pgrp])),
    groups: new Set(members.map(p => p.pgrp).filter(group => group !== own)) });
}

export async function darwinStepProcesses(markers: readonly string[], token?: string): Promise<number[]> {
  const step = token === undefined ? undefined : noted.get(token);
  const marked = await markedPids(markers).catch(() => new Set<number>());
  const list = await darwinProcesses();
  const seeds = list.filter(p => marked.has(p.pid) || step?.pids.get(p.pid) === p.pgrp).map(p => p.pid);
  const found = family(list, seeds, step?.groups ?? new Set());
  return list.filter(p => found.has(p.pid) && p.pid !== process.pid).map(p => p.pid);
}

export function forgetStepProcesses(token: string | undefined): void {
  if (token !== undefined) noted.delete(token);
}
