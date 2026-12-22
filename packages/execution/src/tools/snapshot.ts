import { resolve } from 'node:path';
import type { LaneHeader, LanePin } from '@polyforge/contract';
import type { LaneSnapshot, Run } from '../guard/index.ts';
import { git } from '../taskrepo/index.ts';
import type { ProjectSettings } from './start.ts';
import type { Heads } from './records.ts';

export type Repo = { name: string; dir: string; branch: string; target: string; base: string };
export type Snapshot = { project: string; slug?: string; memory?: string; header: LaneHeader; repos: Repo[]; lane_pin: LanePin; childrenBranch?: string };

// The guard only needs the scheduling fields of a snapshot frozen at claim time.
export function frozenLane(lane: LaneSnapshot): Snapshot {
  return lane as Snapshot;
}

export function auditEnabled(run: Run, step: string) {
  const settings = run.settings as ProjectSettings;
  return (settings.step?.[step]?.params?.audit ?? frozenLane(run.lane).header.params?.audit) !== 'off';
}

type Tree = { top: string; common: string };

// A linked worktree shares the main clone's common git dir but has its own root; git tells us both.
async function tree(dir: string): Promise<Tree | undefined> {
  try {
    const top = (await git(dir, 'rev-parse', '--show-toplevel')).trim();
    const common = (await git(dir, 'rev-parse', '--git-common-dir')).trim();
    return { top: resolve(dir, top), common: resolve(dir, common) };
  } catch {
    return undefined;
  }
}

export async function heads(run: Run, cwd?: string): Promise<Heads> {
  const here = cwd ? await tree(resolve(cwd)) : undefined;
  const entries = await Promise.all(frozenLane(run.lane).repos.map(async ({ name, dir }) => {
    let at = dir;
    if (here) {
      const main = await tree(dir);
      if (main && main.top !== here.top && main.common === here.common) at = here.top;
    }
    const head = (await git(at, 'rev-parse', 'HEAD')).trim();
    return [name, { head, clean: !await git(at, 'status', '--porcelain') }] as const;
  }));
  return Object.fromEntries(entries);
}
