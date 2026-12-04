// epicchildren.ts — Go: internal/polyforge/runtime/epicchildren.go (polyforge#286 dev.29 D1f): the epic's
// children snapshot (runtime-state/children.json, polyforge#117) and the driver's running re-check read.

import type { capsule } from '@polyforge/pf-core';
import type { JobCore, RuntimeCore } from '../state/index.ts';

/**
 * epicChildrenProvider answers the hub read of j's children the driver calls before every dispatch
 * (AgentStartInput.epicChildren); null on a capsule that is not an epic's. Async because the epic test reads
 * runtime-state/target-branch.json.
 */
export async function epicChildrenProvider(r: RuntimeCore, j: JobCore): Promise<(() => Promise<capsule.EpicChild[] | null>) | null> {
  throw new Error('unimplemented: epicChildrenProvider');
}
