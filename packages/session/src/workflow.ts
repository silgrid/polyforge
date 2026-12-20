import { join } from 'node:path';
import { normalize } from './access/index.ts';
import type { Access, Autonomy } from './access/index.ts';

/** The edit copy directory of workflow `id` under workspace `workspace`. */
export function workflowDraftCwd(workspace: string, id: string): string {
  return join(workspace, '.polyforge', 'workflows', '_drafts', id);
}

/** The locked point of a workflow session: edits stay in the workspace copy and the network is off. */
export function workflowAccess(autonomy: Autonomy = 'full'): Access {
  return normalize({ autonomy, files: 'workspace', network: 'off' });
}

export function isWorkflowAccess(access: Access): boolean {
  return access.files === 'workspace' && access.network === 'off';
}
