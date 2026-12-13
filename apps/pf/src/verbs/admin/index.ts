import type { Verb } from '../../kernel/index.ts';
import { apiKeysVerb, backupVerb, machinesVerb, projectsVerb, usersVerb, whoamiVerb } from '@polyforge/hub/host';

export const verbs: Record<string, Verb> = {
  whoami: whoamiVerb,
  users: usersVerb,
  'api-keys': apiKeysVerb,
  machines: machinesVerb,
  projects: projectsVerb,
  backup: backupVerb,
};
