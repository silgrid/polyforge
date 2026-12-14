// host-facts.ts — the daemon's lane facts over the engine face (moved from the pf CLI's shared/lanes.ts,
// polyforge#572 T2D): whether a station answers GET /status and the workflows directory it reports. The lane lookup
// over the routed Cell stays with the CLI (shared/lanes.ts), the lane parsing itself in the workflow package.

import { socket as routes } from '@polyforge/contract';
import { jsonOf } from '@polyforge/contract/host';
import type { EngineTransport } from '@polyforge/contract/host';
import { stationClient } from './engine-call.ts';
import type { CallContext } from './call-context.ts';

export interface DaemonFacts { reachable: boolean; workflowsDir: string }
export type FactsReader = () => Promise<DaemonFacts>;

export async function readDaemonFacts(engine: EngineTransport): Promise<DaemonFacts> {
  try {
    const raw = await stationClient(engine)(routes.getStatus);
    const field = (jsonOf(raw) as Record<string, unknown> | undefined | null)?.workflows_dir;
    return { reachable: true, workflowsDir: typeof field === 'string' ? field : '' };
  } catch {
    return { reachable: false, workflowsDir: '' };
  }
}

export function readHostFacts(cli: CallContext): Promise<DaemonFacts> {
  return readDaemonFacts(cli.engineFor(''));
}
