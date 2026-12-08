// install.ts — `pf workflows install <name>[@vN] [--no-repin] [--yes] [--dry-run]` and `pf workflows uninstall
// <name>`. Installing
// makes one public version of a lane choosable by every project's new work items (one row per AIHub: name → vN); the
// same command upgrades or moves it, and by default the work items pinned to another version of it and never claimed
// are re-pinned in the same AIHub transaction (--no-repin keeps them) — every project's for an admin, the maintained
// ones' for a project maintainer. A schedule installs per project instead (--project, schedules.ts). Nothing is
// downloaded to keep: a claiming host fetches the version its work item is pinned to. No automatic upgrade: an
// upgrade is this one explicit act.
//
// The version is fetched and judged here before the install is written: the one lane loader reads it the way a
// claiming host will (a user lane over this host's built-in shared tree) and its access summary is recomputed here,
// never trusted from AIHub; a version looser than the default access is installed only when confirmed (--yes), and
// a version this host cannot load is refused (its access cannot be judged here). A version whose content hash this
// host's official set names needs no confirmation: its release reviewed it. The install names the judged
// version explicitly, so a version published meanwhile is never installed unjudged.
//
// Reach: the operator's pf and the host service (workflowsInstallPlan, workflowsInstall, workflowsUninstall); a step
// agent is refused (registry.ts).

import type { LaneAccessSummary, LooserKey } from '@polyforge/harness/access';
import { WORKFLOW_NAME_RE } from '@polyforge/pf-core/aihub';
import { api, go, type GoType } from '@polyforge/pf-core/contract';
import { asPfError } from '@polyforge/pf-core/errors';
import { officialHere, SourceWorkspace, type OfficialMatch } from '@polyforge/pf-core/workflow';
import { errorText } from '@polyforge/pf-core/errors';
import { parseCommandArgs, type CliContext, type FlagSet } from '../../kernel/index.ts';
import { workflowsCheck, type CheckReview } from './check.ts';
import { emitJSON, onlyFlags, S, stringFlag } from './common.ts';
import { diffFiles, type FileDiff } from './diff.ts';
import { FileDiffT } from './publish.ts';
import { scheduleInstall, ScheduleInstallDocT, scheduleInstallText } from './schedules.ts';
import {
  confirmHere, contractText, hostLanes, hubFor, judgeLane, looserRefusal, looserText, onRegistry, parseRef, readPublicVersion, refText, registryCli, textMap,
  WorkflowDeleted, withHint, withStaged, workflowsUninstall, type VersionRef,
} from './registry.ts';

/** WorkflowsInstallInput: the lane and its version (null = the newest), the re-pin, the confirmation. */
export interface WorkflowsInstallInput {
  name: string;
  version?: number | null;
  /** re-pin the unclaimed work items pinned to another version (default true) */
  repinUnclaimed?: boolean;
  /** the operator confirmed the looser-than-default access the version carries */
  confirmRelaxations?: boolean;
}

/** InstallPlan: what an install would write, over what it replaces, and why it cannot be (blockers). */
export interface InstallPlan {
  name: string;
  version: number;
  content_hash: string;
  /** the workflow's status (active|deleted) and newest version */
  status: string;
  latest: number;
  /** the install it replaces (null: a new install) */
  from: api.WorkflowInstall | null;
  policy_summary: LaneAccessSummary | null;
  looser: LooserKey[];
  /** the version's content hash is in this host's official set: its looser access needs no confirmation */
  official: OfficialMatch | null;
  /** check's review list over the version: every script, every high-risk key */
  review: CheckReview[];
  /** the diff from the installed version (every file added for a new install) */
  diff: FileDiff[];
  repin_unclaimed: boolean;
  blockers: string[];
}

/** workflowsInstallPlan: the review of an install or an upgrade (the host page's 升级框): nothing is written. */
export async function workflowsInstallPlan(cli: CliContext, input: WorkflowsInstallInput): Promise<InstallPlan> {
  if (!WORKFLOW_NAME_RE.test(input.name)) throw new Error(`workflows install: ${JSON.stringify(input.name)} is not a workflow name`);
  const { root } = await hostLanes(cli, 'workflows install');
  const hub = await hubFor(cli);
  const ref: VersionRef = { name: input.name, version: input.version ?? null };
  const pv = await readPublicVersion(hub, ref);
  if (pv.workflow.kind === 'schedule') throw new Error(`workflows install: ${input.name} is a schedule, not a lane (pf workflows install ${input.name} --project <p> reviews its commands)`);
  const installs = await onRegistry(hub, hub.laneInstalls());
  const from = (installs.installs ?? []).find((i) => i.name === input.name) ?? null;
  const version = pv.version.version;
  const at = refText(input.name, version);
  const blockers: string[] = [];
  if (pv.workflow.status === WorkflowDeleted) blockers.push(`${input.name} was deleted by its publisher: it takes no new install or upgrade (an installed version keeps running its pinned work items; clone it to keep maintaining it)`);
  const judged = await withStaged(input.name, pv.files, (dir) => {
    const j = judgeLane(dir, root);
    const review = j.lane !== null && j.errors.length === 0
      ? workflowsCheck({ lane: { name: input.name, dir, source: SourceWorkspace, lane: j.lane, errors: j.errors, shadowed: false }, scenarios: '', workspace: '', projects: [], hostConfigPath: cli.configPath }).lanes[0]!.review
      : [];
    return { ...j, review: review.map((r) => ({ ...r, file: r.file.startsWith(dir) ? r.file.slice(dir.length + 1) : r.file })) };
  });
  if (judged.summary === null) blockers.push(`this host's lane loader cannot read ${at} (${contractText(judged.errors)}), so its access cannot be judged here — install it from a host whose release reads it`);
  const looser = [...(judged.summary?.looser ?? [])];
  const official = officialHere(root, pv.version.content_hash, (e) => cli.stderr.write(`note: this host's official lane set is unreadable (${errorText(e)})\n`));
  const wait = looserRefusal(at, looser, input.confirmRelaxations === true || official !== null);
  if (wait !== null) blockers.push(wait);
  let before = new Map<string, string>();
  if (from !== null && from.version !== version) before = textMap((await readPublicVersion(hub, { name: input.name, version: from.version }, pv.workflow)).files);
  const after = from !== null && from.version === version ? before : textMap(pv.files);
  return {
    name: input.name, version, content_hash: pv.version.content_hash, status: pv.workflow.status, latest: pv.workflow.latest_version, from, policy_summary: judged.summary, looser, official, review: judged.review,
    diff: from !== null && from.version === version ? [] : diffFiles(before, after), repin_unclaimed: input.repinUnclaimed ?? true, blockers,
  };
}

/**
 * workflowsInstall: a fresh review, then the install of the judged version (re-pinning the unclaimed work items
 * unless repinUnclaimed is false). A plan with blockers throws its reasons and writes nothing.
 */
export async function workflowsInstall(cli: CliContext, input: WorkflowsInstallInput): Promise<{ plan: InstallPlan; result: api.WorkflowInstallResult }> {
  const plan = await workflowsInstallPlan(cli, input);
  if (plan.blockers.length > 0) throw new Error(`workflows install: ${plan.blockers.join('; ')}`);
  return { plan, result: await sendInstall(cli, plan) };
}

/** sendInstall: the install of the judged version; AIHub's refusals keep their code and reason, with the next move added. */
async function sendInstall(cli: CliContext, plan: InstallPlan): Promise<api.WorkflowInstallResult> {
  const hub = await hubFor(cli);
  let result: api.WorkflowInstallResult;
  try {
    result = await onRegistry(hub, hub.installLane(plan.name, { version: plan.version, repin_unclaimed: plan.repin_unclaimed }));
  } catch (e) {
    if (asPfError(e)?.code === 'AUTH-403') throw withHint(e, 'a lane is installed for every project by an admin or a project maintainer, with an unscoped key');
    throw e;
  }
  // A plan with looser keys reaches here only confirmed or official (a blocker otherwise); an official one is recorded
  // too, so a host rolled back to a release that has no official set does not ask again.
  await confirmHere(cli, { name: plan.name, version: plan.version, hash: plan.content_hash }, plan.looser);
  return result;
}

// ---- the CLI face ---------------------------------------------------------------------

interface InstallDoc {
  plan: Omit<InstallPlan, 'policy_summary' | 'review' | 'official'> & { policy_summary: unknown; review: unknown; official: OfficialMatch | null };
  result: api.WorkflowInstallResult | null;
}

const LooserT = go.struct<LooserKey>('access.LooserKey', () => [go.field('step', S), go.field('key', S), go.field('value', S)]);
const OfficialT = go.struct<OfficialMatch>('workflow.OfficialMatch', () => [go.field('name', S), go.field('release', S)]);
const InstallDocT: GoType<InstallDoc> = go.struct<InstallDoc>('cli.installDoc', () => [
  go.field('plan', go.struct('cli.installPlan', () => [
    go.field('name', S), go.field('version', go.int), go.field('content_hash', S), go.field('status', S),
    go.field('latest', go.int), go.field('from', go.ptr(api.WorkflowInstall)), go.field('policy_summary', go.any), go.field('looser', go.slice(LooserT)),
    go.field('official', go.ptr(OfficialT), 'omitempty'),
    go.field('review', go.any), go.field('diff', go.slice(FileDiffT)), go.field('repin_unclaimed', go.bool), go.field('blockers', go.slice(S)),
  ])),
  go.field('result', go.ptr(api.WorkflowInstallResult)),
]);

/** installText: the plan and its outcome as a person reads them. */
function installText(plan: InstallPlan, result: api.WorkflowInstallResult | null): string {
  const at = refText(plan.name, plan.version);
  let b = plan.from === null ? `install ${at} for every project of this AIHub\n`
    : plan.from.version === plan.version ? `install ${at} for every project of this AIHub (already installed)\n`
    : `${plan.from.version < plan.version ? 'upgrade' : 'move'} ${plan.name} for every project of this AIHub: v${plan.from.version} → v${plan.version}\n`;
  if (plan.latest > plan.version) b += `  a newer version exists: v${plan.latest}\n`;
  b += plan.looser.length === 0 ? '  access: no step loosens the default\n' : `  access: looser than the default — ${looserText(plan.looser)}\n`;
  if (plan.official !== null) b += `  official: released with ${plan.official.release || 'this host'}; nothing to confirm\n`;
  for (const r of plan.review) b += r.kind === 'script' ? `  review  script ${r.path} sha256 ${r.sha256}\n` : `  review  key ${r.path} = ${r.value}\n`;
  if (plan.from !== null) for (const d of plan.diff) b += `  ${d.status.padEnd(8)} ${d.path} +${d.added} −${d.removed}\n`;
  for (const r of plan.blockers) b += `blocked: ${r}\n`;
  if (result !== null) {
    b += `installed ${refText(result.install.name, result.install.version)} for every project of this AIHub\n`;
    const ids = result.repinned ?? [];
    b += plan.repin_unclaimed ? `re-pinned ${ids.length} unclaimed work item(s)${ids.length > 0 ? ': ' + ids.join(', ') : ''}\n` : 'unclaimed work items keep their pin (--no-repin)\n';
  }
  return b;
}

/** runWorkflowsInstall: `pf workflows install` (args: what follows `install`). */
export async function runWorkflowsInstall(cli: CliContext, fs: FlagSet, args: string[]): Promise<void> {
  const pos = parseCommandArgs(fs, args);
  onlyFlags(fs, 'workflows install', 'project', 'no-repin', 'yes', 'dry-run');
  if (pos.length !== 1) throw new Error(`workflows install: name one workflow (<name> or <name>@v<N>), got ${pos.length} argument(s)`);
  const project = stringFlag(fs, 'project');
  const ref = parseRef(pos[0]!, 'workflows install');
  registryCli(cli);
  const yes = fs.lookup('yes')!.value.string() === 'true';
  const dryRun = fs.lookup('dry-run')!.value.string() === 'true';
  await hostLanes(cli, 'workflows install');
  const hub = await hubFor(cli, project);
  const wf = await onRegistry(hub, hub.getWorkflow(ref.name));
  if (wf.kind === 'schedule') {
    if (project === '') throw new Error('workflows install: --project <p> is required for a schedule (it installs per project)');
    if (fs.lookup('no-repin')!.value.string() === 'true') throw new Error('workflows install: --no-repin is a lane\'s: no work item is pinned to a schedule');
    const r = await scheduleInstall(cli, { project, ref, workflow: wf, yes, dryRun });
    if (cli.json) emitJSON(cli, ScheduleInstallDocT, r);
    else cli.stdout.write(scheduleInstallText(r.plan, r.result, r.confirmed, dryRun));
    if (r.plan.blockers.length > 0) throw new Error(`workflows install: refused — ${r.plan.blockers.length} reason(s) above`);
    return;
  }
  if (project !== '') throw new Error(`workflows install: ${ref.name} is a lane, installed for every project of this AIHub: drop --project`);
  const input: WorkflowsInstallInput = {
    name: ref.name, version: ref.version, repinUnclaimed: fs.lookup('no-repin')!.value.string() !== 'true',
    confirmRelaxations: fs.lookup('yes')!.value.string() === 'true',
  };
  const plan = await workflowsInstallPlan(cli, input);
  let result: api.WorkflowInstallResult | null = null;
  if (plan.blockers.length === 0 && fs.lookup('dry-run')!.value.string() !== 'true') {
    result = await sendInstall(cli, plan);
  }
  if (cli.json) {
    emitJSON(cli, InstallDocT, { plan: { ...plan, policy_summary: plan.policy_summary, review: plan.review.map(reviewJSONOf) }, result });
  } else {
    cli.stdout.write(installText(plan, result) + (result === null && plan.blockers.length === 0 ? 'dry run: nothing installed\n' : ''));
  }
  if (plan.blockers.length > 0) throw new Error(`workflows install: refused — ${plan.blockers.length} reason(s) above`);
}

/** reviewJSONOf: one review item with only its kind's fields (check's encoding). */
function reviewJSONOf(r: CheckReview): Record<string, unknown> {
  return r.kind === 'script'
    ? { kind: r.kind, path: r.path, sha256: r.sha256, size: r.size, referenced_by: r.referencedBy ?? [] }
    : { kind: r.kind, key: r.key, step: r.step, path: r.path, value: r.value };
}

const UninstallT: GoType<api.WorkflowInstall> = api.WorkflowInstall;

/** runWorkflowsUninstall: `pf workflows uninstall` (args: what follows `uninstall`). */
export async function runWorkflowsUninstall(cli: CliContext, fs: FlagSet, args: string[]): Promise<void> {
  const pos = parseCommandArgs(fs, args);
  onlyFlags(fs, 'workflows uninstall', 'project');
  if (pos.length !== 1) throw new Error(`workflows uninstall: name one workflow, got ${pos.length} argument(s)`);
  const project = stringFlag(fs, 'project');
  const ref = parseRef(pos[0]!, 'workflows uninstall');
  if (ref.version !== null) throw new Error('workflows uninstall: an install is removed by its name alone (no @v<N>)');
  registryCli(cli);
  const removed = await workflowsUninstall(cli, { project, name: ref.name });
  if (cli.json) emitJSON(cli, UninstallT, removed);
  else if (project !== '') cli.stdout.write(`uninstalled schedule ${refText(removed.name, removed.version)} from project ${project}\n`);
  else cli.stdout.write(`uninstalled ${refText(removed.name, removed.version)} from this AIHub; its pinned work items keep running it, and a new work item can no longer choose it\n`);
}
