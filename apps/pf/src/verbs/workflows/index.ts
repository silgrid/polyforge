// verbs/workflows — `pf workflows` (polyforge#286 dev.29 C7; Go:
// internal/polyforge/cli/config_workflows.go cmdWorkflows): the listing,
// validate, show, check, simulate (D2e: the simulate engine is
// @polyforge/pf-engine/simulate, its module loaded only when the
// subcommand runs). Reach: the local operator and Pi Web through `pf`; a
// step agent is refused like every management verb (stepctx: DAEMON-403
// before any wire call), and no station or aihub route is added.
//
// The library entries the station calls in its process (F1): workflowsList,
// workflowsValidateFor, workflowsShowFor, workflowsCheckFor and
// workflowsSimulateDoc — each the subcommand without argv, answering its
// document (its descriptor encodes it as the CLI does).

import { GoTyped } from '../../../../../packages/contract/index.ts';
import type { CliContext, FlagSet, Verb } from '../../kernel/index.ts';
import { onlyFlags, stringFlag } from './common.ts';
import { runWorkflowsCheck } from './check.ts';
import { runWorkflows } from './list.ts';
import { runWorkflowsShow } from './show.ts';
import { runWorkflowsValidate } from './validate.ts';

export { workflowsValidate, workflowsValidateFor, ValidateReportT, type ValidateReport, type LaneReport, type WorkflowsValidateInput } from './validate.ts';
export { workflowsShow, workflowsShowFor, ShowDocT, type ShowDoc, type WorkflowsShowInput, type ShowRoots } from './show.ts';
export { workflowsCheck, workflowsCheckFor, checkReportJSON, lintCodes, type CheckReport, type WorkflowsCheckInput } from './check.ts';
export { WorkflowsDocT, fillWorkflows, fillEffective, workflowsList, type WorkflowsDoc } from './list.ts';
export { diffFiles, unifiedPatch, type FileDiff } from './diff.ts';

/** workflowsSimulateFor's document with its encoding; the simulate engine loads only when it runs (D2e). */
export async function workflowsSimulateDoc(cli: CliContext, laneDir: string, opts: { scenario?: string; auto: boolean }): Promise<GoTyped> {
  const m = await import('./simulate.ts');
  return new GoTyped(m.SimulateDocT, await m.workflowsSimulateFor(cli, laneDir, opts));
}

const usage =
  'pf workflows [--cwd <dir>]\n' +
  'pf [--json] workflows validate [--workspace <dir>] [<lane-dir>…]\n' +
  'pf workflows show <lane|lane-dir> [--cwd <dir>]\n' +
  'pf [--json] workflows check <lane-dir> [--scenarios <dir>] [--cwd <dir>]\n' +
  'pf workflows simulate <lane-dir> [--scenario <file|dir>] [--auto]\n\n' +
  'The listing: every installed lane\'s steps, candidates, state (on a host whose\n' +
  'release installs its lanes: factory, modified, update — a newer factory version\n' +
  'waits beside the owner\'s edit —, user or retired) and each mapped project\'s\n' +
  'effective chain (with --cwd, the workspace\'s user lanes too).\n' +
  'validate: the daemon\'s own lane loader judges each lane (its workflow.yaml; a lane\n' +
  'still a workflow.md is refused with its rewrite) — with no lane directory,\n' +
  'the lane set of the workspace (--workspace, else the mapped workspace holding the\n' +
  'working directory): the installed lanes the daemon runs (its workflows dir) and the\n' +
  'workspace\'s user lanes (.polyforge/workflows/<lane>/). Every defect prints with its\n' +
  'WFC code, file:line and YAML path; any defect exits 1.\n' +
  'show: one lane as the loader read it (every key, where each definition and skill\n' +
  'resolved, every file with its sha256, the effective chains), as JSON.\n' +
  'check: the authoring lint of a custom lane (WFL-* codes, outside the contract):\n' +
  'rewind bounds, reachability, acceptance carriers of its test scenarios, models\n' +
  'resolvable on this machine, merge-class stops, the forbidden epic keys, the file\n' +
  'layout, and the review list (every script with its sha256, every high-risk key);\n' +
  'an error-level finding exits 1.\n' +
  'simulate: runs test scenarios (tests/<name>.yaml; --auto adds generated ones)\n' +
  'through the real execution driver over in-process stub steps in a temporary\n' +
  'capsule — no daemon, no aihub, no repository, no lane script run — and prints\n' +
  'each run\'s timeline; a scenario whose expect: does not hold exits 1.\n' +
  'A host\'s installed lanes are edited, saved, restored to the factory version and\n' +
  'removed on the host page (工作流), never by a pf verb.';

export const workflowsVerb: Verb = {
  usage,
  setup(fs: FlagSet): void {
    fs.string('cwd', '', 'a directory inside a mapped workspace: adds its projects\' effective chains');
    fs.string('workspace', '', 'validate: the workspace whose lane set (built-in + its user lanes) is judged (a directory)');
    fs.string('scenarios', '', 'check: the directory of test scenarios the acceptance carriers are judged over (default <lane-dir>/tests)');
    fs.string('scenario', '', 'simulate: a test scenario file, or a directory of them (*.yaml)');
    fs.bool('auto', false, 'simulate: add the generated scenarios (all green, each gate failing once, rewinds exhausted, each skippable step skipped, each human-mergeable step by a person)');
  },
  async run(cli: CliContext, fs: FlagSet, args: string[]): Promise<void> {
    if (args.length > 0) {
      switch (args[0]) {
        case 'validate':
          return runWorkflowsValidate(cli, fs, args.slice(1));
        case 'show':
          return runWorkflowsShow(cli, fs, args.slice(1));
        case 'check':
          return runWorkflowsCheck(cli, fs, args.slice(1));
        case 'simulate':
          return (await import('./simulate.ts')).runWorkflowsSimulate(cli, fs, args.slice(1));
      }
    }
    if (stringFlag(fs, 'workspace') !== '') throw new Error('workflows: --workspace belongs to `pf workflows validate`');
    onlyFlags(fs, 'workflows', 'cwd');
    return runWorkflows(cli, { cwd: stringFlag(fs, 'cwd') }, args);
  },
};

export const verbs: Record<string, Verb> = { workflows: workflowsVerb };
