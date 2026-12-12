// lanes.ts — the WFC-123 rows pf queue appends (polyforge#286 dev.29 C2; Go:
// internal/polyforge/cli/verbs_aihub.go queueMissingLanes). The lane facts
// themselves (readDaemonFacts, laneResolver, missingLanes …) are shared:
// src/shared/lanes.ts.

import type { Plan } from '../../../../workspace/src/index.ts';
import { missingLanes, projectLaneSets, type FactsReader, type LaneMissing } from '../../../../../apps/pf/src/shared/lanes.ts';
import type { WIView } from '../../../../../apps/pf/src/verbs/queue/render.ts';

/**
 * queueMissingLanes: the WFC-123 rows of items through the mapping m; null when the station does not answer (its lane
 * set is unknown) or none is.
 */
export async function queueMissingLanes(facts: FactsReader, m: Plan, items: readonly WIView[]): Promise<LaneMissing[] | null> {
  const f = await facts();
  if (!f.reachable || f.workflowsDir === '') return null;
  return missingLanes(projectLaneSets(f.workflowsDir, m), items);
}
