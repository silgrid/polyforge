// schedules.ts — the `pf workflows` registry verbs for a schedule (validate, publish, clone, install): the same
// subcommands, routes and registry rows as a lane's, the kind read from the directory (a schedule.yaml) or from the
// registry (the workflow's kind). A schedule is judged by its own loader (SCH-* codes) and its review is what it runs:
// the check command, every action and every script with its sha256.
//
// An install runs the schedule's check on the hosts that serve the project, so it is written only once confirmed
// (--yes) after that review, and the installing host records its own confirmation of the version's hash
// (scheduleconfirm.ts): every other host confirms for itself before it runs it (`pf ops schedules enable`).
//
// Reach: the operator's pf and the host service; a step agent is refused like every registry verb (registry.ts).

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkWorkflowFiles, encodeWorkflowArchive, WORKFLOW_NAME_RE, workflowArchiveHash, type WorkflowArchiveFile,
} from '@polyforge/pf-core/aihub';
import { dataDir, userHomeDir } from '@polyforge/pf-core/config';
import { api, go, type GoType } from '@polyforge/pf-core/contract';
import { asPfError, errorText } from '@polyforge/pf-core/errors';
import {
  BuiltinSchedulesDir, confirmSchedule, ContractErrorType, contractErrorText, loadSchedule, ScheduleContract, scheduleFiles, type ContractError,
  type Schedule, type ScheduleAction,
} from '@polyforge/pf-core/workflow';
import type { CliContext } from '../../kernel/index.ts';
import { goAbs, isDir, S } from './common.ts';
import { diffFiles, type FileDiff } from './diff.ts';
import {
  derivedFromProblem, hostLanes, hubFor, notFound, onRegistry, readPublicVersion, reasonOf, ReasonWorkflowBaseStale,
  ReasonWorkflowNameTaken, refText, textMap, textOf, WorkflowDeleted, WorkflowScopeGlobal, WorkflowScopeProject, withHint, withStaged,
  writeFiles, type VersionRef,
} from './registry.ts';
import { FileDiffT, publishScopeProblem } from './publish.ts';

/** builtinSchedule: the host's Bundle ships a built-in schedule named name (root: the workflows dir). */
export function builtinSchedule(root: string, name: string): boolean {
  return existsSync(join(root, BuiltinSchedulesDir, name, 'schedule.yaml'));
}

/** One schedule's verdict, as `pf workflows validate` reports it. */
export interface ScheduleReport {
  name: string;
  dir: string;
  /** builtin, workspace, or "" for a directory named on the command line */
  source: string;
  ok: boolean;
  errors: ContractError[];
}

export function scheduleReport(dir: string, source: string, builtin: boolean): ScheduleReport {
  const { schedule, errors } = loadSchedule(dir, { builtin });
  return { name: schedule?.name || dir.split('/').pop() || dir, dir, source, ok: errors.length === 0, errors };
}

/** actionText: one action as the review prints it (its templates as written). */
export function actionText(a: ScheduleAction): string {
  switch (a.verb) {
    case 'file': {
      let t = `file ${JSON.stringify(a.goal)}`;
      if (a.bundle !== '') t += ` on ${a.bundle}${a.ready ? ' (ready)' : ''}`;
      if (a.priority !== 'normal') t += ` priority ${a.priority}`;
      for (const r of a.relations) t += ` ${r.kind} ${r.from}`;
      return t;
    }
    case 'submit':
      return `submit ${a.wi}`;
    case 'comment':
      return `comment on ${a.wi}: ${JSON.stringify(a.body)}`;
    case 'msg':
      return `message ${a.to}: ${JSON.stringify(a.body)}`;
  }
}

/** One script of a schedule: its path and sha256 hex. */
export interface ScheduleScript {
  path: string;
  sha256: string;
}

/** What a host runs for a schedule: the trigger, the lock, the check, the actions, the limits and the scripts. */
export interface ScheduleReview {
  trigger: string;
  lock: boolean;
  check: string;
  check_timeout_s: number;
  builtin: string;
  actions: string[];
  idempotency_key: string;
  limits: string;
  scripts: ScheduleScript[];
}

export const ScheduleReviewT: GoType<ScheduleReview> = go.struct<ScheduleReview>('cli.scheduleReview', () => [
  go.field('trigger', S), go.field('lock', go.bool), go.field('check', S), go.field('check_timeout_s', go.int), go.field('builtin', S, 'omitempty'),
  go.field('actions', go.slice(S)), go.field('idempotency_key', S), go.field('limits', S),
  go.field('scripts', go.slice(go.struct<ScheduleScript>('cli.scheduleScript', () => [go.field('path', S), go.field('sha256', S)]))),
]);

export function scheduleReview(s: Schedule, files: readonly WorkflowArchiveFile[]): ScheduleReview {
  return {
    trigger: s.cron !== '' ? `cron ${s.cron} (UTC)` : `every ${s.everyMs / 1000}s`,
    lock: s.lock, check: s.checkRun, check_timeout_s: s.checkTimeoutMs / 1000, builtin: s.builtin,
    actions: s.actions.map(actionText), idempotency_key: s.idempotencyKey,
    limits: s.builtin !== '' ? '' : `per run ${s.perRun}, per day ${s.perDay}, open ${s.open === 0 ? 'unbounded' : s.open}`,
    scripts: files.filter((f) => f.path.startsWith('scripts/')).map((f) => ({ path: f.path, sha256: createHash('sha256').update(f.bytes).digest('hex') })),
  };
}

/** reviewLines: the review as a person reads it, one line each, indented. */
export function reviewLines(r: ScheduleReview): string {
  let b = `  trigger: ${r.trigger}${r.lock ? ' · under the schedule\'s AIHub lock' : ''}\n`;
  if (r.builtin !== '') return b + `  runs the built-in handler ${r.builtin}\n`;
  b += `  check (runs on this host, ${r.check_timeout_s}s at most): ${r.check}\n`;
  for (const a of r.actions) b += `  action: ${a}\n`;
  b += `  idempotency key: ${r.idempotency_key}\n  limits: ${r.limits}\n`;
  for (const s of r.scripts) b += `  script ${s.path} sha256 ${s.sha256}\n`;
  return b;
}

function dirFiles(dir: string): WorkflowArchiveFile[] {
  return scheduleFiles(dir).map((p) => ({ path: p, bytes: readFileSync(join(dir, p)) }));
}

function loadErrors(errors: readonly ContractError[]): string {
  return errors.slice(0, 3).map(contractErrorText).join('; ') + (errors.length > 3 ? ` (and ${errors.length - 3} more)` : '');
}

// ---- publish ------------------------------------------------------------------------

export interface SchedulePublishInput {
  dir: string;
  base?: number;
  derivedFrom?: string | null;
  scope?: 'global' | 'project';
  project?: string;
}

export interface SchedulePublishPlan {
  kind: string;
  name: string;
  dir: string;
  base: number;
  version: number;
  exists: boolean;
  latest: number;
  scope: string;
  project: string;
  content_hash: string;
  files: number;
  derived_from: string | null;
  review: ScheduleReview | null;
  errors: ContractError[];
  diff: FileDiff[];
  blockers: string[];
}

export async function schedulePublishPlan(cli: CliContext, input: SchedulePublishInput): Promise<{ plan: SchedulePublishPlan; archive: Buffer }> {
  const dir = goAbs(cli.cwd, input.dir);
  if (!isDir(dir)) throw new Error(`workflows publish: ${input.dir} is not a schedule directory`);
  const base = input.base ?? 0;
  const scopeProblem = publishScopeProblem(base, input.scope, input.project ?? '');
  if (scopeProblem !== null) throw new Error(`workflows publish: ${scopeProblem}`);
  const blockers: string[] = [];
  const { schedule, errors } = loadSchedule(dir);
  const name = schedule?.name || dir.split('/').pop() || '';
  if (errors.length > 0) blockers.push(`the schedule does not load: ${loadErrors(errors)}`);
  if (!WORKFLOW_NAME_RE.test(name)) blockers.push(`${JSON.stringify(name)} is not a workflow name (^[a-z][a-z0-9-]{0,39}$)`);
  const { root } = await hostLanes(cli, 'workflows publish');
  if (builtinSchedule(root, name)) blockers.push(`${name} is the name of a built-in schedule this host ships — rename the schedule (its directory and schedule.yaml name)`);
  const files = dirFiles(dir);
  const bad = checkWorkflowFiles(files, 'schedule');
  if (bad !== null) blockers.push(`the files are no version: ${bad}`);
  const archive = bad === null ? encodeWorkflowArchive(files) : Buffer.alloc(0);
  const contentHash = bad === null ? workflowArchiveHash(archive) : '';
  const derived = input.derivedFrom ?? null;
  if (derived !== null) {
    const p = derivedFromProblem(derived);
    if (p !== null) blockers.push(p);
    else if (base !== 0) blockers.push('a derivation record goes with a new workflow only (no --base)');
  }
  const hub = await hubFor(cli);
  await onRegistry(hub, hub.scheduleCatalog());
  let wf: api.Workflow | null = null;
  try {
    wf = await onRegistry(hub, hub.getWorkflow(name));
  } catch (e) {
    if (!notFound(e)) throw e;
  }
  const latest = wf?.latest_version ?? 0;
  let before = new Map<string, string>();
  if (wf !== null) {
    if (wf.kind !== 'schedule') blockers.push(`${name} is a published ${wf.kind || 'lane'}: a schedule publishes under another name`);
    else if (wf.status === WorkflowDeleted) blockers.push(`${name} was deleted by its publisher: its name is never reused — clone it under a new name`);
    else if (base === 0) blockers.push(`${name} is already published (newest v${latest}): a new version names the version it was reviewed against, --base v${latest}`);
    else if (base !== latest) blockers.push(`--base v${base} is not the newest version of ${name} (v${latest}): publish with --base v${latest}`);
    if (wf.kind === 'schedule') {
      if ((wf.versions ?? []).some((v) => v.content_hash === contentHash)) blockers.push(`the content equals a published version of ${name}: nothing to publish`);
      before = textMap((await readPublicVersion(hub, { name, version: latest }, wf)).files);
    }
  } else if (base !== 0) {
    blockers.push(`${name} is not published yet: its first version takes no --base`);
  }
  const plan: SchedulePublishPlan = {
    kind: 'schedule', name, dir, base, version: latest + 1, exists: wf !== null, latest,
    scope: wf ? wf.scope : input.scope ?? '', project: wf ? wf.project || wf.project_id || '' : input.project ?? '',
    content_hash: contentHash, files: files.length, derived_from: derived,
    review: schedule === null ? null : scheduleReview(schedule, files), errors, diff: diffFiles(before, textMap(files)), blockers,
  };
  return { plan, archive };
}

export async function schedulePublish(cli: CliContext, input: SchedulePublishInput, dryRun: boolean): Promise<{ plan: SchedulePublishPlan; published: api.WorkflowVersion | null }> {
  const { plan, archive } = await schedulePublishPlan(cli, input);
  if (plan.blockers.length > 0 || dryRun) return { plan, published: null };
  const hub = await hubFor(cli);
  const req: api.WorkflowPublishRequest = {
    base: plan.base, kind: plan.base === 0 ? 'schedule' : undefined, contract: ScheduleContract, content_hash: plan.content_hash, archive,
    ...(input.scope !== undefined ? { scope: input.scope } : {}),
    ...(input.project ? { project: input.project } : {}),
    ...(plan.derived_from !== null ? { derived_from: plan.derived_from } : {}),
  } as api.WorkflowPublishRequest;
  try {
    return { plan, published: await onRegistry(hub, hub.publishWorkflow(plan.name, req)) };
  } catch (e) {
    const reason = reasonOf(e);
    if (reason === ReasonWorkflowBaseStale) throw withHint(e, 'another version landed since the review: run the publish again');
    if (reason === ReasonWorkflowNameTaken) throw withHint(e, 'the name is taken (a deleted workflow\'s too): rename the schedule');
    if (asPfError(e)?.code === 'AUTH-403') throw withHint(e, 'a schedule is published with a human user\'s unscoped key; a new version by its original publisher only');
    throw e;
  }
}

export function schedulePublishText(plan: SchedulePublishPlan, published: api.WorkflowVersion | null, dryRun: boolean): string {
  let b = plan.exists ? `publish schedule ${refText(plan.name, plan.version)} over v${plan.base} from ${plan.dir}\n`
    : `publish schedule ${refText(plan.name, plan.version)} (a new public schedule) from ${plan.dir}\n`;
  b += `  content ${plan.content_hash || '-'} · ${plan.files} file(s) · schedule contract ${ScheduleContract}\n`;
  if (plan.scope === WorkflowScopeProject) b += `  scope: project ${plan.project}${plan.exists ? '' : ' — installed there with v1 (each host confirms it before it runs it)'}\n`;
  else if (plan.scope === WorkflowScopeGlobal) b += '  scope: global — every key sees it\n';
  if (plan.derived_from !== null) b += `  derived from ${plan.derived_from}\n`;
  if (plan.review !== null) b += reviewLines(plan.review);
  for (const e of plan.errors) b += `  error   ${contractErrorText(e)}\n`;
  for (const d of plan.diff) b += `  ${d.status.padEnd(8)} ${d.path} +${d.added} −${d.removed}\n`;
  for (const r of plan.blockers) b += `blocked: ${r}\n`;
  if (published !== null) b += `published ${refText(published.name, published.version)} (${published.content_hash})\n`;
  else if (plan.blockers.length === 0 && dryRun) b += 'dry run: nothing published\n';
  return b;
}

export const SchedulePublishDocT = go.struct<{ plan: SchedulePublishPlan; published: api.WorkflowVersion | null }>('cli.schedulePublishDoc', () => [
  go.field('plan', go.struct<SchedulePublishPlan>('cli.schedulePublishPlan', () => [
    go.field('kind', S), go.field('name', S), go.field('dir', S), go.field('base', go.int), go.field('version', go.int), go.field('exists', go.bool),
    go.field('latest', go.int), go.field('scope', S), go.field('project', S), go.field('content_hash', S), go.field('files', go.int),
    go.field('derived_from', go.ptr(S)), go.field('review', go.ptr(ScheduleReviewT)), go.field('errors', go.slice(ContractErrorType)),
    go.field('diff', go.slice(FileDiffT)), go.field('blockers', go.slice(S)),
  ])),
  go.field('published', go.ptr(api.WorkflowVersion)),
]);

// ---- clone ----------------------------------------------------------------------------

export interface ScheduleCloneResult {
  kind: string;
  name: string;
  dir: string;
  source: string;
  derived_from: string;
  files: number;
  publish: string;
}

export const ScheduleCloneResultT: GoType<ScheduleCloneResult> = go.struct<ScheduleCloneResult>('cli.scheduleCloneResult', () => [
  go.field('kind', S), go.field('name', S), go.field('dir', S), go.field('source', S), go.field('derived_from', S), go.field('files', go.int), go.field('publish', S),
]);

function renamedSchedule(files: readonly WorkflowArchiveFile[], name: string): WorkflowArchiveFile[] {
  return files.map((f) => (f.path === 'schedule.yaml' ? { path: f.path, bytes: Buffer.from(textOf(f.bytes).replace(/^name:[ \t]*\S.*$/m, `name: ${name}`), 'utf8') } : f));
}

/**
 * scheduleClone: a built-in schedule of this host (one that declares check and actions: a built-in handler is the
 * station's code, nothing to edit) or a public schedule version, written as <out>/<as>/ — staged under a `_` directory
 * and renamed into place — with its name changed. Nothing reaches AIHub; the publish it prints creates the name.
 */
export async function scheduleClone(cli: CliContext, input: { source: VersionRef; as: string; out: string }): Promise<ScheduleCloneResult> {
  const as = input.as;
  if (!WORKFLOW_NAME_RE.test(as)) throw new Error(`workflows clone: --as ${JSON.stringify(as)} is not a workflow name (^[a-z][a-z0-9-]{0,39}$)`);
  const { root, release } = await hostLanes(cli, 'workflows clone');
  if (builtinSchedule(root, as)) throw new Error(`workflows clone: ${as} is the name of a built-in schedule this host ships — choose another name`);
  const hub = await hubFor(cli);
  try {
    const taken = await onRegistry(hub, hub.getWorkflow(as));
    throw new Error(`workflows clone: ${as} is already a public ${taken.kind || 'lane'} (${taken.status}) — a name is never reused; choose another`);
  } catch (e) {
    if (!notFound(e)) throw e;
  }
  let files: WorkflowArchiveFile[];
  let source: string;
  let derived: string;
  if (input.source.version === null && builtinSchedule(root, input.source.name)) {
    const dir = join(root, BuiltinSchedulesDir, input.source.name);
    const { schedule } = loadSchedule(dir, { builtin: true });
    if (schedule === null || schedule.builtin !== '') {
      throw new Error(`workflows clone: the built-in schedule ${input.source.name} runs the station's own handler — there is no check or action to clone; write a schedule of your own`);
    }
    files = dirFiles(dir);
    const hash = workflowArchiveHash(encodeWorkflowArchive(files));
    source = `the built-in schedule ${input.source.name}`;
    derived = `builtin:${input.source.name}@${release || 'dev'}#${hash}`;
  } else {
    const pv = await readPublicVersion(hub, input.source);
    if (pv.workflow.kind !== 'schedule') throw new Error(`workflows clone: ${input.source.name} is a ${pv.workflow.kind || 'lane'}, not a schedule`);
    files = pv.files;
    source = refText(input.source.name, pv.version.version);
    derived = source;
  }
  const out = goAbs(cli.cwd, input.out);
  const target = join(out, as);
  if (existsSync(target)) throw new Error(`workflows clone: ${target} already exists`);
  const renamed = renamedSchedule(files, as);
  mkdirSync(out, { recursive: true });
  const stage = join(out, `_pf-clone-${randomBytes(6).toString('hex')}`);
  try {
    const dir = join(stage, as);
    mkdirSync(dir, { recursive: true });
    writeFiles(dir, renamed);
    const { errors } = loadSchedule(dir);
    if (errors.length > 0) throw new Error(`workflows clone: ${source} does not load as a schedule of yours (${loadErrors(errors)})`);
    renameSync(dir, target);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return { kind: 'schedule', name: as, dir: target, source, derived_from: derived, files: renamed.length, publish: `pf workflows publish ${target} --derived-from ${derived}` };
}

// ---- install --------------------------------------------------------------------------

export interface ScheduleInstallPlan {
  kind: string;
  project: string;
  name: string;
  version: number;
  content_hash: string;
  latest: number;
  from: number;
  review: ScheduleReview | null;
  blockers: string[];
}

export const ScheduleInstallDocT = go.struct<{ plan: ScheduleInstallPlan; result: api.WorkflowInstallResult | null; confirmed: boolean }>('cli.scheduleInstallDoc', () => [
  go.field('plan', go.struct<ScheduleInstallPlan>('cli.scheduleInstallPlan', () => [
    go.field('kind', S), go.field('project', S), go.field('name', S), go.field('version', go.int), go.field('content_hash', S), go.field('latest', go.int),
    go.field('from', go.int), go.field('review', go.ptr(ScheduleReviewT)), go.field('blockers', go.slice(S)),
  ])),
  go.field('result', go.ptr(api.WorkflowInstallResult)),
  go.field('confirmed', go.bool),
]);

/**
 * scheduleInstall: the version fetched and judged here (this host's loader must read it), its review printed, and —
 * confirmed (yes) and not a dry run — the project's install written, then this host's confirmation of its hash.
 */
export async function scheduleInstall(cli: CliContext, input: { project: string; ref: VersionRef; workflow: api.Workflow; yes: boolean; dryRun: boolean }): Promise<{ plan: ScheduleInstallPlan; result: api.WorkflowInstallResult | null; confirmed: boolean }> {
  const hub = await hubFor(cli, input.project);
  await onRegistry(hub, hub.scheduleCatalog());
  const pv = await readPublicVersion(hub, input.ref, input.workflow);
  const blockers: string[] = [];
  if (input.workflow.status === WorkflowDeleted) blockers.push(`${input.ref.name} is deleted: it takes no new install`);
  const loaded = await withStaged(input.ref.name, pv.files, (dir) => loadSchedule(dir));
  if (loaded.errors.length > 0) blockers.push(`this host's schedule loader cannot read ${refText(input.ref.name, pv.version.version)} (${loadErrors(loaded.errors)}): it would not run here`);
  let from = 0;
  try {
    from = ((await onRegistry(hub, hub.projectSchedules(input.project))).installs ?? []).find((i) => i.name === input.ref.name)?.version ?? 0;
  } catch (e) {
    if (!notFound(e)) throw e;
  }
  if (!input.yes && blockers.length === 0) blockers.push('its check runs commands on the hosts that serve the project: review the commands above and confirm with --yes');
  const plan: ScheduleInstallPlan = {
    kind: 'schedule', project: input.project, name: input.ref.name, version: pv.version.version, content_hash: pv.version.content_hash,
    latest: input.workflow.latest_version, from, review: loaded.schedule === null ? null : scheduleReview(loaded.schedule, pv.files), blockers,
  };
  if (blockers.length > 0 || input.dryRun) return { plan, result: null, confirmed: false };
  const result = await onRegistry(hub, hub.installWorkflow(input.project, input.ref.name, { version: plan.version }));
  let confirmed = true;
  try {
    await confirmSchedule(dataDir(userHomeDir(cli.env), cli.env), { hash: plan.content_hash, name: plan.name, source: refText(plan.name, plan.version), by: cli.cfg?.userID ?? '' });
  } catch (e) {
    confirmed = false;
    cli.stderr.write(`note: this host did not record its confirmation of ${refText(plan.name, plan.version)} (${errorText(e)}); confirm it with pf ops schedules enable ${plan.name}\n`);
  }
  return { plan, result, confirmed };
}

export function scheduleInstallText(plan: ScheduleInstallPlan, result: api.WorkflowInstallResult | null, confirmed: boolean, dryRun: boolean): string {
  const at = refText(plan.name, plan.version);
  let b = plan.from === 0 ? `install schedule ${at} in project ${plan.project}\n`
    : plan.from === plan.version ? `install schedule ${at} in project ${plan.project} (already installed)\n`
    : `${plan.from < plan.version ? 'upgrade' : 'move'} schedule ${plan.name} in project ${plan.project}: v${plan.from} → v${plan.version}\n`;
  if (plan.latest > plan.version) b += `  a newer version exists: v${plan.latest}\n`;
  if (plan.review !== null) b += reviewLines(plan.review);
  for (const r of plan.blockers) b += `blocked: ${r}\n`;
  if (result !== null) {
    b += `installed ${refText(result.install.name, result.install.version)} in project ${plan.project}\n`;
    b += confirmed ? 'this host runs it; every other host of the project runs it once its operator confirms it (pf ops schedules enable)\n' : '';
  } else if (plan.blockers.length === 0 && dryRun) b += 'dry run: nothing installed\n';
  return b;
}
