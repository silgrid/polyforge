// verbs/workflows — `pf workflows` (polyforge#286 dev.29 C7; Go:
// internal/polyforge/cli/config_workflows.go cmdWorkflows): the listing,
// validate, show, check, simulate (D2e: the simulate engine is
// @polyforge/pf-engine/simulate, its module loaded only when the
// subcommand runs) and, since dev.31 (REG-CLI), the AIHub workflow
// registry's publish, clone, install, uninstall, widen and delete, the listing's
// --public and --project groups and `show <name>@v<N>`. Reach: the local
// operator and Pi Web through `pf`; a step agent is refused like every
// management verb (stepctx: DAEMON-403 before any wire call; the station's
// /aihub proxy refuses a step or task token too), and no station or aihub
// route is added — the registry routes are AIHub's own (REG-HUB).
//
// The library entries the station calls in its process (F1): workflowsList,
// workflowsValidateFor, workflowsShowFor, workflowsCheckFor and
// workflowsSimulateDoc — each the subcommand without argv, answering its
// document (its descriptor encodes it as the CLI does); for the registry:
// workflowsPublishPlan / workflowsPublish, workflowsCloneSource /
// workflowsClone, workflowsInstallPlan / workflowsInstall,
// workflowsUninstall, workflowsDelete, workflowsWiden, workflowsCatalog,
// workflowsInstalls and workflowsShowPublic — each typed in and out, a refusal a PfError (an
// AIHub without the registry: extra.reason REGISTRY_ABSENT, REGISTRY_NOT_MIGRATED or REGISTRY_UNCONFIRMED) or a plain Error
// naming the local check.

import { GoTyped } from '@polyforge/pf-core/contract';
import type { CliContext, FlagSet, Verb } from '../../kernel/index.ts';
import { onlyFlags, stringFlag } from './common.ts';
import { runWorkflowsCheck } from './check.ts';
import { runWorkflows } from './list.ts';
import { runWorkflowsShow } from './show.ts';
import { runWorkflowsValidate } from './validate.ts';
import { runWorkflowsPublish } from './publish.ts';
import { runWorkflowsClone } from './clone.ts';
import { runWorkflowsInstall, runWorkflowsUninstall } from './install.ts';
import { runWorkflowsDelete, runWorkflowsWiden } from './registry.ts';

export { workflowsValidate, workflowsValidateFor, ValidateReportT, type ValidateReport, type LaneReport, type WorkflowsValidateInput } from './validate.ts';
export { workflowsShow, workflowsShowFor, ShowDocT, type ShowDoc, type WorkflowsShowInput, type ShowRoots } from './show.ts';
export { workflowsCheck, workflowsCheckFor, checkReportJSON, lintCodes, type CheckReport, type WorkflowsCheckInput } from './check.ts';
export { WorkflowsDocT, fillWorkflows, fillEffective, fillRegistry, workflowsList, type WorkflowsDoc } from './list.ts';
export { workflowsShowPublic, SourcePublic, type ShowPublic } from './show.ts';
export { workflowsPublishPlan, workflowsPublish, publishScopeProblem, publishDocOf, reviewText, FileDiffT, type WorkflowsPublishInput, type PublishPlan, type PublishFile } from './publish.ts';
export { workflowsCloneSource, workflowsClone, renamed, type CloneSource, type CloneResult, type WorkflowsCloneInput } from './clone.ts';
export { workflowsInstallPlan, workflowsInstall, type InstallPlan, type WorkflowsInstallInput } from './install.ts';
export {
  workflowsCatalog, workflowsInstalls, workflowsUninstall, workflowsDelete, workflowsWiden, scopeText, inProject, readPublicVersion, judgeLane, laneSummary, confirmHere, parseRef, parseVersion,
  refText, derivedFromProblem, looserRefusal, registryRefusal, registryAbsence, isRegistryAbsence, reasonOf, REGISTRY_ABSENT, REGISTRY_NOT_MIGRATED,
  REGISTRY_UNCONFIRMED, registryAbsentTexts, type VersionRef, type PublicVersion, type HostLanes,
} from './registry.ts';
export { diffFiles, unifiedPatch, type FileDiff } from './diff.ts';

/** workflowsSimulateFor's document with its encoding; the simulate engine loads only when it runs (D2e). */
export async function workflowsSimulateDoc(cli: CliContext, laneDir: string, opts: { scenario?: string; auto: boolean }): Promise<GoTyped> {
  const m = await import('./simulate.ts');
  return new GoTyped(m.SimulateDocT, await m.workflowsSimulateFor(cli, laneDir, opts));
}

const usage =
  'pf workflows [--cwd <dir>] [--project <p>] [--public]\n' +
  'pf [--json] workflows validate [--workspace <dir>] [<lane-dir>…]\n' +
  'pf workflows show <lane|lane-dir|name@vN> [--cwd <dir>]\n' +
  'pf [--json] workflows check <lane-dir> [--scenarios <dir>] [--cwd <dir>]\n' +
  'pf workflows simulate <lane-dir> [--scenario <file|dir>] [--auto]\n' +
  'pf [--json] workflows publish <lane-dir> (--project <p> | --global) [--derived-from <record>] [--dry-run]\n' +
  'pf [--json] workflows publish <lane-dir> --base vN [--dry-run]\n' +
  'pf [--json] workflows clone <name>[@vN] --as <new-name> --out <dir> [--yes]\n' +
  'pf [--json] workflows install <name>[@vN] --project <p> [--no-repin] [--yes] [--dry-run]\n' +
  'pf [--json] workflows uninstall <name> --project <p>\n' +
  'pf [--json] workflows widen <name> --yes\n' +
  'pf [--json] workflows delete <name> --yes\n\n' +
  'The listing: every installed lane\'s steps, candidates and each mapped project\'s\n' +
  'effective chain (with --cwd, the workspace\'s user lanes too); --public adds\n' +
  'AIHub\'s workflows you can see (global ones, and your projects\' own), --project\n' +
  '<p> that project\'s installs (each with its scope, newest version and status).\n' +
  'validate: the daemon\'s own lane loader judges each lane (its workflow.yaml; a lane\n' +
  'still a workflow.md is refused with its rewrite) — with no lane directory,\n' +
  'the lane set of the workspace (--workspace, else the mapped workspace holding the\n' +
  'working directory): the built-in lanes the daemon runs (its workflows dir) and the\n' +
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
  'The AIHub workflow registry (a name unique across the AIHub, a scope — global, or\n' +
  'one project\'s — immutable versions, per-project installs; the built-in lanes stay\n' +
  'in the host Bundle):\n' +
  'publish: judges a lane directory as a claiming host will (validate + check over\n' +
  'this host\'s built-in shared tree), prints the whole diff against the newest\n' +
  'version and the review list, and uploads it as the next version — a new name\n' +
  'takes its scope (--project <p>: only that project sees it and it is installed\n' +
  'there; --global) and no --base, a new version names the newest one it was\n' +
  'reviewed against and keeps the scope; only the original publisher adds\n' +
  'versions; --dry-run sends nothing.\n' +
  'clone: a built-in lane of this host or a public version (a deleted one too)\n' +
  'written as <dir>/<new-name>/, a new workflow of yours; it prints the publish\n' +
  'that creates the name with its derivation record. install: makes a version\n' +
  'choosable by the project\'s new work items (an upgrade too) and re-pins its\n' +
  'unclaimed work items unless --no-repin. clone and install judge the version on\n' +
  'this host and refuse access looser than the default unless --yes.\n' +
  'a project workflow installs in its own project only. uninstall: removes the\n' +
  'project\'s install. widen: makes a project workflow global (its publisher; no\n' +
  'way back). delete: tombstones a workflow (its publisher or an admin); versions\n' +
  'stay readable, pinned work items still run.\n' +
  'Schedules: a directory holding a schedule.yaml (schedule contract 1) takes the\n' +
  'same validate, publish, clone and install — validate judges it with SCH-* codes\n' +
  '(with no directory: the built-in schedules and the workspace\'s own,\n' +
  '.polyforge/schedules/<name>/, beside the lanes); its install prints what its\n' +
  'check runs and takes --yes, and a host runs it once it confirmed it (pf ops\n' +
  'schedules).';

export const workflowsVerb: Verb = {
  usage,
  setup(fs: FlagSet): void {
    fs.string('cwd', '', 'a directory inside a mapped workspace: adds its projects\' effective chains');
    fs.string('workspace', '', 'validate: the workspace whose lane set (built-in + its user lanes) is judged (a directory)');
    fs.string('scenarios', '', 'check: the directory of test scenarios the acceptance carriers are judged over (default <lane-dir>/tests)');
    fs.string('scenario', '', 'simulate: a test scenario file, or a directory of them (*.yaml)');
    fs.bool('auto', false, 'simulate: add the generated scenarios (all green, each gate failing once, rewinds exhausted, each skippable step skipped, each human-mergeable step by a person)');
    fs.string('project', '', 'the listing: add this project\'s installs; install, uninstall: the project the install belongs to; publish: a new workflow scoped to this project');
    fs.bool('global', false, 'publish: a new workflow every key sees (the global scope)');
    fs.bool('public', false, 'the listing: add AIHub\'s public workflows');
    fs.string('base', '', 'publish: the newest version the new one was reviewed against (vN; a new workflow takes none)');
    fs.string('derived-from', '', 'publish: the derivation record clone printed (a new workflow only)');
    fs.bool('dry-run', false, 'publish, install: print the review and send nothing');
    fs.string('as', '', 'clone: the new workflow\'s name');
    fs.string('out', '', 'clone: the directory the clone lands under (<dir>/<new-name>/)');
    fs.bool('yes', false, 'clone, install: confirm access looser than the default; widen, delete: confirm it');
    fs.bool('no-repin', false, 'install: keep the project\'s unclaimed work items on the version they are pinned to');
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
        case 'publish':
          return runWorkflowsPublish(cli, fs, args.slice(1));
        case 'clone':
          return runWorkflowsClone(cli, fs, args.slice(1));
        case 'install':
          return runWorkflowsInstall(cli, fs, args.slice(1));
        case 'uninstall':
          return runWorkflowsUninstall(cli, fs, args.slice(1));
        case 'delete':
          return runWorkflowsDelete(cli, fs, args.slice(1));
        case 'widen':
          return runWorkflowsWiden(cli, fs, args.slice(1));
      }
    }
    if (stringFlag(fs, 'workspace') !== '') throw new Error('workflows: --workspace belongs to `pf workflows validate`');
    onlyFlags(fs, 'workflows', 'cwd', 'project', 'public');
    return runWorkflows(cli, { cwd: stringFlag(fs, 'cwd'), project: stringFlag(fs, 'project'), public: fs.lookup('public')!.value.string() === 'true' }, args);
  },
};

export const verbs: Record<string, Verb> = { workflows: workflowsVerb };
