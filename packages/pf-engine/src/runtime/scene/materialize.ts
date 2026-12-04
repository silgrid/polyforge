// materialize.ts — Go: internal/polyforge/runtime/materialize.go (polyforge#286 dev.29 D1f): the F7 lane — the
// bundle copy into a freshly cloned capsule, the rendered step definitions and the completion marker
// sync/materialized.json, the recovery trust gate over it, and the pre-claim lane stage.

import type { JobCore, RuntimeCore, laneStage } from '../state/index.ts';
import type { SceneHost } from './host.ts';

/** RelMaterializeMarker is the completion marker: sync/materialized.json. */
export const RelMaterializeMarker = 'sync/materialized.json';

/**
 * Runtime.materializationComplete is the recovery trust gate: the marker parses, names j's bundle, records a
 * target set, and every target is a regular file. Anything else answers false.
 */
export async function materializationComplete(r: RuntimeCore, j: JobCore): Promise<boolean> {
  throw new Error('unimplemented: materializationComplete');
}

/**
 * Runtime.stageCheckedLane is Start's pre-claim lane check: checkBundle, then the lane read into memory and judged
 * by the one loader in a scratch directory. null when bundle is "" or no workflows dir is configured; a refusal
 * rejects DAEMON-414 (nothing is claimed).
 */
export async function stageCheckedLane(r: RuntimeCore, host: SceneHost, wi: string, project: string, bundle: string): Promise<laneStage | null> {
  throw new Error('unimplemented: stageCheckedLane');
}
