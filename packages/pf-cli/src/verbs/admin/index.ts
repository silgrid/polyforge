// @polyforge/pf-cli/verbs/admin — the management and messaging verbs
// (polyforge#286 dev.29 C3; Go: internal/polyforge/cli/verbs_admin.go,
// verbs_msg.go and their render.go parts): msg, whoami, users, api-keys,
// machines, projects, backup. `verbs` is the kernel's table entry (C0
// interface.md §1.2, loaded when one of these verbs runs); the ops are the
// same business for the station to call directly (F1).

import type { Verb } from '../../kernel/index.ts';
import { apiKeysVerb, backupVerb, machinesVerb, usersVerb, whoamiVerb } from './admin.ts';
import { msgVerb } from '../../../../messaging/src/index.ts';
import { projectsVerb } from './projects.ts';

export const verbs: Record<string, Verb> = {
  msg: msgVerb,
  whoami: whoamiVerb,
  users: usersVerb,
  'api-keys': apiKeysVerb,
  machines: machinesVerb,
  projects: projectsVerb,
  backup: backupVerb,
};

export * from './ops.ts';
export { tty } from './projects.ts';
export { publicKeyFromFile } from './admin.ts';
export { parseRepoRefs, parseReposJSON } from './repos.ts';
