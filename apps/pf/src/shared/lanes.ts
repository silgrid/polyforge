// lanes.ts — the pf-side lane wiring: the daemon's lane facts over the
// engine socket (GET /status), and the routed Cell's lane of one bound
// ticket, its lane_pin normalized the claim's way (polyforge#286 dev.29
// C2, one copy since CDEDUP). The lane reads and parsing themselves are
// the workflow package's (@polyforge/workflow); the doctor rows that
// judge a lane set live with the host package's ladder.

import { socket as routes, type LaneHeader as Lane, type LanePin } from '@polyforge/contract';
import { type api } from '@polyforge/contract/host';
import { lanePin } from '@polyforge/execution';
import { laneOf as laneOfSet, requiresAcceptance } from '@polyforge/workflow';
import type { CliContext } from '../kernel/context.ts';
import type { EngineTransport } from '@polyforge/contract/host';
import { objectOf, stringField } from './response.ts';
import { stationClient } from '@polyforge/execution';

export { requiresAcceptance };
export type { Lane };

export interface DaemonFacts { reachable: boolean; workflowsDir: string }
export type FactsReader = () => Promise<DaemonFacts>;

export async function readDaemonFacts(engine: EngineTransport): Promise<DaemonFacts> {
  try {
    const raw = await stationClient(engine)(routes.getStatus);
    return { reachable: true, workflowsDir: stringField(objectOf(raw), 'workflows_dir') };
  } catch {
    return { reachable: false, workflowsDir: '' };
  }
}

export function readHostFacts(cli: CliContext): Promise<DaemonFacts> {
  return readDaemonFacts(cli.engineFor(''));
}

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
