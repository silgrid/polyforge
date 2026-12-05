// lanes.ts — the WFC-123 rows pf queue appends (polyforge#286 dev.29 C2; Go:
// internal/polyforge/cli/verbs_aihub.go queueMissingLanes). The lane facts
// themselves (readDaemonFacts, laneResolver, missingLanes …) are shared:
// src/shared/lanes.ts.

import type { Plan } from '@polyforge/pf-core/config';
import { missingLanes, projectLaneSets, type FactsReader, type InstallsOf, type LaneMissing } from '../../shared/lanes.ts';
import type { WIView } from './render.ts';

/**
 * queueMissingLanes: the WFC-123 rows of items through the mapping m (a lane neither built-in nor the workspace's is
 * looked up among its project's installs, when given); null when the station does not answer (its lane set is
 * unknown) or none is.
 */
export async function queueMissingLanes(facts: FactsReader, m: Plan, items: readonly WIView[], installs: InstallsOf | null = null): Promise<LaneMissing[] | null> {
  const f = await facts();
  if (!f.reachable || f.workflowsDir === '') return null;
  return missingLanes(projectLaneSets(f.workflowsDir, m), items, installs);
}
