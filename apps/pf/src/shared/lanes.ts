// lanes.ts — the pf-side lane wiring: the routed Cell's lane of one bound
// ticket, its lane_pin normalized the claim's way (polyforge#286 dev.29
// C2, one copy since CDEDUP). The daemon's lane facts moved to the
// execution package (polyforge#572 T2D); the lane reads and parsing
// themselves are the workflow package's (@polyforge/workflow); the doctor
// rows that judge a lane set live with the host package's ladder.

import { type LaneHeader as Lane, type LanePin } from '@polyforge/contract';
import { type api } from '@polyforge/contract/host';
import { lanePin, type FactsReader, type DaemonFacts } from '@polyforge/execution';
import { laneOf as laneOfSet, requiresAcceptance } from '@polyforge/workflow';
import type { CliContext } from '../kernel/context.ts';

export { requiresAcceptance };
export type { Lane, FactsReader, DaemonFacts };

/**
 * pf's laneOf: the workflow package's lane of one bound ticket over the
 * routed Cell — the ticket's lane_pin normalized (an invalid pin reads no
 * lane, as the claim's own validation would refuse it).
 */
export async function laneOf(cli: CliContext, project: string, bundle: string, pin?: api.LanePin | null): Promise<Lane | null> {
  let normalized: LanePin | undefined;
  try {
    normalized = pin ? lanePin(pin) : undefined;
  } catch {
    return null;
  }
  return laneOfSet(cli, project, bundle, normalized);
}

export const laneOfCreate = laneOf;
