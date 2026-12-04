// create.ts — `pf file create` (polyforge#286 dev.29 C1; Go:
// internal/polyforge/cli/verbs_aihub.go:189-650: requiredProjectFlagError,
// unboundProjectRequired, inferProjectFromCwd, inferAcrossCells,
// checkPlacementProject, fileCreate, scheduleAnalysisNotice, laneOfCreate,
// warnAcceptanceCarrier, attrsFromFlags; config_workspace.go
// workspaceCandidateScope and config_workflows.go readDaemonFacts for the
// workflows dir).
//
// The order of the local checks and of the requests is Go's: the Cell is
// resolved where Go first asks for it (inference, then the placement
// check), the station's workflows dir is read (GET /status, Host face) once
// for the acceptance-carrier advisory and once more for the analysis
// decision, the create goes through the routed Cell, and the analysis
// notice rides stderr in both modes.

import type { CreateWorkItemRequest } from '@polyforge/pf-core/aihub';
import { CreateWorkItemRequest as CreateWorkItemRequestType } from '@polyforge/pf-core/aihub';
import { bundles, candidates, HostFileName, UnmappedError, type CwdCandidate, type Plan } from '@polyforge/pf-core/config';
import { cli as clic, decode, go, GoRawJSON, marshal, type GoType } from '@polyforge/pf-core/contract';
import { WrappedError } from '@polyforge/pf-core/errors';
import { hasAnalysis, LaneSet, requiresAcceptance, type Lane } from '@polyforge/pf-core/workflow';
import type { CliContext } from '../../kernel/context.ts';
import { KVList, OptString, parseCommandArgs, StringList, goQuote } from '../../kernel/flag.ts';
import { goTrimSpace } from '../../kernel/gostd.ts';
import type { OpContext, RawJSON } from '../../kernel/op.ts';
import { finishAs } from '../../render/index.ts';
import { callEngine } from '../../transport/index.ts';
import { goList, readStdin, readValueOrStdin, subFlags } from './input.ts';
import { analysisEnqueue, fileCreate } from './ops.ts';
import { renderWIDetail } from './render.ts';

/** The #113 required-flag error (the default Cell's shape: the Host file). */
export const requiredProjectFlagError =
  'file create: --project is required — there is no default project (polyforge#113); workspaces and their projects are declared in [workspace."<path>"] sections of cli.toml (`pf doctor` checks the mapping)';

/** Go requiredProjectFlagErrorIn: the #113 error naming the routed Cell's mapping file. */
export function requiredProjectFlagErrorIn(file: string): string {
  return file === HostFileName ? requiredProjectFlagError : requiredProjectFlagError.replace('sections of cli.toml', 'sections of ' + file);
}

/** Go unboundProjectRequired: a project-taking verb without --project on an unbound Cell (nothing is sent). */
export function unboundProjectRequired(verb: string, file: string): Error {
  return new Error(`${verb}: --project is required — this Cell is unbound (no [workspace] mapping is configured in ${file}), so no project is implied: pass --project P (AIHub decides whether you may use it), or bind a workspace with \`pf config set '[workspace."<path>"]' projects=...\``);
}

/**
 * The placement rule over one Cell's mapping (Go checkPlacementProject's
 * judgement, pure): a bound Cell refuses a project it does not map — the
 * typed UnmappedError naming that Cell's file, and the projects it does
 * map; an unbound Cell (no mapping) passes any project to AIHub. null =
 * the project may be placed.
 */
export function placementError(plan: Plan, file: string, verb: string, project: string): Error | null {
  if (plan.isEmpty()) return null;
  try {
    plan.workspaceFor(project);
    return null;
  } catch (e) {
    if (!(e instanceof UnmappedError)) throw e;
    const ue = new UnmappedError(e.project, file);
    return new Error(`${verb}: ${ue.message}; mapped here: ${plan.projects().join(', ')}`, { cause: ue });
  }
}

/** Go checkPlacementProject: binds the project (it tells a shared directory's Cells apart), then the routed Cell's placement rule. */
export async function checkPlacementProject(cli: CliContext, verb: string, project: string): Promise<void> {
  cli.bindProject(project);
  let routed: { plan: Plan; file: string };
  try {
    routed = await cli.routedCellMapping();
  } catch (e) {
    throw new WrappedError(`${verb}: `, e);
  }
  const err = placementError(routed.plan, routed.file, verb, project);
  if (err !== null) throw err;
}

/** Go inferAcrossCells: the one project several Cells map in the directory, or the required-flag error naming each with its Cell. */
function inferAcrossCells(cwd: string, cands: readonly CwdCandidate[]): string {
  const pairs: string[] = [];
  let project = '';
  for (const c of cands) {
    for (const p of c.projects) {
      pairs.push(`${p} (Cell ${c.profile})`);
      project = p;
    }
  }
  if (pairs.length === 1) return project;
  throw new Error(`file create: --project is required — the working directory ${cwd} is a workspace of ${cands.length} Cells mapping ${pairs.length} project(s) there (${pairs.join(', ')}); pass --project explicitly, it names the Cell too (no default is invented)`);
}

/**
 * Go inferProjectFromCwd: the cwd resolved against the routed Cell's
 * mapping by containment — exactly one containing workspace mapping exactly
 * one project answers; anything else asks for --project (never an ambient
 * pick). A directory several Cells map infers over the union of their
 * projects there.
 */
export async function inferProjectFromCwd(cli: CliContext): Promise<string> {
  const cwd = cli.cwd;
  if (cli.step === '' && cli.task === '' && !cli.explicitProfile()) {
    let idx: Awaited<ReturnType<CliContext['hostIndex']>> | null = null;
    try {
      idx = await cli.hostIndex();
    } catch {
      idx = null;
    }
    if (idx !== null && cwd !== '') {
      const cands = candidates(idx, cwd);
      if (cands.length > 1) return inferAcrossCells(cwd, cands);
    }
  }
  let routed: { plan: Plan; file: string };
  try {
    routed = await cli.routedCellMapping();
  } catch (e) {
    throw new WrappedError('file create: ', e);
  }
  const { plan, file } = routed;
  if (plan.isEmpty()) throw unboundProjectRequired('file create', file);
  if (cwd === '') throw new Error(requiredProjectFlagErrorIn(file));
  const containing = plan.workspaces().filter((ws) => cwd === ws || cwd.startsWith(ws + '/'));
  if (containing.length === 0) throw new Error(requiredProjectFlagErrorIn(file));
  if (containing.length > 1) {
    throw new Error(`file create: --project is required — the working directory is inside more than one mapped workspace (${containing.join(', ')}); pass --project explicitly (placement stays unambiguous, polyforge#113)`);
  }
  const projects = plan.projectsOf(containing[0]!) ?? [];
  if (projects.length !== 1) {
    throw new Error(`file create: --project is required — workspace ${containing[0]} maps ${projects.length} projects (${projects.join(', ')}); pass --project explicitly (no default is invented)`);
  }
  return projects[0]!;
}

/** A plain-object key set that keeps "__proto__" an own key (Go's map). */
function setKey(o: Record<string, unknown>, k: string, v: unknown): void {
  if (k === '__proto__') Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
  else o[k] = v;
}

/** Go parseAttrValue: the JSON value when the text parses, else the text as a string. */
function parseAttrValue(v: string): unknown {
  try {
    return decode(go.any, v);
  } catch {
    return v;
  }
}

function sameSegments(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((s, i) => s === b[i]);
}

/** Go pathOverlaps: one path a strict segment-prefix of the other. */
function overlaps(a: readonly string[], b: readonly string[]): boolean {
  const n = Math.min(a.length, b.length);
  if (n === a.length && n === b.length) return false;
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Go attrsFromFlags (polyforge#174): one attrs object from --attr flags. A
 * dotted key nests as the path it names (split.origin=X stores
 * {"split":{"origin":"X"}}); paths sharing a prefix merge; a path assigned
 * twice, a path beside its sub-path (an object value included), or an
 * empty segment refuse the whole create — decided on the declared paths
 * alone, before anything is built.
 */
export function attrsFromFlags(attrs: readonly { key: string; value: string }[]): Record<string, unknown> {
  const segsOf = attrs.map((kv) => {
    const segs = kv.key.split('.');
    for (const seg of segs) if (seg === '') throw new Error(`--attr ${kv.key}: ${goQuote(kv.key)} is not an attrs path (empty segment)`);
    return segs;
  });
  for (let i = 0; i < segsOf.length; i++) {
    for (let j = i + 1; j < segsOf.length; j++) {
      if (sameSegments(segsOf[i]!, segsOf[j]!)) throw new Error(`--attr ${attrs[i]!.key}: the path ${goQuote(attrs[i]!.key)} is assigned twice`);
      if (overlaps(segsOf[i]!, segsOf[j]!)) {
        throw new Error(`--attr ${attrs[i]!.key}: the path ${goQuote(attrs[i]!.key)} is assigned beside its sub-path ${goQuote(attrs[j]!.key)} — a parent and its sub-path cannot both be assigned`);
      }
    }
  }
  const root: Record<string, unknown> = {};
  attrs.forEach((kv, i) => {
    const v = parseAttrValue(kv.value);
    const segs = segsOf[i]!;
    let cur = root;
    segs.forEach((seg, k) => {
      if (k === segs.length - 1) {
        setKey(cur, seg, v);
        return;
      }
      const have = Object.hasOwn(cur, seg) ? cur[seg] : undefined;
      let next: Record<string, unknown>;
      if (typeof have === 'object' && have !== null && !Array.isArray(have)) next = have as Record<string, unknown>;
      else {
        next = {};
        setKey(cur, seg, next);
      }
      cur = next;
    });
  });
  return root;
}

const StatusFacts: GoType<{ workflows_dir?: string }> = go.struct('cli.statusFacts', () => [go.field('workflows_dir', go.string)]);

/**
 * Go workspaceCandidateScope/readDaemonFacts: the station's installed
 * workflows dir (GET /status on the Host socket, no Cell); null when the
 * station does not answer or names none.
 */
export async function stationWorkflowsDir(cli: CliContext): Promise<string | null> {
  let out: Buffer;
  try {
    out = await callEngine(cli.engineFor('', cli.hostSocket()), 'GET', '/status');
  } catch {
    return null;
  }
  let dir = '';
  try {
    dir = decode(StatusFacts, out.toString('utf8'))?.workflows_dir ?? '';
  } catch {
    dir = '';
  }
  return dir === '' ? null : dir;
}

/**
 * The bundle's lane as file create reads it (Go laneOfCreate's lookup,
 * given the workflows dir and the Cell's mapping): the lane set of the
 * project's workspace over the installed lanes; null on every unreadable
 * shape (unknown or torn bundle, unreadable root).
 */
export function laneFor(workflowsDir: string, plan: Plan, project: string, bundle: string): Lane | null {
  let ws = '';
  try {
    ws = plan.workspaceFor(project);
  } catch {
    ws = '';
  }
  try {
    return bundles(LaneSet.forWorkspace(workflowsDir, ws), bundle).lanes.get(bundle) ?? null;
  } catch {
    return null;
  }
}

/** Go laneOfCreate: the bundle's lane for the advisory and the analysis decision (a fresh station read each time, as Go). */
async function laneOfCreate(cli: CliContext, project: string, bundle: string): Promise<Lane | null> {
  const dir = await stationWorkflowsDir(cli);
  if (dir === null) return null;
  let routed: { plan: Plan; file: string };
  try {
    routed = await cli.routedCellMapping();
  } catch {
    return null;
  }
  return laneFor(dir, routed.plan, project, bundle);
}

/** The acceptance-carrier advisory's line (Go warnAcceptanceCarrier): "" when the lane has no steps or requires no acceptance. */
export function carrierAdvisory(bundle: string, lane: Lane | null): string {
  if (lane === null || lane.steps.length === 0 || !lane.requiresAcceptance()) return '';
  return `file create: bundle steps: ${bundle} = ${lane.steps.map((s) => s.id).join(' -> ')}; every acceptance criterion must name the step that carries it, written as <criterion> — carried by <step id>\n`;
}

/** Go scheduleAnalysisNotice's decision: a fresh execution ticket whose lane requires acceptance and whose body carries no analysis. */
export function analysisWanted(lane: Lane | null, req: CreateWorkItemRequest): boolean {
  return requiresAcceptance(lane) && !hasAnalysis(req.content ?? '');
}

interface AnalysisNote {
  analysis: { state: string; task_id?: string; detail?: string };
}
const AnalysisNote: GoType<AnalysisNote> = go.struct('cli.analysisNote', () => [
  go.field(
    'analysis',
    go.struct('cli.analysisNoteBody', () => [go.field('state', go.string), go.field('task_id', go.string, 'omitempty'), go.field('detail', go.string, 'omitempty')]),
  ),
]);

/** Go scheduleAnalysisNotice: asks the routed Cell's station to schedule the analysis and says on stderr what came of it (warn only). */
async function scheduleAnalysisNotice(cli: CliContext, ctx: OpContext, req: CreateWorkItemRequest, wiID: string): Promise<void> {
  if (wiID === '' || !req.bundle_name) return;
  if (!analysisWanted(await laneOfCreate(cli, req.project ?? '', req.bundle_name), req)) return;
  const r = await analysisEnqueue(ctx, { wiID, project: req.project ?? '' });
  let detail = r.detail;
  switch (r.state) {
    case 'scheduled':
      cli.stderr.write(`file create: 分析已安排：${r.taskID}（daemon 的分析任务；完成后确认，见 \`pf file analysis confirm\`）\n`);
      break;
    case 'queued':
      cli.stderr.write('file create: 分析已排队（任务槽满或执行暂停中），daemon 会在有空位时自动派出\n');
      break;
    case 'not_needed':
      return;
    default:
      if (detail === '') detail = 'the daemon refused';
      cli.stderr.write(`file create: 未安排分析：${detail}\n`);
  }
  if (cli.json) cli.stderr.write(marshal(AnalysisNote, { analysis: { state: r.state, task_id: r.taskID, detail } }) + '\n');
}

/** The create body --stdin reads: CreateWorkItemRequest plus the removed repo_inventory_base (refused, never dropped). */
type StdinCreate = CreateWorkItemRequest & { repo_inventory_base?: unknown };
const StdinCreate: GoType<StdinCreate> = go.struct('cli.stdinCreate', () => [...CreateWorkItemRequestType.fields!(), go.field('repo_inventory_base', go.raw)]);

const IDDoc: GoType<{ id?: string }> = go.struct('cli.idDoc', () => [go.field('id', go.string)]);

/** The created work item's id, decoded from the answer itself (--json runs no human renderer). */
function createdID(raw: RawJSON): string {
  try {
    return decode(IDDoc, raw.toString('utf8'))?.id ?? '';
  } catch {
    return '';
  }
}

/** `pf file create`: the body from flags or --stdin, placed, checked, filed, rendered; then the analysis notice. */
export async function runCreate(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'file create');
  const project = f.string('project', '', 'project name (required; a bound Cell validates it against its [workspace] mapping, an unbound Cell leaves it to aihub)');
  const goal = f.string('goal', '', 'one-line goal (<=500 chars)');
  const content = new OptString();
  const labels = new StringList();
  const priority = f.string('priority', '', 'low|normal|high|urgent');
  const milestone = new OptString();
  const bundle = f.string('bundle', '', 'bundle_name: non-empty makes an execution ticket');
  const parent = f.string('parent', '', 'parent work item id');
  const attrs = new KVList();
  const repos = new StringList();
  const after = new StringList();
  const useStdin = f.bool('stdin', false, 'read the full create-body JSON from stdin');
  f.var(repos, 'repo', 'project repo this work item works in (repeatable; only these are cloned at claim)');
  f.var(after, 'after', 'execution ticket (id or slug) that must WRAP before this one is claimed (repeatable; a blocks edge, written atomically with the create)');
  f.var(content, 'content', "markdown background; '-' reads stdin, '@file' reads a file");
  f.var(labels, 'label', 'label (repeatable)');
  f.var(milestone, 'milestone', 'milestone name');
  f.var(attrs, 'attr', 'business attr path=json-value (repeatable; a dotted path nests — split.origin=X stores {"split":{"origin":"X"}}, the same dot path pf queue\'s --attr filters on)');
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 0) throw new Error(`file create: unexpected arguments ${goList(rest)} (file create takes flags only)`);
  for (const a of after.items) if (goTrimSpace(a) === '') throw new Error('file create: --after needs a work item id or slug');

  let req: CreateWorkItemRequest = {};
  if (useStdin.value) {
    let body: StdinCreate | undefined;
    try {
      body = decode(StdinCreate, readStdin(cli).toString('utf8'));
    } catch (e) {
      throw new WrappedError('stdin JSON: ', e);
    }
    const { repo_inventory_base: base, ...fields } = body ?? {};
    const b = base instanceof GoRawJSON ? goTrimSpace(base.text) : '';
    if (b !== '' && b !== 'null' && b !== '[]') throw new Error("stdin JSON: repo_inventory_base is not supported; omit it (the work machine clones each repo's default branch)");
    req = fields;
  }
  if (project.value !== '') req.project = project.value;
  if (goal.value !== '') req.goal = goal.value;
  if (!req.project) {
    // polyforge#79 inference: a project, the #113 required-flag error, or the ambiguity error — never a silent skip
    req.project = await inferProjectFromCwd(cli);
  }
  await checkPlacementProject(cli, 'file create', req.project);
  if (!req.goal) throw new Error('file create: --goal is required (or use --stdin with a full JSON body)');
  if (content.isSet) req.content = readValueOrStdin(cli, content.val);
  if (labels.items.length > 0) req.labels = [...labels.items];
  if (priority.value !== '') req.priority = priority.value;
  if (milestone.isSet) req.milestone = milestone.val;
  if (bundle.value !== '') req.bundle_name = bundle.value;
  if (parent.value !== '') req.parent_id = parent.value;
  if (repos.items.length > 0) {
    if (req.repo_inventory instanceof GoRawJSON && req.repo_inventory.text.length > 0) {
      throw new Error('file create: --repo cannot be combined with a --stdin body that carries repo_inventory; declare the repos in one place');
    }
    req.repo_inventory = new GoRawJSON(marshal(go.any, repos.items.map((name) => ({ name }))));
  }
  // --after rides the create body: AIHub writes the edges inside the create transaction
  if (after.items.length > 0) req.after = [...(req.after ?? []), ...after.items];
  if (attrs.items.length > 0) req.attrs = attrsFromFlags(attrs.items);

  if (req.bundle_name) {
    const advisory = carrierAdvisory(req.bundle_name, await laneOfCreate(cli, req.project, req.bundle_name));
    if (advisory !== '') cli.stderr.write(advisory);
  }
  const ctx = await cli.opContext();
  const raw = await fileCreate(ctx, { req });
  finishAs(cli, raw, clic.WIView, (wi) => {
    cli.stdout.write('\n');
    renderWIDetail(cli.stdout, wi);
  });
  await scheduleAnalysisNotice(cli, ctx, req, createdID(raw));
}
