import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ReposDir } from '@polyforge/workspace';

export const ButlerConf = '.polyforge/butler.conf';

export function readyLanesOf(text: string): string[] | null {
  let out: string[] | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const m = /^ready_lanes\s*=\s*(.*)$/.exec(line);
    if (m === null) continue;
    out = [...(out ?? []), ...m[1]!.split(',').map((s) => s.trim()).filter((s) => s !== '')];
  }
  return out;
}

export function readyLanes(ws: string): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(join(ws, ReposDir)).sort();
  } catch {
    names = [];
  }
  const declared: string[] = [];
  for (const n of names) {
    let text: string;
    try {
      text = readFileSync(join(ws, ReposDir, n, ButlerConf), 'utf8');
    } catch {
      continue;
    }
    declared.push(...(readyLanesOf(text) ?? []));
  }
  return declared;
}
