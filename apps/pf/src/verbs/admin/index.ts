import type { Verb } from '../../kernel/index.ts';
import { apiKeysVerb, backupVerb, machinesVerb, usersVerb, whoamiVerb } from './admin.ts';
import { projectsVerb } from './projects.ts';

export const verbs: Record<string, Verb> = {
  whoami: whoamiVerb,
  users: usersVerb,
  'api-keys': apiKeysVerb,
  machines: machinesVerb,
  projects: projectsVerb,
  backup: backupVerb,
};
