// @polyforge/pf-cli/verbs/config — `pf config`, `pf init`, the `pf workflows`
// listing face and the Cell ops (polyforge#286 dev.29 C4). C0 interface
// §1.2: this module's verbs are config and init. `pf cell` keeps no CLI verb
// (O-a): its ops are exported for the station (F1) and the launcher (F2).
// The `workflows` verb is C7's module; its listing face calls
// runWorkflowsList (main-session ruling 12-04).

import type { Verb } from '../../kernel/command.ts';
import { configVerb } from './config.ts';
import { initVerb } from './init.ts';

export * from './cell.ts';
export { applyConfigEdit, configDaemon, configReload, configUsage, renderConfigOutcome, renderConfigWrite, type ConfigWriteResult } from './config.ts';
export { checkExpectation, checkFileExpectation, expectsAbsent, parseConfigWriteArgs, type ConfigExpectation } from './cas.ts';
export { checkKeyScope, configKeyProject, scopePath, selectConfigScope, type ConfigScope } from './scope.ts';
export { cwdWorkspace, readDaemonFacts, runWorkflowsList, statusFacts, stepsWritable, workflowsList, type CwdResolution, type DaemonFacts, type WorkflowsDoc, type WorkflowsListInput } from './workflows.ts';

/** The verbs of this module, keyed by verb name. */
export const verbs: Record<string, Verb> = { config: configVerb, init: initVerb };
