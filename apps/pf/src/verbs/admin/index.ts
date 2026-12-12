import type { Verb } from '../../kernel/index.ts';
import { apiKeysVerb, backupVerb, machinesVerb, projectsVerb, usersVerb, whoamiVerb } from '@polyforge/hub/host';
import { msgVerb } from '../../../../../packages/messaging/src/index.ts';

export const verbs: Record<string, Verb> = {
  msg: msgVerb,
  whoami: whoamiVerb,
  users: usersVerb,
  'api-keys': apiKeysVerb,
  machines: machinesVerb,
  projects: projectsVerb,
  backup: backupVerb,
};
