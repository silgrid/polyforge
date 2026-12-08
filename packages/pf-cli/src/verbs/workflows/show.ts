// show.ts — `pf workflows show <lane|lane-dir> [--cwd <dir>]` (polyforge#286
// dev.29 C7; Go: internal/polyforge/cli/verbs_workflow_show.go): one lane
// as the one lane loader read it — every lane and step key, where each
// step's definition and skill resolved, every file of the lane directory
// with its sha256, and the effective chains: the host default chain's
// alone (host_effective, polyforge#316) and, with --cwd, each mapped project's
// through the listing's implementation (fillEffective). A lane with
// contract errors still prints (ok false); a lane that cannot be read at
// all is an error. Pi Web renders a lane from it.

import { loadFileConfig, loadWorkspaceYAML, resolveSteps, type Catalog, type WorkspaceConfig } from '@polyforge/pf-core/config';
import { go, type GoType } from '@polyforge/pf-core/contract';
import {
  AcceptanceNone, AcceptanceRequired, ContractErrorType, ContractVersion, Lane, LaneSet, loadLane, loadUser, SharedDir, siblingShared, SourceWorkspace,
  type ContractError, type GoInt,
} from '@polyforge/pf-core/workflow';
import { dirname, join } from 'node:path';
import { parseCommandArgs, type CliContext, type FlagSet } from '../../kernel/index.ts';
import {
  builtinLanesRoot, cwdWorkspace, emitJSON, goAbs, isDir, laneFiles, LaneFileT, loadLaneDir, nonNil, onlyFlags, S, stringFlag, strs, Wrapped,
  type JudgedLane, type LaneFile,
} from './common.ts';
import { bareStep, EffectiveChainT, fillEffective, StepParamT, type EffectiveChain, type StepParam, type WorkflowBundle } from './list.ts';
import { errorText } from '@polyforge/pf-core/errors';
import { hostLanes, hubFor, parseRef, readPublicVersion, registryCli, withStaged, type VersionRef } from './registry.ts';

export interface ShowProof {
  result: string;
  command: string;
}

export interface ShowSkill {
  name: string;
  file: string;
  from: string;
  description: string;
  commands: string[];
}

/** A step's or the defaults' access as show prints it (each key omitted when undeclared; the whole omitted when absent). */
export interface ShowAccess {
  files?: string;
  network?: string;
  deny?: readonly string[];
}

export interface ShowStep {
  id: string;
  index: number;
  gate: boolean;
  on_fail: string;
  waivable: boolean;
  skippable: boolean;
  rewind_only: boolean;
  fixup_only?: boolean;
  human_mergeable: boolean;
  model_candidates: string[];
  budget: { wall_minutes: GoInt; tool_minutes: GoInt };
  resources: { admission: string; locks: string[] };
  hub: { verbs: string[]; attrs: string[]; allowed: string[] };
  wrap_attrs: string[];
  fast_check_proof: ShowProof | null;
  facts_proof: ShowProof | null;
  record_proof?: ShowProof | null;
  params: Map<string, string>;
  vars: Map<string, unknown>;
  definition: { file: string; from: string };
  skill: ShowSkill | null;
  host_effective: EffectiveChain;
  effective: Map<string, EffectiveChain>;
  skip: Map<string, boolean>;
  by: Map<string, string>;
  param_values: Map<string, Map<string, StepParam>>;
  /** the composed access (absent: no layer declares a key) */
  access?: ShowAccess;
}

/** showDoc: `pf workflows show`'s document (every field present; a nullable object is null). */
export interface ShowDoc {
  contract: number;
  workflows_dir: string;
  workspace: string | null;
  projects: string[];
  reason: string;
  name: string;
  dir: string;
  source: string;
  shared: string;
  ok: boolean;
  errors: ContractError[];
  description: string;
  acceptance: string;
  exclusive: boolean;
  max_rewinds: GoInt;
  uncounted_rewinds: { reason_contains: string; max: GoInt } | null;
  landing_lock: { enter: string; exit: string } | null;
  epic: boolean;
  children_branch: string;
  resume_reset: string;
  /** the YAML path of every retired key the lane declares (the capability tier's, polyforge#316): accepted, never read */
  retired_keys: string[] | null;
  /** how a lane of the previous contract was read: the contract it declares and its adapter's notes (null for a current lane) */
  adapted: { from: number; notes: string[] } | null;
  defaults: { model_candidates: string[]; effective: Map<string, EffectiveChain>; access?: ShowAccess };
  steps: ShowStep[];
  files: LaneFile[];
  /** a public version's registry facts (`show <name>@v<N>`); absent for a local lane */
  public?: ShowPublic | null;
}

/** The registry facts of a public version a show reads (its files are listed lane-relative; dir is empty). */
export interface ShowPublic {
  name: string;
  version: number;
  content_hash: string;
  status: string;
  latest_version: number;
  publisher_user_id: string;
  publisher_name: string;
  derived_from: string | null;
  published_at: string;
  built_against: string;
  policy_summary: unknown;
}

const ProofT = go.struct('cli.showProof', () => [go.field('result', S), go.field('command', S)]);
const AccessT = go.struct('cli.showAccess', () => [go.field('files', S, 'omitempty'), go.field('network', S, 'omitempty'), go.field('deny', strs, 'omitempty')]);
const ShowStepT = go.struct('cli.showStep', () => [
  go.field('id', S), go.field('index', go.int), go.field('gate', go.bool), go.field('on_fail', S), go.field('waivable', go.bool),
  go.field('skippable', go.bool), go.field('rewind_only', go.bool), go.field('fixup_only', go.bool, 'omitempty'), go.field('human_mergeable', go.bool),
  go.field('model_candidates', strs),
  go.field('budget', go.struct('cli.showBudget', () => [go.field('wall_minutes', go.int), go.field('tool_minutes', go.int)])),
  go.field('resources', go.struct('cli.showResources', () => [go.field('admission', S), go.field('locks', strs)])),
  go.field('hub', go.struct('cli.showHub', () => [go.field('verbs', strs), go.field('attrs', strs), go.field('allowed', strs)])),
  go.field('wrap_attrs', strs), go.field('fast_check_proof', go.ptr(ProofT)), go.field('facts_proof', go.ptr(ProofT)),
  go.field('record_proof', go.ptr(ProofT), 'omitempty'),
  go.field('params', go.map(S)), go.field('vars', go.map(S)),
  go.field('definition', go.struct('cli.showResolved', () => [go.field('file', S), go.field('from', S)])),
  go.field('skill', go.ptr(go.struct('cli.showSkill', () => [
    go.field('name', S), go.field('file', S), go.field('from', S), go.field('description', S), go.field('commands', strs)]))),
  go.field('host_effective', EffectiveChainT), go.field('effective', go.map(EffectiveChainT)), go.field('skip', go.map(go.bool)),
  go.field('by', go.map(S)), go.field('param_values', go.map(go.map(StepParamT))), go.field('access', go.ptr(AccessT), 'omitempty'),
]);

export const ShowDocT: GoType<ShowDoc> = go.struct<ShowDoc>('cli.showDoc', () => [
  go.field('contract', go.int), go.field('workflows_dir', S), go.field('workspace', go.ptr(S)), go.field('projects', strs),
  go.field('reason', S), go.field('name', S), go.field('dir', S), go.field('source', S), go.field('shared', S), go.field('ok', go.bool),
  go.field('errors', go.slice(ContractErrorType)), go.field('description', S), go.field('acceptance', S), go.field('exclusive', go.bool),
  go.field('max_rewinds', go.int),
  go.field('uncounted_rewinds', go.ptr(go.struct('cli.showUncounted', () => [go.field('reason_contains', S), go.field('max', go.int)]))),
  go.field('landing_lock', go.ptr(go.struct('cli.showInterval', () => [go.field('enter', S), go.field('exit', S)]))),
  go.field('epic', go.bool), go.field('children_branch', S), go.field('resume_reset', S), go.field('retired_keys', strs, 'omitempty'),
  go.field('adapted', go.ptr(go.struct('cli.showAdapted', () => [go.field('from', go.int), go.field('notes', strs)])), 'omitempty'),
  go.field('defaults', go.struct('cli.showDefaults', () => [
    go.field('model_candidates', strs), go.field('effective', go.map(EffectiveChainT)),
    go.field('access', go.ptr(AccessT), 'omitempty'),
  ])),
  go.field('steps', go.slice(ShowStepT)),
  go.field('files', go.slice(LaneFileT)),
  go.field('public', go.ptr(go.struct('cli.showPublic', () => [
    go.field('name', S), go.field('version', go.int), go.field('content_hash', S), go.field('status', S),
    go.field('latest_version', go.int),
    go.field('publisher_user_id', S), go.field('publisher_name', S), go.field('derived_from', go.ptr(S)), go.field('published_at', S),
    go.field('built_against', S), go.field('policy_summary', go.raw),
  ])), 'omitempty'),
]);

/** The lane roots a show resolves through (the CLI: the routed station; the station: its own workflows dir). */
export interface ShowRoots {
  /** builtinLanesRoot: the built-in lanes root (throws its refusal) */
  builtinRoot(): Promise<string>;
  /** loadLaneDir: a lane directory judged like validate judges it */
  loadLaneDir(abs: string): Promise<JudgedLane>;
}

/** WorkflowsShowInput: what a show reads, resolved by its caller. */
export interface WorkflowsShowInput {
  /** a lane name, or a lane directory (absolute or against cwd) */
  lane: string;
  /** the --cwd workspace (null: the built-in lanes alone) and its mapped projects */
  workspace: string | null;
  projects: string[];
  cwd: string;
  roots: ShowRoots;
  /** the Host cli.toml to read the host default chain from ("" = the default location) */
  hostConfigPath: string;
}

/**
 * workflowsShow: the show document of one lane (an op: F1 calls it
 * directly). Throws the refusal for a lane that cannot be read at all.
 */
export async function workflowsShow(input: WorkflowsShowInput): Promise<ShowDoc> {
  const sl = await showLane(input);
  if (sl.lane === null) {
    // the directory is there but its workflow.yaml is missing, empty or no YAML (WFC-110): the lane shows with
    // its defects, no steps and its files, over the shared tree it would fall back on
    let shared = siblingShared(sl.dir);
    if (sl.source === SourceWorkspace) shared = join(await input.roots.builtinRoot(), SharedDir);
    sl.lane = new Lane(sl.dir, shared);
  }
  const doc = fillShow(sl, input.workspace, input.projects);
  try {
    doc.files = laneFiles(sl.dir);
  } catch (e) {
    throw new Wrapped(`the lane ${sl.dir} is unreadable: ${errorText(e)}`, e);
  }
  let catalog: Catalog;
  try {
    catalog = loadFileConfig(input.hostConfigPath).stepTiers;
  } catch (e) {
    // the host default chain is a level of every chain: a Host file that does not load leaves the chains unknown
    doc.reason = errorText(e);
    return doc;
  }
  (resolveSteps(sl.name, sl.lane, null, '', null, catalog) ?? []).forEach((r, i) => {
    doc.steps[i]!.host_effective = { models: nonNil(r.models), from: r.modelsFrom };
  });
  if (doc.workspace !== null && doc.ok && doc.projects.length > 0) {
    let cfg: WorkspaceConfig | null = null;
    try {
      cfg = loadWorkspaceYAML(doc.workspace);
    } catch (e) {
      doc.reason = errorText(e);
      return doc;
    }
    fillShowEffective(doc, sl.name, sl.lane, cfg, catalog);
  }
  return doc;
}

/** laneArgIsDir: a lane name never holds a path separator nor opens with a dot. */
export function laneArgIsDir(arg: string): boolean {
  return arg.includes('/') || arg.startsWith('.');
}

/** showLane: a directory (judged by its path's shape) or a lane name resolved in the lane set of the workspace. */
async function showLane(input: WorkflowsShowInput): Promise<JudgedLane> {
  const arg = input.lane;
  if (laneArgIsDir(arg)) {
    const abs = goAbs(input.cwd, arg);
    if (!isDir(abs)) throw new Error(`${arg} is not a lane directory`);
    return input.roots.loadLaneDir(abs);
  }
  const root = await input.roots.builtinRoot();
  const w = input.workspace ?? '';
  const set = LaneSet.forWorkspace(root, w);
  const r = set.resolve(arg);
  if (!r.ok) {
    let where = 'the built-in lanes ' + root + ' (name a workspace with --cwd for its user lanes)';
    if (w !== '') where = 'the built-in lanes ' + root + ' and the user lanes ' + set.user;
    throw new Error(`lane ${arg} is not in the lane set: ${where} carry no lane of that name (WFC-123)`);
  }
  const { lane, errors } = loadLane(r.dir, r.source, join(root, SharedDir));
  return { name: arg, dir: r.dir, source: r.source, lane, errors, shadowed: false };
}

/** fillShow: the loaded lane rendered (files and chains are added after). */
function fillShow(sl: JudgedLane, workspace: string | null, projects: string[]): ShowDoc {
  const lane = sl.lane!;
  const retired = lane.retiredKeys();
  return {
    contract: ContractVersion, workflows_dir: dirname(lane.shared), workspace, projects: [...projects], reason: '',
    name: sl.name, dir: sl.dir, source: sl.source, shared: lane.shared, ok: sl.errors.length === 0, errors: sl.errors,
    description: lane.description, acceptance: lane.requiresAcceptance() ? AcceptanceRequired : AcceptanceNone,
    exclusive: lane.exclusive, max_rewinds: lane.maxRewinds,
    uncounted_rewinds: lane.uncountedRewinds && { reason_contains: lane.uncountedRewinds.reasonContains, max: lane.uncountedRewinds.max },
    landing_lock: lane.leaseInterval && { enter: lane.leaseInterval.enter, exit: lane.leaseInterval.exit },
    epic: lane.epic, children_branch: lane.childrenBranch, resume_reset: lane.resumeReset, retired_keys: retired.length > 0 ? retired : null,
    adapted: lane.adapted && { from: lane.adapted.from, notes: lane.adapted.notes },
    defaults: { model_candidates: nonNil(lane.defaults?.modelCandidates), effective: new Map(), access: lane.defaults?.access },
    steps: lane.steps.map((_, i) => showStepOf(lane, i)),
    files: [],
  };
}

/** showStepOf: step i of the loaded lane. */
function showStepOf(lane: Lane, i: number): ShowStep {
  const s = lane.steps[i]!;
  const def = lane.definitionFile(s.id);
  let skill: ShowSkill | null = null;
  if (s.skill !== '') {
    const sf = lane.skillFile(s.skill);
    skill = { name: s.skill, file: sf.path, from: sf.from, description: '', commands: [] };
    try {
      const parsed = lane.skill(s.skill);
      skill.description = parsed.description;
      skill.commands = nonNil(parsed.commands);
    } catch {
      // a skill that does not parse shows without its description
    }
  }
  return {
    id: s.id, index: i, gate: s.gate, on_fail: s.onFailTarget, waivable: s.waivable, skippable: s.skippable,
    rewind_only: s.rewindOnly, human_mergeable: s.humanMergeable,
    model_candidates: nonNil(s.modelCandidates),
    budget: { wall_minutes: s.wallMinutes, tool_minutes: s.toolMinutes },
    resources: s.resources ? { admission: s.resources.admission, locks: nonNil(s.resources.locks) } : { admission: '', locks: [] },
    hub: { verbs: nonNil(s.hub), attrs: nonNil(s.hubAttrs), allowed: nonNil(s.hubAllowed()) },
    wrap_attrs: nonNil(s.wrapAttrs),
    fast_check_proof: s.fastCheckProof && { result: s.fastCheckProof.result, command: s.fastCheckProof.command },
    facts_proof: s.factsProof && { result: s.factsProof.result, command: s.factsProof.command },
    fixup_only: s.fixupOnly,
    record_proof: s.recordProof && { result: s.recordProof.result, command: s.recordProof.command },
    params: s.params ?? new Map(), vars: s.vars ?? new Map(),
    definition: { file: def.path, from: def.from }, skill,
    host_effective: { models: [], from: '' }, effective: new Map(), skip: new Map(), by: new Map(), param_values: new Map(),
    access: s.access,
  };
}

/** fillShowEffective: each mapped project's chains, skips, step modes and param values through the listing's one implementation. */
function fillShowEffective(doc: ShowDoc, name: string, lane: Lane, cfg: WorkspaceConfig | null, catalog: Catalog): void {
  const b: WorkflowBundle = {
    name, source: '', description: '', max_rewinds: 0, resume_reset: '',
    defaults: { model_candidates: null, effective: null }, steps: lane.steps.map((s) => bareStep(s.id)),
  };
  const w = { projects: doc.projects, bundles: [b], task: null };
  fillEffective(w, new Map([[name, lane]]), cfg, catalog);
  for (const [k, v] of b.defaults.effective ?? []) doc.defaults.effective.set(k, v);
  b.steps.forEach((s, i) => {
    const st = doc.steps[i]!;
    for (const [k, v] of s.effective ?? []) st.effective.set(k, v);
    for (const [k, v] of s.skip ?? []) st.skip.set(k, v);
    for (const [k, v] of s.by ?? []) st.by.set(k, v);
    for (const [k, v] of s.params ?? []) st.param_values.set(k, v);
  });
}

/** runWorkflowsShow: `pf workflows show` (pos: what follows `show`). */
export async function runWorkflowsShow(cli: CliContext, fs: FlagSet, args: string[]): Promise<void> {
  const pos = parseCommandArgs(fs, args);
  onlyFlags(fs, 'workflows show', 'cwd');
  const cwdFlag = stringFlag(fs, 'cwd');
  if (pos.length !== 1) throw new Error(`workflows show: name one lane (a lane name or a lane directory), got ${pos.length} argument(s)`);
  const arg = pos[0]!;
  if (!laneArgIsDir(arg) && arg.includes('@')) {
    if (cwdFlag !== '') throw new Error('workflows show: a public version (<name>@v<N>) is read alone: --cwd belongs to a local lane');
    const ref = parseRef(arg, 'workflows show');
    if (ref.version === null) throw new Error(`workflows show: ${JSON.stringify(arg)} names no version (write <name>@v<N>)`);
    emitJSON(cli, ShowDocT, await workflowsShowPublic(registryCli(cli), ref));
    return;
  }
  emitJSON(cli, ShowDocT, await workflowsShowFor(cli, arg, cwdFlag));
}

/**
 * `pf workflows show <name>@v<N>` without argv (the host service's): a public version as the one lane loader reads it
 * on this host — the claiming host's reading, a user lane over the built-in shared tree — with its registry facts.
 * The version is fetched by its content hash into a temporary lane directory, removed after; the document's paths
 * are lane-relative (dir is empty).
 */
export async function workflowsShowPublic(cli: CliContext, ref: VersionRef): Promise<ShowDoc> {
  const { root } = await hostLanes(cli, 'workflows show');
  const pv = await readPublicVersion(await hubFor(cli), ref);
  return withStaged(ref.name, pv.files, async (dir) => {
    const doc = await workflowsShow({
      lane: dir, workspace: null, projects: [], cwd: cli.cwd, hostConfigPath: cli.configPath,
      roots: {
        builtinRoot: async () => root,
        loadLaneDir: async (abs) => {
          const { lane, errors } = loadUser(abs, join(root, SharedDir));
          return { name: ref.name, dir: abs, source: SourcePublic, lane, errors, shadowed: false };
        },
      },
    });
    const rel = (p: string): string => (p === dir ? '' : p.startsWith(dir + '/') ? p.slice(dir.length + 1) : p);
    doc.dir = '';
    doc.workflows_dir = root;
    doc.shared = join(root, SharedDir);
    for (const e of doc.errors) e.file = rel(e.file);
    for (const st of doc.steps) {
      st.definition.file = rel(st.definition.file);
      if (st.skill !== null) st.skill.file = rel(st.skill.file);
    }
    const v = pv.version;
    doc.public = {
      name: ref.name, version: v.version, content_hash: v.content_hash, status: pv.workflow.status, latest_version: pv.workflow.latest_version,
      publisher_user_id: pv.workflow.publisher_user_id, publisher_name: pv.workflow.publisher_name ?? '', derived_from: pv.workflow.derived_from ?? null,
      published_at: v.published_at, built_against: v.built_against ?? '', policy_summary: v.policy_summary ?? null,
    };
    return doc;
  });
}

/** The source a public version shows under. */
export const SourcePublic = 'public';

/** `pf workflows show <lane> [--cwd <dir>]` without argv (the station's, F1): the show document; cwdFlag "" = none. */
export async function workflowsShowFor(cli: CliContext, lane: string, cwdFlag: string): Promise<ShowDoc> {
  let workspace: string | null = null;
  let projects: string[] = [];
  let factsCtx = cli;
  if (cwdFlag !== '') {
    if (!isDir(goAbs(cli.cwd, cwdFlag))) throw new Error(`workflows show: --cwd ${cwdFlag} is not a directory`);
    const cw = await cwdWorkspace(cli, cwdFlag);
    workspace = cw.workspace;
    projects = cw.projects;
    factsCtx = cw.factsCtx;
  }
  try {
    return await workflowsShow({
      lane, workspace, projects, cwd: cli.cwd, hostConfigPath: cli.configPath,
      roots: { builtinRoot: () => builtinLanesRoot(factsCtx), loadLaneDir: (abs) => loadLaneDir(factsCtx, abs) },
    });
  } catch (e) {
    throw new Wrapped(`workflows show: ${errorText(e)}`, e);
  }
}
