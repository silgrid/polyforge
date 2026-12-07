// registry.ts — what the `pf workflows` registry subcommands share, and their plain reads and writes
// (polyforge#286 dev.31 REG-CLI; design inv/dev31/workflow-design.md §5.2, §5.3, §5.8; the wire contract
// internal/common/api/workflows.go). AIHub keeps the public workflows users publish: a global name, immutable
// versions, per-project installs; the built-in lanes never enter it (they ship with the host Bundle). Every
// registry request goes through the routed Cell's AIHub client — the station's /aihub proxy for the CLI, the
// station's own link for the host service, which calls these functions in its process.
//
// Reach: the operator's own pf and the host service only. A step agent never reaches them — `workflows` is a
// management verb the CLI refuses inside a step or a task (kernel/stepctx.ts, DAEMON-403), a step process holds no
// AIHub key, the station's /aihub proxy refuses a step or task token (DAEMON-403) and `pf step hub`'s route
// whitelist carries no registry route.
//
// An AIHub without the registry (an older one, or one whose store lacks the v0.3.1 schema) answers each registry
// route the router's plain-text 404; registryRefusal turns it into one refusal the CLI words in English and the host
// page in Chinese, and tells the two cases apart (owner 12-06: a current AIHub awaiting its database upgrade must not
// read "too old") by probing GET /api/v1/fleet/live, which shipped in the same release as the registry and is
// registered whatever the store: answered — the program is current, its database lacks the schema
// (REGISTRY_NOT_MIGRATED); the router's plain-text 404 too — the program predates the registry (REGISTRY_ABSENT); any
// other failure, a typed CORE-404 or a refused key included — neither is claimed (REGISTRY_UNCONFIRMED).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { summarizeLane, type LaneAccessSummary, type LooserKey } from '@polyforge/harness/access';
import {
  AihubClient, checkWorkflowFiles, decodeWorkflowArchive, registryAbsent, WORKFLOW_NAME_RE, workflowArchiveHash,
  type WorkflowArchiveFile,
} from '@polyforge/pf-core/aihub';
import { dataDir, loadConfig, userHomeDir } from '@polyforge/pf-core/config';
import { api, decode, ERROR_CODES, go, GoRawJSON, type GoType } from '@polyforge/pf-core/contract';
import { asPfError, errorText, PfError } from '@polyforge/pf-core/errors';
import { readFile } from '@polyforge/pf-core/gostd';
import { confirmLaneRelaxations, lanePresent, loadUser, SharedDir, type ContractError, type Lane } from '@polyforge/pf-core/workflow';
import { parseCommandArgs, type CliContext, type FlagSet } from '../../kernel/index.ts';
import { callEngine } from '../../transport/index.ts';
import { emitJSON, laneFiles, onlyFlags } from './common.ts';

/** extra.reason of the refusal an AIHub whose program predates the workflow registry earns. */
export const REGISTRY_ABSENT = 'REGISTRY_ABSENT';
/** extra.reason of the refusal a current AIHub earns whose store lacks the registry's schema (deploy/sql/v0.3.1). */
export const REGISTRY_NOT_MIGRATED = 'REGISTRY_NOT_MIGRATED';
/** extra.reason when the probe could not tell which of the two it is. */
export const REGISTRY_UNCONFIRMED = 'REGISTRY_UNCONFIRMED';

/** The CLI's words for each (the host page words them in Chinese, apps/workstation/service/workflows.ts). */
export const registryAbsentTexts: Readonly<Record<string, string>> = {
  [REGISTRY_ABSENT]: "this AIHub's program predates public workflows (its administrator upgrades it); local lanes and drafts still work in this workspace",
  [REGISTRY_NOT_MIGRATED]: 'this AIHub has not enabled public workflows yet (its database awaits the registry upgrade); local lanes and drafts still work in this workspace',
  [REGISTRY_UNCONFIRMED]: 'this AIHub has no public workflows (its program predates them, or its database awaits the registry upgrade); local lanes and drafts still work in this workspace',
};

/** isRegistryAbsence: reason is one of the three absence reasons. */
export function isRegistryAbsence(reason: string): boolean {
  return Object.hasOwn(registryAbsentTexts, reason);
}

// One probe per AIHub client: a listing's catalog and installs reads fail alike.
const absenceProbes = new WeakMap<AihubClient, Promise<string>>();

/**
 * registryAbsence: which absence a registry route's plain-text 404 from hub is (the fleet/live probe above).
 * Transition code: delete it with core.DB.RegistryPresent (internal/aihub/core/store.go) — in the release after both
 * shared AIHubs passed their acceptance on deploy/sql/v0.3.1 (owner 12-06); a refusal then is REGISTRY_ABSENT alone.
 */
export function registryAbsence(hub: AihubClient): Promise<string> {
  let p = absenceProbes.get(hub);
  if (!p) {
    p = hub.fleetLive({}).then(
      () => REGISTRY_NOT_MIGRATED,
      // only the router's plain-text 404 says the route is missing (registryAbsent); a typed answer — a CORE-404 the AIHub
      // wrote, a refused key — comes from a program that has it
      (e: unknown) => (registryAbsent(e) ? REGISTRY_ABSENT : REGISTRY_UNCONFIRMED),
    );
    absenceProbes.set(hub, p);
  }
  return p;
}

/** registryRefusal: the one refusal for an AIHub that answers a registry route the router's plain-text 404. */
export async function registryRefusal(hub: AihubClient, cause: unknown): Promise<PfError> {
  const reason = await registryAbsence(hub);
  return new PfError('HTTP-404', registryAbsentTexts[reason]!, new GoRawJSON(JSON.stringify({ reason })), { cause });
}

/** onRegistry: p's answer; an AIHub without the registry rejects with registryRefusal, any other failure as it came. */
export async function onRegistry<T>(hub: AihubClient, p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (registryAbsent(e)) throw await registryRefusal(hub, e);
    throw e;
  }
}

/** The registry's statuses, scopes and refusal reasons (api/workflows.go; every code an existing one). */
export const WorkflowDeleted = 'deleted';
export const WorkflowScopeGlobal = 'global';
export const WorkflowScopeProject = 'project';
export const ReasonWorkflowProjectScoped = 'WORKFLOW_PROJECT_SCOPED';
export const ReasonWorkflowBaseStale = 'WORKFLOW_BASE_STALE';
export const ReasonWorkflowNameTaken = 'WORKFLOW_NAME_TAKEN';
export const ReasonWorkflowDeleted = 'WORKFLOW_DELETED';

/** reasonOf: extra.reason of a typed refusal down err's chain ("" when none). */
export function reasonOf(err: unknown): string {
  const pe = asPfError(err);
  if (pe === null || pe.extra === undefined) return '';
  try {
    const v = JSON.parse(pe.extra.text) as { reason?: unknown };
    return typeof v?.reason === 'string' ? v.reason : '';
  } catch {
    return '';
  }
}

/** notFound: err is AIHub's JSON CORE-404 (the registry answers it; an AIHub without one answers HTTP-404). */
export function notFound(err: unknown): boolean {
  return asPfError(err)?.code === ERROR_CODES.ErrCoreNotFound;
}

/** with: a refusal kept typed (code, extra, cause) with a sentence after its detail. */
export function withHint(err: unknown, hint: string): unknown {
  const pe = asPfError(err);
  if (pe === null) return err;
  return new PfError(pe.code, `${pe.detail} — ${hint}`, pe.extra, { cause: err });
}

/**
 * registryCli: the invocation with the Host's cli.toml read, as the data verbs read it. `workflows` is a local verb
 * that loads no config (its reads work without one); a subcommand that talks to AIHub reads it first, so the station
 * socket, the user and the Cell resolve as for every data verb. The host service's calls arrive with it read.
 */
export function registryCli(cli: CliContext): CliContext {
  const cfg = loadConfig(cli.configPath);
  if (cli.flagSocket !== '') cfg.daemonSocket = cli.flagSocket;
  if (cli.flagUser !== '') cfg.userID = cli.flagUser;
  cli.cfg = cfg;
  return cli;
}

/** The routed Cell's AIHub client, the project bound first (a directory several Cells map routes by it). */
export async function hubFor(cli: CliContext, project = ''): Promise<AihubClient> {
  if (project !== '') cli.bindProject(project);
  return cli.aihub();
}

// ---- names and versions ---------------------------------------------------------

/** A workflow named on the command line: name, or name@vN (version null = the newest). */
export interface VersionRef {
  name: string;
  version: number | null;
}

/** parseRef: `<name>` or `<name>@v<N>` (`<name>@<N>` too); a malformed one throws naming the verb. */
export function parseRef(arg: string, verb: string): VersionRef {
  const at = arg.lastIndexOf('@');
  const name = at < 0 ? arg : arg.slice(0, at);
  if (!WORKFLOW_NAME_RE.test(name)) throw new Error(`${verb}: ${JSON.stringify(name)} is not a workflow name (^[a-z][a-z0-9-]{0,39}$)`);
  if (at < 0) return { name, version: null };
  const v = parseVersion(arg.slice(at + 1));
  if (v === null) throw new Error(`${verb}: ${JSON.stringify(arg)} names no version (write <name>@v<N>, N ≥ 1)`);
  return { name, version: v };
}

/** parseVersion: `v<N>` or `<N>`, N ≥ 1 and a safe integer; null otherwise. */
export function parseVersion(s: string): number | null {
  const m = /^v?([1-9][0-9]*)$/.exec(s);
  if (m === null) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : null;
}

/** refText: name@vN. */
export function refText(name: string, version: number): string {
  return `${name}@v${version}`;
}

/** scopeText: a workflow's scope as one phrase ("global", "project P"). */
export function scopeText(w: Pick<api.Workflow, 'scope' | 'project' | 'project_id'>): string {
  return w.scope === WorkflowScopeProject ? `project ${w.project || w.project_id || '?'}` : w.scope || WorkflowScopeGlobal;
}

/** inProject: the project-scoped workflow w belongs to project p (named by its name or its id). */
export function inProject(w: Pick<api.Workflow, 'project' | 'project_id'>, p: string): boolean {
  return p !== '' && (p === w.project || p === w.project_id);
}

/** A clone's derivation record: builtin:<name>@<release>#sha256:<hex> (a built-in lane) or <name>@v<N> (a public version). */
const derivedBuiltinRe = /^builtin:[a-z][a-z0-9-]{0,39}@[^\s@#]+#sha256:[0-9a-f]{64}$/;
const derivedPublicRe = /^[a-z][a-z0-9-]{0,39}@v[1-9][0-9]*$/;

/** derivedFromProblem: why s is no derivation record (null when it is one); AIHub judges whether its source exists. */
export function derivedFromProblem(s: string): string | null {
  if (derivedBuiltinRe.test(s) || derivedPublicRe.test(s)) return null;
  return `${JSON.stringify(s)} is no derivation record (builtin:<name>@<release>#sha256:<hex>, or <name>@v<N>; \`pf workflows clone\` prints it)`;
}

// ---- the host's built-in lanes ---------------------------------------------------

/** The station's built-in lanes root and its release (the Bundle that ships those lanes). */
export interface HostLanes {
  root: string;
  release: string;
}

const StatusLanes: GoType<{ version?: string; workflows_dir?: string }> = go.struct('cli.statusLanes', () => [
  go.field('version', go.string, 'omitempty'),
  go.field('workflows_dir', go.string, 'omitempty'),
]);

/** hostLanes: one GET /status on the Host socket: the workflows dir and the station's version (verb names the refusal's caller). */
export async function hostLanes(cli: CliContext, verb = 'workflows'): Promise<HostLanes> {
  let st: { version?: string; workflows_dir?: string } | null = null;
  try {
    st = decode(StatusLanes, (await callEngine(cli.engineFor('', cli.hostSocket()), 'GET', '/status')).toString('utf8'));
  } catch {
    st = null;
  }
  const root = st?.workflows_dir ?? '';
  if (root === '') throw new Error(`${verb}: no lane set — the station does not answer or names no workflows dir; start the station (the workstation launcher runs it)`);
  return { root, release: st?.version ?? '' };
}

/** builtinName: the host's built-in lanes carry name (a public workflow of that name never runs here). */
export function builtinName(root: string, name: string): boolean {
  return lanePresent(root, name);
}

// ---- files -----------------------------------------------------------------------

/** filesOfDir: a lane directory's own files (lane-relative paths, Go order); a symlink throws (an archive cannot carry one). */
export function filesOfDir(dir: string): WorkflowArchiveFile[] {
  const out: WorkflowArchiveFile[] = [];
  for (const f of laneFiles(dir)) {
    if (f.symlink) throw new Error(`${f.path} is a symlink: a workflow carries its own files only`);
    out.push({ path: f.path, bytes: readFile(join(dir, f.path)) });
  }
  return out;
}

/** textOf: one file as text (a lane's files are Markdown, YAML and Python). */
export function textOf(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('utf8');
}

/** textMap: path → text. */
export function textMap(files: readonly WorkflowArchiveFile[]): Map<string, string> {
  return new Map(files.map((f) => [f.path, textOf(f.bytes)]));
}

/** writeFiles: files under dir (created with their parents). The paths passed checkWorkflowFiles: no `..`, no absolute path. */
export function writeFiles(dir: string, files: readonly WorkflowArchiveFile[]): void {
  for (const f of files) {
    const p = join(dir, f.path);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, f.bytes);
  }
}

/**
 * withStaged: files written as the lane directory <tmp>/<name>/ (the loader binds a lane's name to its directory),
 * fn run over it, the directory removed after — a throw too.
 */
export async function withStaged<T>(name: string, files: readonly WorkflowArchiveFile[], fn: (dir: string) => Promise<T> | T): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'pf-workflow-'));
  try {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFiles(dir, files);
    return await fn(dir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ---- a public version -----------------------------------------------------------

/** One public version as AIHub serves it: the workflow (with every version), the version, its files. */
export interface PublicVersion {
  workflow: api.Workflow;
  version: api.WorkflowVersion;
  files: WorkflowArchiveFile[];
}

/**
 * readPublicVersion: name@vN (the newest for null) — a tombstone's versions included — with its archive fetched by
 * its content hash, the hash re-computed and the files held to the layout and limits before anything reads them
 * (read: the workflow when the caller already read it).
 */
export async function readPublicVersion(hub: AihubClient, ref: VersionRef, read?: api.Workflow): Promise<PublicVersion> {
  const workflow = read ?? (await onRegistry(hub, hub.getWorkflow(ref.name)));
  const want = ref.version ?? workflow.latest_version;
  const version = (workflow.versions ?? []).find((v) => v.version === want);
  if (version === undefined) throw new PfError(ERROR_CODES.ErrCoreNotFound, `workflow ${ref.name} has no version v${want} (its newest is v${workflow.latest_version})`);
  const archive = await onRegistry(hub, hub.workflowArchive(version.content_hash));
  const got = workflowArchiveHash(archive);
  if (got !== version.content_hash) throw new Error(`the archive of ${refText(ref.name, want)} hashes to ${got}, not its content hash ${version.content_hash}`);
  let files: WorkflowArchiveFile[];
  try {
    files = decodeWorkflowArchive(archive);
  } catch (e) {
    throw new Error(`the archive of ${refText(ref.name, want)} is unreadable: ${errorText(e)}`, { cause: e });
  }
  const bad = checkWorkflowFiles(files, workflow.kind === 'schedule' ? 'schedule' : 'lane');
  if (bad !== null) throw new Error(`the archive of ${refText(ref.name, want)} is no ${workflow.kind === 'schedule' ? 'schedule' : 'workflow'}: ${bad}`);
  return { workflow, version, files };
}

// ---- the lane's access summary ------------------------------------------------------

/**
 * laneSummary: the lane's per-step access summary and its looser keys (OD-AM15), through the authorization model's
 * one summarizer. A step's access is the loader's composed one (its own `access`, else `defaults.access`; undefined:
 * the built-in default).
 */
export function laneSummary(lane: Lane): LaneAccessSummary {
  return summarizeLane(lane.steps.map((s) => ({ id: s.id, access: s.access })));
}

/**
 * confirmHere: records on this host that its operator accepts the looser keys of one public version (OD-AM15; pf-core
 * confirmLaneRelaxations, `<data-dir>/lane-confirmations.json`, never AIHub) — an install or a clone confirmed here, so
 * a claim of a work item pinned to that version runs on this host instead of stopping blocked. Nothing for a version
 * that loosens nothing. A record that cannot be written only means a claim here asks again: said on stderr, not thrown.
 */
export async function confirmHere(cli: CliContext, v: { name: string; version: number; hash: string }, looser: readonly LooserKey[]): Promise<void> {
  if (looser.length === 0) return;
  try {
    await confirmLaneRelaxations(dataDir(userHomeDir(cli.env), cli.env), { hash: v.hash, name: v.name, version: v.version, keys: looser, by: cli.cfg?.userID ?? '' });
  } catch (e) {
    cli.stderr.write(`note: this host did not record the confirmation of ${refText(v.name, v.version)} (${errorText(e)}); a claim here asks again\n`);
  }
}

/** looserText: the looser keys as one phrase ("step build network open, …"). */
export function looserText(looser: readonly LooserKey[]): string {
  return looser.map((k) => `step ${k.step} ${k.key} ${k.value}`).join(', ');
}

/**
 * looserRefusal: why a clone or an install of `what` waits for its operator (null: it does not) — access looser than
 * the default is written only when confirmed (OD-AM15).
 */
export function looserRefusal(what: string, looser: readonly LooserKey[], confirmed: boolean): string | null {
  if (looser.length === 0 || confirmed) return null;
  return `${what} is looser than the default access — ${looserText(looser)}; confirm it (--yes)`;
}

/**
 * judgeLane: the lane at dir read the way a claiming host reads a public lane — a user lane over this host's built-in
 * shared tree — and its summary recomputed here (an install and a clone never trust a stored one).
 */
export function judgeLane(dir: string, root: string): { lane: Lane | null; errors: ContractError[]; summary: LaneAccessSummary | null } {
  const { lane, errors } = loadUser(dir, join(root, SharedDir));
  return { lane, errors, summary: lane !== null && errors.length === 0 ? laneSummary(lane) : null };
}

/** contractText: the loader's first defects as one phrase. */
export function contractText(errors: readonly ContractError[]): string {
  const head = errors.slice(0, 3).map((e) => `${e.code} ${e.message}`).join('; ');
  return errors.length > 3 ? `${head}; and ${errors.length - 3} more` : head;
}

// ---- the plain reads and writes (each an entry the host service calls in its process) ---------

/** workflowsCatalog: the public workflows by name, each with its newest version (the tombstones too with includeDeleted). */
export async function workflowsCatalog(cli: CliContext, input: { includeDeleted?: boolean } = {}): Promise<api.WorkflowCatalog> {
  const hub = await hubFor(cli);
  return onRegistry(hub, hub.workflowCatalog(input.includeDeleted ?? false));
}

/** workflowsInstalls: one project's installs (each with its workflow's status and newest version). */
export async function workflowsInstalls(cli: CliContext, input: { project: string }): Promise<api.WorkflowInstallsList> {
  const hub = await hubFor(cli, input.project);
  return onRegistry(hub, hub.projectWorkflows(input.project));
}

/** workflowsUninstall: removes one workflow from a project; answers the removed install. Work items pinned to it keep their pin. */
export async function workflowsUninstall(cli: CliContext, input: { project: string; name: string }): Promise<api.WorkflowInstall> {
  if (!WORKFLOW_NAME_RE.test(input.name)) throw new Error(`workflows uninstall: ${JSON.stringify(input.name)} is not a workflow name`);
  const hub = await hubFor(cli, input.project);
  return onRegistry(hub, hub.uninstallWorkflow(input.project, input.name));
}

/**
 * workflowsDelete: tombstones a public workflow (its publisher or an admin): out of the catalog, no new install, no new
 * pin, its name never reused; every version stays readable and a pinned work item still runs.
 */
export async function workflowsDelete(cli: CliContext, input: { name: string }): Promise<api.Workflow> {
  if (!WORKFLOW_NAME_RE.test(input.name)) throw new Error(`workflows delete: ${JSON.stringify(input.name)} is not a workflow name`);
  const hub = await hubFor(cli);
  try {
    return await onRegistry(hub, hub.deleteWorkflow(input.name));
  } catch (e) {
    if (asPfError(e)?.code === 'AUTH-403') throw withHint(e, 'only its publisher or an admin deletes a workflow (a project workflow also that project\'s maintainer), with an unscoped key');
    throw e;
  }
}

/**
 * workflowsWiden: makes a project workflow global (its original publisher only; owner 12-05): every key sees it and
 * any project may install it. A scope only widens — there is no way back; an already global workflow answers as it is.
 */
export async function workflowsWiden(cli: CliContext, input: { name: string }): Promise<api.Workflow> {
  if (!WORKFLOW_NAME_RE.test(input.name)) throw new Error(`workflows widen: ${JSON.stringify(input.name)} is not a workflow name`);
  const hub = await hubFor(cli);
  try {
    return await onRegistry(hub, hub.widenWorkflow(input.name));
  } catch (e) {
    if (asPfError(e)?.code === 'AUTH-403') throw withHint(e, 'only its original publisher widens a workflow, with an unscoped key');
    throw e;
  }
}

// ---- `pf workflows widen` --------------------------------------------------------------

/** runWorkflowsWiden: `pf workflows widen <name> --yes` (args: what follows `widen`). */
export async function runWorkflowsWiden(cli: CliContext, fs: FlagSet, args: string[]): Promise<void> {
  const pos = parseCommandArgs(fs, args);
  onlyFlags(fs, 'workflows widen', 'yes');
  if (pos.length !== 1) throw new Error(`workflows widen: name one workflow, got ${pos.length} argument(s)`);
  const ref = parseRef(pos[0]!, 'workflows widen');
  if (ref.version !== null) throw new Error('workflows widen: a scope belongs to the workflow, not a version (no @v<N>)');
  if (fs.lookup('yes')!.value.string() !== 'true') {
    throw new Error(`workflows widen: widening ${ref.name} to global lets every key of the AIHub see it and any project install it, and a scope never narrows again; re-run with --yes`);
  }
  registryCli(cli);
  const w = await workflowsWiden(cli, { name: ref.name });
  if (cli.json) emitJSON(cli, api.Workflow, w);
  else cli.stdout.write(`${w.name} is global: every key sees it and any project may install it\n`);
}

// ---- `pf workflows delete` ------------------------------------------------------------

/** runWorkflowsDelete: `pf workflows delete <name> --yes` (args: what follows `delete`). */
export async function runWorkflowsDelete(cli: CliContext, fs: FlagSet, args: string[]): Promise<void> {
  const pos = parseCommandArgs(fs, args);
  onlyFlags(fs, 'workflows delete', 'yes');
  if (pos.length !== 1) throw new Error(`workflows delete: name one workflow, got ${pos.length} argument(s)`);
  const ref = parseRef(pos[0]!, 'workflows delete');
  if (ref.version !== null) throw new Error('workflows delete: a workflow is deleted whole, by its name (no @v<N>): its versions stay readable');
  if (fs.lookup('yes')!.value.string() !== 'true') {
    throw new Error(`workflows delete: deleting ${ref.name} takes it out of the catalog for good — no new install, no new pin, its name never reused (its versions stay readable and pinned work items still run); re-run with --yes`);
  }
  registryCli(cli);
  const w = await workflowsDelete(cli, { name: ref.name });
  if (cli.json) emitJSON(cli, api.Workflow, w);
  else cli.stdout.write(`deleted ${w.name} (its ${w.latest_version} version(s) stay readable; pinned work items still run; the name is never reused)\n`);
}
