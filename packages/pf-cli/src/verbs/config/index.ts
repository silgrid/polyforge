// @polyforge/pf-cli/verbs/config — `pf config`, `pf init` and the Cell ops
// (polyforge#286 dev.29 C4). C0 interface §1.2: this module's verbs are
// config and init, and `cell` with its one read-only action, `list` (#286
// release: the migration scripts read it). The Cell lifecycle keeps no CLI
// (O-a): its ops are exported for the station (F1) and the launcher (F2).
// The `pf workflows` listing is C7's (verbs/workflows; main-session ruling
// 12-04, corrected).

import type { Verb } from '../../kernel/command.ts';
import { cellVerb } from './cell.ts';
import { configVerb } from './config.ts';
import { initVerb } from './init.ts';

export * from './cell.ts';
export {
  applyConfigEdit, configList, configReload, configUsage, configWrite, configWriteDoc, renderConfigOutcome, renderConfigWrite, type ConfigWriteInput,
  type ConfigWriteResult,
} from './config.ts';
export { initWorkspace, type InitOutcome } from './init.ts';
export { configDaemon, configScope } from './scope.ts';
export { checkExpectation, checkFileExpectation, expectsAbsent, parseConfigWriteArgs, type ConfigExpectation } from './cas.ts';
export { checkKeyScope, configKeyProject, scopePath, selectConfigScope, type ConfigScope } from './scope.ts';
export { readDaemonFacts, stepsWritable, type DaemonFacts } from '../../shared/lanes.ts';

/** The verbs of this module, keyed by verb name. */
export const verbs: Record<string, Verb> = { config: configVerb, init: initVerb, cell: cellVerb };
