// lanes.ts — the WFC-123 rows pf queue appends (polyforge#286 dev.29 C2; Go:
// internal/polyforge/cli/verbs_aihub.go queueMissingLanes). The lane facts
// themselves (readHostFacts, missingLanes, projectLaneSets …) are shared:
// src/shared/lanes.ts and @polyforge/workflow.

import type { Plan } from '@polyforge/settings';
import { missingLanes, projectLaneSets, type LaneMissing } from '@polyforge/workflow';
import type { FactsReader } from '../../shared/lanes.ts';
import type { WIView } from './render.ts';

/**
 * queueMissingLanes: the WFC-123 rows of items through the mapping m; null when the station does not answer (its lane
 * set is unknown) or none is.
 */
export async function queueMissingLanes(facts: FactsReader, m: Plan, items: readonly WIView[]): Promise<LaneMissing[] | null> {
  const f = await facts();
  if (!f.reachable || f.workflowsDir === '') return null;
  return missingLanes(projectLaneSets(f.workflowsDir, m), items);
}
