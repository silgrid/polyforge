// publish.ts — `pf workflows publish <lane-dir> [--base <vN>] [--derived-from <record>] [--dry-run]`
// (polyforge#286 dev.31 REG-CLI; design inv/dev31/workflow-design.md §5.2 发布, §5.6; OD-AM15): a lane directory
// uploaded to AIHub as a public workflow's next version. The first publish creates the name (global, never the
// name of a built-in lane this host ships); afterwards only the original publisher adds versions, each naming the
// newest version it was reviewed against (`--base vN`, the optimistic lock: a stale base is refused). The name is the
// lane's name — the loader binds it to the directory and workflow.yaml — and is unique across the AIHub. The first
// version names the workflow's scope (owner 12-05): --global (every key sees it) or --project <p> (only that project's
// readers see it, and AIHub installs it there with v1); a later version inherits it, and a scope only widens
// (`pf workflows widen`).
//
// Before anything is sent the directory is judged the way a claiming host will read it — a user lane over this
// host's built-in shared tree — by the one lane loader (validate) and the authoring lint (check); its files are held
// to the registry's layout and limits, encoded as the version archive (its sha256 is the lane's content hash), and
// the per-step access summary rides along (AIHub stores it, never parses it). The review printed is the whole diff
// against the newest version and check's review list (every script, every high-risk key).
//
// Reach: the operator's pf and the host service (workflowsPublishPlan, workflowsPublish); a step agent is refused
// (registry.ts).

import { encodeWorkflowArchive, checkWorkflowFiles, WORKFLOW_NAME_RE, workflowArchiveHash, type AihubClient, type WorkflowArchiveFile } from '@polyforge/pf-core/aihub';
import type { LaneAccessSummary } from '@polyforge/harness/access';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { api, encodeLine, go, GoRawJSON, type GoType } from '@polyforge/pf-core/contract';
import { asPfError, errorText } from '@polyforge/pf-core/errors';
import { base as baseName } from '@polyforge/pf-core/gostd';
import { ContractVersion, contractErrorText, isScheduleDir, SourceWorkspace } from '@polyforge/pf-core/workflow';
import { parseCommandArgs, type CliContext, type FlagSet } from '../../kernel/index.ts';
import { checkReportJSON, workflowsCheck, type CheckReport } from './check.ts';
import { emitJSON, goAbs, isDir, laneFiles, onlyFlags, S, stringFlag, type JudgedLane } from './common.ts';
import { diffFiles, type FileDiff } from './diff.ts';
import {
  builtinName, contractText, derivedFromProblem, hostLanes, hubFor, judgeLane, looserText, notFound, onRegistry, parseVersion,
  readPublicVersion, reasonOf, ReasonWorkflowBaseStale, ReasonWorkflowNameTaken, refText, registryCli, textMap, WorkflowDeleted,
  WorkflowScopeGlobal, WorkflowScopeProject, withHint,
} from './registry.ts';
import { reportLane, ValidateReportT, type ValidateReport } from './validate.ts';
import { schedulePublish, SchedulePublishDocT, schedulePublishText } from './schedules.ts';

/** WorkflowsPublishInput: what a publish names. */
export interface WorkflowsPublishInput {
  /** the lane directory (absolute, or against the invocation's working directory) */
  dir: string;
  /** the newest version the publisher reviewed: 0 or absent publishes a new workflow */
  base?: number;
  /** a clone's derivation record (builtin:<name>@<release>#sha256:<hex> or <name>@v<N>), recorded with a new name only */
  derivedFrom?: string | null;
  /**
   * the scope: required with a new workflow (base 0) — 'global', or 'project' with project (its name or id); a new
   * version inherits the workflow's and may leave both out (given and different: AIHub refuses CORE-400)
   */
  scope?: 'global' | 'project';
  project?: string;
}

/** One file of the version: lane-relative path, size and sha256 hex (the manifest AIHub keeps). */
export interface PublishFile {
  path: string;
  size: number;
  sha256: string;
}

/** PublishPlan: the review of one publish — what would be sent, against what, and why it cannot be (blockers). */
export interface PublishPlan {
  name: string;
  dir: string;
  /** the version it builds on (0: a new workflow) and the version it would become */
  base: number;
  version: number;
  /** the workflow as AIHub has it: exists, status (active|deleted), publisher, newest version (0 when the name is free) */
  exists: boolean;
  status: string;
  publisher: string;
  latest: number;
  /** the scope (global|project) and the project's name: the request's for a new workflow, the workflow's otherwise */
  scope: string;
  project: string;
  content_hash: string;
  contract: number;
  built_against: string;
  size: number;
  files: PublishFile[];
  derived_from: string | null;
  policy_summary: LaneAccessSummary | null;
  validate: ValidateReport;
  check: CheckReport;
  /** the whole diff against the newest version (every file added for a new workflow) */
  diff: FileDiff[];
  /** each reason it cannot be published; empty = it can */
  blockers: string[];
}

/** A plan and the archive it was judged over. */
interface Prepared {
  plan: PublishPlan;
  archive: Buffer;
  hub: AihubClient;
  /** the scope as requested (sent as given: a new version may name none) */
  scope: 'global' | 'project' | undefined;
  project: string;
}

/** prepare: the judgement, the archive, AIHub's view of the name and the diff — no write. */
async function prepare(cli: CliContext, input: WorkflowsPublishInput): Promise<Prepared> {
  const dir = goAbs(cli.cwd, input.dir);
  if (!isDir(dir)) throw new Error(`workflows publish: ${input.dir} is not a lane directory`);
  const requested = input.base ?? 0;
  if (!Number.isSafeInteger(requested) || requested < 0) throw new Error(`workflows publish: base ${requested} is no version`);
  const scopeProblem = publishScopeProblem(requested, input.scope, input.project ?? '');
  if (scopeProblem !== null) throw new Error(`workflows publish: ${scopeProblem}`);
  const blockers: string[] = [];
  const { root, release } = await hostLanes(cli, 'workflows publish');
  const judged = judgeLane(dir, root);
  const name = judged.lane?.name || baseName(dir);
  const sl: JudgedLane = { name, dir, source: SourceWorkspace, lane: judged.lane, errors: judged.errors, shadowed: false };
  const validate: ValidateReport = { ok: judged.errors.length === 0, contract: ContractVersion, workspace: '', lane_set: root, user_lanes: '', cells: null, lanes: [reportLane(sl)], schedules: [], rehearsals: [] };
  if (!validate.ok) blockers.push(`the lane does not load: ${contractText(judged.errors)} (\`pf workflows validate\` over a workspace's .polyforge/workflows/ prints each)`);
  let check: CheckReport;
  try {
    check = workflowsCheck({ lane: sl, scenarios: '', workspace: '', projects: [], hostConfigPath: cli.configPath });
  } catch (e) {
    throw new Error(`workflows publish: ${errorText(e)}`, { cause: e });
  }
  if (validate.ok && !check.ok) {
    const errs = check.lanes[0]!.errors.filter((f) => f.severity === 'error');
    blockers.push(`the authoring check finds ${errs.length} error(s): ${errs.slice(0, 3).map((f) => `${f.code} ${f.message}`).join('; ')}`);
  }
  if (!WORKFLOW_NAME_RE.test(name)) blockers.push(`${JSON.stringify(name)} is not a workflow name (^[a-z][a-z0-9-]{0,39}$)`);
  if (builtinName(root, name)) blockers.push(`${name} is the name of a built-in lane this host ships: a public workflow of that name would never run where the built-in one is installed — rename the lane (its directory and workflow.yaml name)`);
  const entries = laneFiles(dir).filter((f) => !f.symlink); // check reports a symlink (WFL-193); an archive cannot carry one
  const files: WorkflowArchiveFile[] = entries.map((f) => ({ path: f.path, bytes: readFileSync(join(dir, f.path)) }));
  const bad = checkWorkflowFiles(files);
  if (bad !== null) blockers.push(`the files are no version: ${bad}`);
  const archive = bad === null ? encodeWorkflowArchive(files) : Buffer.alloc(0);
  const contentHash = bad === null ? workflowArchiveHash(archive) : '';
  const derived = input.derivedFrom ?? null;
  if (derived !== null) {
    const p = derivedFromProblem(derived);
    if (p !== null) blockers.push(p);
    else if (requested !== 0) blockers.push('a derivation record goes with a new workflow only (no --base)');
  }

  const hub = await hubFor(cli);
  let workflow: api.Workflow | null = null;
  try {
    workflow = await onRegistry(hub, hub.getWorkflow(name));
  } catch (e) {
    if (!notFound(e)) throw e;
  }
  const latest = workflow?.latest_version ?? 0;
  let before = new Map<string, string>();
  if (workflow !== null) {
    if (workflow.status === WorkflowDeleted) {
      blockers.push(`${name} was deleted by its publisher: a deleted workflow takes no new version and its name is never reused — clone it under a new name to keep maintaining it`);
    } else if (requested === 0) {
      blockers.push(`${name} is already published (newest v${latest}): a new version names the version it was reviewed against, --base v${latest} (the diff below is against v${latest}); another publisher's workflow is changed by cloning it`);
    } else if (requested !== latest) {
      blockers.push(`--base v${requested} is not the newest version of ${name} (v${latest}): review the diff against v${latest} and publish with --base v${latest}`);
    }
    const same = (workflow.versions ?? []).find((v) => v.content_hash === contentHash);
    if (same !== undefined) blockers.push(`the content equals ${refText(name, same.version)}: nothing to publish`);
    before = textMap((await readPublicVersion(hub, { name, version: latest }, workflow)).files);
  } else if (requested !== 0) {
    blockers.push(`${name} is not published yet: its first version takes no --base`);
  }
  const plan: PublishPlan = {
    name, dir, base: requested, version: latest + 1, exists: workflow !== null, status: workflow?.status ?? '',
    publisher: workflow ? workflow.publisher_name || workflow.publisher_user_id : '', latest,
    scope: workflow ? workflow.scope : input.scope ?? '',
    project: workflow ? workflow.project || workflow.project_id || '' : input.project ?? '',
    content_hash: contentHash, contract: ContractVersion, built_against: release,
    size: files.reduce((n, f) => n + f.bytes.length, 0),
    files: entries.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })),
    derived_from: derived, policy_summary: judged.summary, validate, check,
    diff: diffFiles(before, textMap(files)), blockers,
  };
  return { plan, archive, hub, scope: input.scope, project: input.project ?? '' };
}

/**
 * publishScopeProblem: why a publish's scope is malformed (null when it is not) — a new workflow (base 0) names one,
 * global or a project, never both; a new version may name none.
 */
export function publishScopeProblem(base: number, scope: 'global' | 'project' | undefined, project: string): string | null {
  if (scope === undefined) {
    if (project !== '') return 'a project goes with the project scope (scope project)';
    return base === 0 ? 'a new workflow names its scope: --project <p> (only that project\'s readers see it, and it is installed there) or --global (every key sees it)' : null;
  }
  if (scope === WorkflowScopeGlobal && project !== '') return '--project and --global exclude each other';
  if (scope === WorkflowScopeProject && project === '') return 'a project scope names its project (--project <p>)';
  return null;
}

/** workflowsPublishPlan: the review of a publish (the host page's 发布审阅): nothing is written. */
export async function workflowsPublishPlan(cli: CliContext, input: WorkflowsPublishInput): Promise<PublishPlan> {
  return (await prepare(cli, input)).plan;
}

/** send: the version uploaded; AIHub's refusals keep their code and reason, with the next move added. */
async function send(p: Prepared): Promise<api.WorkflowVersion> {
  const { plan } = p;
  const req: api.WorkflowPublishRequest = {
    base: plan.base, contract: plan.contract, content_hash: plan.content_hash, archive: p.archive,
    ...(p.scope !== undefined ? { scope: p.scope } : {}),
    ...(p.project !== '' ? { project: p.project } : {}),
    ...(plan.derived_from !== null ? { derived_from: plan.derived_from } : {}),
    ...(plan.built_against !== '' ? { built_against: plan.built_against } : {}),
    ...(plan.policy_summary !== null ? { policy_summary: new GoRawJSON(JSON.stringify(plan.policy_summary)) } : {}),
  };
  try {
    return await onRegistry(p.hub, p.hub.publishWorkflow(plan.name, req));
  } catch (e) {
    const code = asPfError(e)?.code ?? '';
    const reason = reasonOf(e);
    if (reason === ReasonWorkflowBaseStale) throw withHint(e, `another version landed since the review: run the publish again to review the new diff`);
    if (reason === ReasonWorkflowNameTaken) throw withHint(e, `the name is taken (a deleted workflow's too): rename the lane`);
    if (code === 'AUTH-403' && plan.base === 0) throw withHint(e, 'a new workflow takes a human user\'s unscoped key, and a project scope write access to that project');
    if (code === 'AUTH-403') throw withHint(e, 'only its original publisher adds a version, with an unscoped key of a human user; another publisher\'s workflow is changed by cloning it');
    throw e;
  }
}

/**
 * workflowsPublish: a fresh judgement, then the upload (the host page's 发布到 AIHub). A plan with blockers throws its
 * reasons and sends nothing.
 */
export async function workflowsPublish(cli: CliContext, input: WorkflowsPublishInput): Promise<{ plan: PublishPlan; version: api.WorkflowVersion }> {
  const p = await prepare(cli, input);
  if (p.plan.blockers.length > 0) throw new Error(`workflows publish: ${p.plan.blockers.join('; ')}`);
  return { plan: p.plan, version: await send(p) };
}

// ---- the CLI face ---------------------------------------------------------------------

const PublishFileT = go.struct<PublishFile>('cli.publishFile', () => [go.field('path', S), go.field('size', go.int), go.field('sha256', S)]);
export const FileDiffT: GoType<FileDiff> = go.struct<FileDiff>('cli.fileDiff', () => [
  go.field('path', S), go.field('status', S), go.field('patch', S), go.field('added', go.int), go.field('removed', go.int),
]);

interface PublishDoc {
  plan: Omit<PublishPlan, 'check' | 'policy_summary'> & { check: GoRawJSON; policy_summary: GoRawJSON | null };
  published: api.WorkflowVersion | null;
}

const PublishDocT: GoType<PublishDoc> = go.struct<PublishDoc>('cli.publishDoc', () => [
  go.field('plan', go.struct('cli.publishPlan', () => [
    go.field('name', S), go.field('dir', S), go.field('base', go.int), go.field('version', go.int), go.field('exists', go.bool),
    go.field('status', S), go.field('publisher', S), go.field('latest', go.int), go.field('scope', S), go.field('project', S),
    go.field('content_hash', S), go.field('contract', go.int),
    go.field('built_against', S), go.field('size', go.int), go.field('files', go.slice(PublishFileT)), go.field('derived_from', go.ptr(S)),
    go.field('policy_summary', go.raw), go.field('validate', ValidateReportT), go.field('check', go.raw), go.field('diff', go.slice(FileDiffT)),
    go.field('blockers', go.slice(S)),
  ])),
  go.field('published', go.ptr(api.WorkflowVersion)),
]);

/** publishDocOf: the plan and the answer as `--json` prints them. */
export function publishDocOf(plan: PublishPlan, published: api.WorkflowVersion | null): { type: GoType<PublishDoc>; value: PublishDoc } {
  const ck = checkReportJSON(plan.check);
  return {
    type: PublishDocT,
    value: {
      plan: {
        ...plan, check: new GoRawJSON(encodeLine(ck.type, ck.value).trimEnd()),
        policy_summary: plan.policy_summary === null ? null : new GoRawJSON(JSON.stringify(plan.policy_summary)),
      },
      published,
    },
  };
}

/** reviewText: the plan as a person reads it before the version goes out. */
export function reviewText(plan: PublishPlan): string {
  let b = plan.exists
    ? `publish ${refText(plan.name, plan.version)} over v${plan.base} from ${plan.dir}\n`
    : `publish ${refText(plan.name, plan.version)} (a new public workflow) from ${plan.dir}\n`;
  b += `  content ${plan.content_hash || '-'} · ${plan.files.length} file(s), ${plan.size} bytes · contract ${plan.contract}${plan.built_against ? ` · built against ${plan.built_against}` : ''}\n`;
  b += plan.scope === WorkflowScopeProject
    ? `  scope: project ${plan.project} — only that project's readers see it${plan.exists ? '' : ', and AIHub installs it there with v1'}\n`
    : plan.scope === WorkflowScopeGlobal ? '  scope: global — every key sees it\n' : '';
  if (plan.derived_from !== null) b += `  derived from ${plan.derived_from}\n`;
  if (plan.exists) b += `  published by ${plan.publisher || '-'}, newest v${plan.latest}${plan.status === 'deleted' ? ' (deleted)' : ''}\n`;
  const looser = plan.policy_summary?.looser ?? [];
  b += looser.length === 0 ? '  access: no step loosens the default\n' : `  access: looser than the default — ${looserText(looser)}\n`;
  const review = plan.check.lanes[0]?.review ?? [];
  b += review.length === 0 ? 'review list: no script, no high-risk key\n' : 'review list:\n';
  for (const r of review) {
    if (r.kind === 'script') {
      const refs = (r.referencedBy ?? []).map((x) => x.step + ' ' + x.via).join(', ');
      b += `  script ${r.path} sha256 ${r.sha256} (${refs === '' ? 'referenced by no step' : refs})\n`;
    } else b += `  key ${r.path} = ${r.value}\n`;
  }
  for (const e of plan.validate.lanes[0]?.errors ?? []) b += `  ${'error'.padEnd(7)} ${contractErrorText(e)}\n`;
  for (const f of plan.check.lanes[0]?.errors ?? []) b += `  ${f.severity.padEnd(7)} ${f.code} ${f.message}\n`;
  b += plan.exists ? `diff against v${plan.latest}: ${plan.diff.length} file(s)\n` : `files: ${plan.diff.length}\n`;
  for (const d of plan.diff) {
    b += `--- ${d.status === 'added' ? '/dev/null' : 'a/' + d.path}\n+++ ${d.status === 'removed' ? '/dev/null' : 'b/' + d.path}\n`;
    if (d.patch !== '') b += d.patch + '\n';
  }
  for (const r of plan.blockers) b += `blocked: ${r}\n`;
  return b;
}

/** runWorkflowsPublish: `pf workflows publish` (args: what follows `publish`). */
export async function runWorkflowsPublish(cli: CliContext, fs: FlagSet, args: string[]): Promise<void> {
  const pos = parseCommandArgs(fs, args);
  onlyFlags(fs, 'workflows publish', 'base', 'derived-from', 'dry-run', 'project', 'global');
  if (pos.length !== 1) throw new Error(`workflows publish: name one lane directory, got ${pos.length} argument(s)`);
  const baseFlag = stringFlag(fs, 'base');
  let base = 0;
  if (baseFlag !== '') {
    const v = parseVersion(baseFlag);
    if (v === null) throw new Error(`workflows publish: --base ${JSON.stringify(baseFlag)} is no version (v<N>, N ≥ 1; a new workflow takes no --base)`);
    base = v;
  }
  const derived = stringFlag(fs, 'derived-from');
  const dryRun = fs.lookup('dry-run')!.value.string() === 'true';
  const project = stringFlag(fs, 'project');
  const global = fs.lookup('global')!.value.string() === 'true';
  if (global && project !== '') throw new Error('workflows publish: --project and --global exclude each other (a workflow is global or one project\'s)');
  const scope = global ? WorkflowScopeGlobal : project !== '' ? WorkflowScopeProject : undefined;
  if (base === 0 && scope === undefined) {
    throw new Error('workflows publish: a new workflow names its scope: --project <p> (only that project\'s readers see it, and it is installed there) or --global (every key sees it)');
  }
  registryCli(cli);
  if (project !== '') cli.bindProject(project);
  if (isScheduleDir(goAbs(cli.cwd, pos[0]!))) {
    const r = await schedulePublish(cli, { dir: pos[0]!, base, derivedFrom: derived === '' ? null : derived, scope, project }, dryRun);
    if (cli.json) emitJSON(cli, SchedulePublishDocT, r);
    else cli.stdout.write(schedulePublishText(r.plan, r.published, dryRun));
    if (r.plan.blockers.length > 0) throw new Error(`workflows publish: refused — ${r.plan.blockers.length} reason(s) above`);
    return;
  }
  const p = await prepare(cli, { dir: pos[0]!, base, derivedFrom: derived === '' ? null : derived, scope, project });
  let published: api.WorkflowVersion | null = null;
  if (p.plan.blockers.length === 0 && !dryRun) published = await send(p);
  if (cli.json) {
    const { type, value } = publishDocOf(p.plan, published);
    emitJSON(cli, type, value);
  } else {
    let b = reviewText(p.plan);
    if (published !== null) {
      b += `published ${refText(published.name, published.version)} (${published.content_hash})\n`;
      if (p.plan.base === 0 && p.plan.scope === WorkflowScopeProject) b += `installed ${refText(published.name, published.version)} in project ${p.plan.project}\n`;
    }
    else if (p.plan.blockers.length === 0) b += 'dry run: nothing published\n';
    cli.stdout.write(b);
  }
  if (p.plan.blockers.length > 0) throw new Error(`workflows publish: refused — ${p.plan.blockers.length} reason(s) above`);
}

