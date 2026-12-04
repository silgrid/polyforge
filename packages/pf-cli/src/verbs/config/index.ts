// @polyforge/pf-cli/verbs/config — `pf config`, `pf init` and the Cell ops
// (polyforge#286 dev.29 C4; C0 interface §1.2: this module's `verbs` are
// config and init; `pf cell` keeps no CLI verb (O-a), its ops are exported
// for the station (F1) and the launcher (F2)).

import type { Verb } from '../../kernel/command.ts';

export * from './cell.ts';

/** The verbs of this module, keyed by verb name (none until the implementation lands). */
export const verbs: Record<string, Verb> = {};
