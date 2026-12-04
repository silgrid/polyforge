// @polyforge/pf-cli verbs/doctor — `pf doctor` (polyforge#286 dev.29 C8).
// The kernel loads this module only when the doctor runs or `pf help
// doctor` asks for its usage (C0 interface.md §1.2).

import type { Verb } from '../../kernel/command.ts';
import { doctorVerb } from './verb.ts';

export const verbs: Record<string, Verb> = { doctor: doctorVerb };
