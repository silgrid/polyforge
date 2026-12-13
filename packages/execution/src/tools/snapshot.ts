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

export async function heads(run: Run): Promise<Heads> {
  const entries = await Promise.all(frozenLane(run.lane).repos.map(async ({ name, dir }) => {
    const head = (await git(dir, 'rev-parse', 'HEAD')).trim();
    return [name, { head, clean: !await git(dir, 'status', '--porcelain') }] as const;
  }));
  return Object.fromEntries(entries);
}
