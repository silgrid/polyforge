import { normalize } from './access/index.ts';
import type { Access, Autonomy } from './access/index.ts';

/** The locked point of a workflow session: edits stay in the copy and the network is off. */
export function workflowAccess(autonomy: Autonomy = 'full'): Access {
  return normalize({ autonomy, files: 'workspace', network: 'off' });
}
