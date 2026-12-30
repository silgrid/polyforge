import { scriptOf, type LaneHeader, type LanePin } from '@polyforge/contract';
import type { LaneSnapshot } from '../model/run.ts';

export type Repo = { name: string; dir: string; branch: string; target: string; base: string };
export type Snapshot = { project: string; slug?: string; memory?: string; header: LaneHeader; repos: Repo[]; lane_pin: LanePin; childrenBranch?: string };

export function freezeHeader(header: LaneHeader): LaneHeader {
  return { ...header, steps: header.steps.map(step => {
    const script = scriptOf(step);
    return script ? { ...step, run: 'tool:script' as const, script } : step;
  }) };
}

export function frozenLane(lane: LaneSnapshot): Snapshot {
  return lane as Snapshot;
}

export function reposOf(lane: LaneSnapshot): Repo[] {
  return (lane as Partial<Snapshot>).repos ?? [];
}
