import { scriptOf, type LaneHeader } from '@polyforge/contract';
import type { LaneSnapshot } from '../model/run.ts';

export function freezeHeader(header: LaneHeader): LaneHeader {
  return { ...header, steps: header.steps.map(step => {
    const script = scriptOf(step);
    return script ? { ...step, run: 'tool:script' as const, script } : step;
  }) };
}

export function laneHeader(lane: LaneSnapshot): LaneHeader {
  return lane.header as LaneHeader;
}
