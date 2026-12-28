import { normalize } from './access/index.ts';
import type { Access, Autonomy } from './access/index.ts';

export function workflowAccess(autonomy: Autonomy = 'full'): Access {
  return normalize({ autonomy, files: 'workspace', network: 'off' });
}
