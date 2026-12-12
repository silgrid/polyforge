import type { Verb } from '../../kernel/index.ts';
import { apiKeysVerb, backupVerb, machinesVerb, usersVerb, whoamiVerb } from '@polyforge/hub/host';
import { msgVerb } from './msg.ts';
import { projectsVerb } from '@polyforge/hub/host';

export const verbs: Record<string, Verb> = {
  msg: msgVerb,
  whoami: whoamiVerb,
  users: usersVerb,
  'api-keys': apiKeysVerb,
  machines: machinesVerb,
  projects: projectsVerb,
  backup: backupVerb,
};
