import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { LaneHeader, LanePin } from '@polyforge/contract';
import type { Heads, LaneSnapshot } from '@polyforge/workflow/host';
import type { Run } from '../guard/index.ts';
import { git } from '../taskrepo/index.ts';
import type { ProjectSettings } from './start.ts';

export type Repo = { name: string; dir: string; branch: string; target: string; base: string };
export type Snapshot = {
  project: string; slug?: string; memory?: string; header: LaneHeader; repos: Repo[];
  lane_pin: LanePin; lane_version?: string; childrenBranch?: string;
};

export function frozenLane(lane: LaneSnapshot): Snapshot {
  return lane as Snapshot;
}

export function presentRepos(lane: LaneSnapshot): Repo[] {
  return (frozenLane(lane).repos ?? []).filter(({ dir }) => existsSync(dir));
}

export function auditEnabled(run: Run, step: string) {
  const settings = run.settings as ProjectSettings;
  return (settings.step?.[step]?.params?.audit ?? frozenLane(run.lane).header.params?.audit) !== 'off';
}

type Tree = { top: string; common: string };

async function tree(dir: string): Promise<Tree | undefined> {
  try {
    const [top, common] = (await git(dir, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir')).trim().split('\n');
    return { top: top!, common: common! };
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
