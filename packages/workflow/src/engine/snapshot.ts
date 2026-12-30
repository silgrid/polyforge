import type { LaneHeader, LanePin } from '@polyforge/contract';
import type { LaneSnapshot } from '../model/run.ts';

export type Repo = { name: string; dir: string; branch: string; target: string; base: string };
export type Snapshot = { project: string; slug?: string; memory?: string; header: LaneHeader; repos: Repo[]; lane_pin: LanePin; childrenBranch?: string };

export function frozenLane(lane: LaneSnapshot): Snapshot {
  return lane as Snapshot;
}

/** A run without repositories may leave them out. */
export function reposOf(lane: LaneSnapshot): Repo[] {
  return (lane as Partial<Snapshot>).repos ?? [];
}
