// host-facts.ts — the daemon's lane facts over the engine face: whether a station answers GET /status and the two workflow directories it
// reports. The lane reads are the workflow package's.

import { socket as routes } from '@polyforge/contract';
import { jsonOf } from '@polyforge/contract/host';
import type { EngineTransport } from '@polyforge/contract/host';
import type { LaneRoots } from '@polyforge/workflow';
import { stationClient } from './engine-call.ts';
import type { CallContext } from './call-context.ts';

/** `laneRoots` is null when the station does not answer or names no workflows dir. */
export interface DaemonFacts { reachable: boolean; laneRoots: LaneRoots | null }
export type FactsReader = () => Promise<DaemonFacts>;

export async function readDaemonFacts(engine: EngineTransport): Promise<DaemonFacts> {
  try {
    const raw = await stationClient(engine)(routes.getStatus);
    const { workflows_dir: factory, custom_workflows_dir: custom } = (jsonOf(raw) ?? {}) as Record<string, unknown>;
    return { reachable: true, laneRoots: factory && custom && typeof factory === 'string' && typeof custom === 'string' ? { factory, custom } : null };
  } catch {
    return { reachable: false, laneRoots: null };
  }
}

export function readHostFacts(cli: CallContext): Promise<DaemonFacts> {
  return readDaemonFacts(cli.engineFor(''));
}
