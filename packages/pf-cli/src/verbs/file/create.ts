// create.ts — `pf file create` (polyforge#286 dev.29 C1; Go:
// internal/polyforge/cli/verbs_aihub.go:189-650: requiredProjectFlagError,
// inferProjectFromCwd, inferAcrossCells, fileCreate,
// scheduleAnalysisNotice, laneOfCreate, warnAcceptanceCarrier,
// attrsFromFlags; config_workspace.go workspaceCandidateScope; the
// placement rule and the station's facts are src/shared).
//
// The order of the local checks and of the requests is Go's: the Cell is
// resolved where Go first asks for it (inference, then the placement
// check), the station's workflows dir is read (GET /status, Host face) once
// for the acceptance-carrier advisory and once more for the analysis
// decision, the create goes through the routed Cell, and the analysis
// notice rides stderr in both modes.

import type { CreateWorkItemRequest } from '@polyforge/pf-core/aihub';
import { CreateWorkItemRequest as CreateWorkItemRequestType } from '@polyforge/pf-core/aihub';
import { bundles, candidates, HostFileName, type CwdCandidate, type Plan } from '@polyforge/pf-core/config';
import { cli as clic, decode, go, GoRawJSON, marshal, type GoType, wistatus } from '@polyforge/pf-core/contract';
import { WrappedError } from '@polyforge/pf-core/errors';
import { hasAnalysis, LaneSet, requiresAcceptance, SuggestLaneAttr, SuggestLaneValue, type InstalledLane, type Lane } from '@polyforge/pf-core/workflow';
import type { CliContext } from '../../kernel/context.ts';
import { KVList, OptString, parseCommandArgs, StringList, subFlags } from '../../kernel/flag.ts';
import { goList, goQuote, trimSpace } from '@polyforge/pf-core/gostd';
import type { OpContext, RawJSON } from '../../kernel/op.ts';
import { finishAs } from '../../render/index.ts';
import { readStdin, readValueOrStdin } from '../../shared/input.ts';
import { hostLaneCache, installsReader, readHostFacts } from '../../shared/lanes.ts';
import { checkPlacementProject, unboundProjectRequired } from '../../shared/placement.ts';
import { analysisEnqueue, cutoffMilestone, fileCreate, fileToReady } from './ops.ts';
import { isButler } from '../../kernel/stepctx.ts';
import { checkButlerReady } from './butler.ts';
import { renderWIDetail } from './render.ts';

/** The #113 required-flag error (the default Cell's shape: the Host file). */
export const requiredProjectFlagError =
  'file create: --project is required — there is no default project (polyforge#113); workspaces and their projects are declared in [workspace."<path>"] sections of cli.toml (`pf doctor` checks the mapping)';

/** Go requiredProjectFlagErrorIn: the #113 error naming the routed Cell's mapping file. */
export function requiredProjectFlagErrorIn(file: string): string {
  return file === HostFileName ? requiredProjectFlagError : requiredProjectFlagError.replace('sections of cli.toml', 'sections of ' + file);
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

/**
 * Go workspaceCandidateScope: the station's installed workflows dir (its
 * facts read on the Host socket, no Cell); null when the station does not
 * answer or names none.
 */
export async function stationWorkflowsDir(cli: CliContext): Promise<string | null> {
  const f = await readHostFacts(cli);
  return f.reachable && f.workflowsDir !== '' ? f.workflowsDir : null;
}

/**
 * The bundle's lane as file create reads it (Go laneOfCreate's lookup,
 * given the workflows dir and the Cell's mapping): the lane set of the
 * project's workspace over the installed lanes; null on every unreadable
 * shape (unknown or torn bundle, unreadable root).
 */
export function laneFor(workflowsDir: string, plan: Plan, project: string, bundle: string, installed: readonly InstalledLane[] = []): Lane | null {
  let ws = '';
  try {
    ws = plan.workspaceFor(project);
  } catch {
    ws = '';
  }
  try {
    return bundles(LaneSet.forWorkspace(workflowsDir, ws, installed), bundle).lanes.get(bundle) ?? null;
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
  const lane = laneFor(dir, routed.plan, project, bundle);
  if (lane !== null) return lane;
  // a lane neither built-in nor the workspace's: the project's installed public workflows (dev.31 REG-HOST)
  const installed = await installsReader(() => cli.aihub(), hostLaneCache(cli.env), { fetch: true })(project);
  return installed.length === 0 ? null : laneFor(dir, routed.plan, project, bundle, installed);
}

/** The acceptance-carrier advisory's line (Go warnAcceptanceCarrier): "" when the lane has no steps or requires no acceptance. */
export function carrierAdvisory(bundle: string, lane: Lane | null): string {
  if (lane === null || lane.steps.length === 0 || !lane.requiresAcceptance()) return '';
  return `file create: bundle steps: ${bundle} = ${lane.steps.map((s) => s.id).join(' -> ')}; every acceptance criterion must name the step that carries it, written as <criterion> — carried by <step id>\n`;
}

/**
 * Whether a fresh execution ticket goes to the station's preparation: its lane requires acceptance. The station runs
 * an analysis when the body carries none, and decides one the body already carries.
 */
export function analysisWanted(lane: Lane | null, _req: CreateWorkItemRequest): boolean {
  return requiresAcceptance(lane);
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

/**
 * The preparation of a ticket just bound to a lane: on a lane that requires acceptance the routed Cell's station
 * analyzes (or decides) it, and stderr says what came of it; on one that needs none the draft moves to ready (warn
 * only, either way).
 */
export async function scheduleAnalysisNotice(cli: CliContext, ctx: OpContext, req: CreateWorkItemRequest, wiID: string, status: string, verb = 'file create'): Promise<void> {
  const suggest = (req.attrs as Record<string, unknown> | undefined)?.[SuggestLaneAttr] === SuggestLaneValue;
  if (wiID === '' || (!req.bundle_name && !suggest)) return;
  if (req.bundle_name && !analysisWanted(await laneOfCreate(cli, req.project ?? '', req.bundle_name), req)) {
    try {
      await fileToReady(ctx, { ref: wiID, status });
    } catch (err) {
      cli.stderr.write(`${verb}: the work item stays draft — moving it to ready failed (\`pf submit\` still runs it): ${(err as Error).message}\n`);
    }
    return;
  }
  const r = await analysisEnqueue(ctx, { wiID, project: req.project ?? '' });
  let detail = r.detail;
  switch (r.state) {
    case 'scheduled':
      cli.stderr.write(`${verb}: 分析已安排：${r.taskID}（daemon 的分析任务；结束后主机自动判定：就绪，或待人回答）\n`);
      break;
    case 'decided':
      cli.stderr.write(`${verb}: 票里已有分析，主机判定：${decidedText(r.outcome ?? '')}\n`);
      break;
    case 'queued':
      cli.stderr.write(`${verb}: 分析已排队（任务槽满或执行暂停中），daemon 会在有空位时自动派出\n`);
      break;
    case 'not_needed':
      return;
    default:
      if (detail === '') detail = 'the daemon refused';
      cli.stderr.write(`${verb}: 未安排分析：${detail}\n`);
  }
  if (cli.json) cli.stderr.write(marshal(AnalysisNote, { analysis: { state: r.state, task_id: r.taskID, detail } }) + '\n');
}

/** What the station's decision over a ticket's own analysis came to, in words. */
function decidedText(outcome: string): string {
  switch (outcome) {
    case 'ready':
      return '就绪';
    case 'needs_owner':
      return '待人回答（问题见票的评论）';
    case 'plan_review':
      return '先由独立审查代理审方案';
    default:
      return '未判定（票留在草稿；pf file analysis redo 可重新分析）';
  }
}

/** The create body --stdin reads: CreateWorkItemRequest plus the removed repo_inventory_base (refused, never dropped). */
type StdinCreate = CreateWorkItemRequest & { repo_inventory_base?: unknown };
const StdinCreate: GoType<StdinCreate> = go.struct('cli.stdinCreate', () => [...CreateWorkItemRequestType.fields!(), go.field('repo_inventory_base', go.raw)]);

const IDDoc: GoType<{ id?: string; status?: string }> = go.struct('cli.idDoc', () => [go.field('id', go.string), go.field('status', go.string)]);

/** The created work item's id, decoded from the answer itself (--json runs no human renderer). */
function createdID(raw: RawJSON): { id: string; status: string } {
  try {
    const d = decode(IDDoc, raw.toString('utf8'));
    return { id: d?.id ?? '', status: d?.status ?? '' };
  } catch {
    return { id: '', status: '' };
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
  const relations = new StringList();
  const useStdin = f.bool('stdin', false, 'read the full create-body JSON from stdin');
  const suggestLane = f.bool('suggest-lane', false, "no lane yet: the pre-submit analysis suggests one, and a person confirms it (pf file analysis confirm); not with --bundle");
  const afterCutoff = f.bool('after-cutoff', false, "file it into --milestone even past the milestone version's cutoff (else it goes to the next version)");
  const ready = f.bool('ready', false, "the butler only (PF_ACTOR=butler): file it ready on a lane the project's .polyforge/butler.conf lists (default integrate, rehearse), with --idem, from the user's primary host");
  const idem = f.string('idem', '', 'the butler only: an idempotency key — a later create with the key answers the work item it filed');
  f.var(repos, 'repo', 'project repo this work item works in (repeatable; only these are cloned at claim)');
  f.var(after, 'after', 'execution ticket (id or slug) that must be DONE before this one is claimed (repeatable; a blocks edge, written atomically with the create)');
  f.var(relations, 'relation', 'KIND:ID — an edge from work item ID (id or slug) to the new one, written atomically with the create (repeatable; KIND fixes, follows_up, supersedes, related or blocks)');
  f.var(content, 'content', "markdown background; '-' reads stdin, '@file' reads a file");
  f.var(labels, 'label', 'label (repeatable)');
  f.var(milestone, 'milestone', 'milestone name');
  f.var(attrs, 'attr', 'business attr path=json-value (repeatable; a dotted path nests — split.origin=X stores {"split":{"origin":"X"}}, the same dot path pf queue\'s --attr filters on)');
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 0) throw new Error(`file create: unexpected arguments ${goList(rest)} (file create takes flags only)`);
  for (const a of after.items) if (trimSpace(a) === '') throw new Error('file create: --after needs a work item id or slug');
  const rels = relations.items.map((r) => {
    const i = r.indexOf(':');
    const kind = i < 0 ? '' : r.slice(0, i);
    const from = i < 0 ? '' : trimSpace(r.slice(i + 1));
    if (!(wistatus.DependencyKinds as readonly string[]).includes(kind) || from === '') {
      throw new Error(`file create: --relation ${goQuote(r)} is not KIND:ID with KIND one of ${wistatus.DependencyKinds.join(', ')}`);
    }
    return { kind, from };
  });

  let req: CreateWorkItemRequest = {};
  if (useStdin.value) {
    let body: StdinCreate | undefined;
    try {
      body = decode(StdinCreate, readStdin(cli).toString('utf8'));
    } catch (e) {
      throw new WrappedError('stdin JSON: ', e);
    }
    const { repo_inventory_base: base, ...fields } = body ?? {};
    const b = base instanceof GoRawJSON ? trimSpace(base.text) : '';
    if (b !== '' && b !== 'null' && b !== '[]') throw new Error("stdin JSON: repo_inventory_base is not supported; omit it (the work machine clones each repo's default branch)");
    req = fields;
  }
  const butler = isButler(cli.env);
  if ((ready.value || idem.value !== '') && !butler) throw new Error('file create: --ready and --idem are the butler\'s (PF_ACTOR=butler)');
  // the station stamps a create ai unless it says butler: only the butler's pf says so
  if (butler) req.source = wistatus.SourceButler;
  else delete req.source;
  if (idem.value !== '') req.idempotency_key = idem.value;
  if (ready.value) req.status = wistatus.StatusReady;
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
  if (rels.length > 0) req.relations = [...(req.relations ?? []), ...rels];
  if (attrs.items.length > 0) req.attrs = attrsFromFlags(attrs.items);
  if (suggestLane.value) {
    if (req.bundle_name) throw new Error('file create: --suggest-lane leaves the lane to the analysis; it does not go with --bundle');
    req.attrs = { ...(req.attrs ?? {}), [SuggestLaneAttr]: SuggestLaneValue };
  }

  if (req.bundle_name) {
    const advisory = carrierAdvisory(req.bundle_name, await laneOfCreate(cli, req.project, req.bundle_name));
    if (advisory !== '') cli.stderr.write(advisory);
  }
  const ctx = await cli.opContext();
  if (butler && req.status === wistatus.StatusReady) await checkButlerReady(cli, ctx, req.project, req.bundle_name ?? '', req.idempotency_key ?? '');
  if (req.milestone && !afterCutoff.value) {
    const d = await cutoffMilestone(ctx, req.project, req.milestone, req.attrs, false);
    if (d.redirected) {
      cli.stderr.write(`milestone ${req.milestone} closed for new work at ${d.cutoff_at}: filed ${d.milestone ? `into ${d.milestone}` : 'without a milestone'} (--after-cutoff keeps ${req.milestone})\n`);
      req.milestone = d.milestone;
    }
  }
  const raw = await fileCreate(ctx, { req, afterCutoff: true });
  finishAs(cli, raw, clic.WIView, (wi) => {
    cli.stdout.write('\n');
    renderWIDetail(cli.stdout, wi);
  });
  const made = createdID(raw);
  await scheduleAnalysisNotice(cli, ctx, req, made.id, made.status);
}
