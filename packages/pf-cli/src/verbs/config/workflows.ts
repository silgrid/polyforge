// workflows.ts — `pf workflows [--cwd <dir>]`, the read-only listing of the
// installed lanes (polyforge#286 dev.29 C4; Go:
// internal/polyforge/cli/config_workflows.go). It parses the installed lane
// files the station runs from on every call (no cache) and answers one JSON
// document: each lane's steps in declared order with their candidates, a
// broken lane in bundle_errors (never failing the verb), and — when --cwd
// resolves a mapped workspace — every mapped project's effective chain per
// step (the Host [step_tiers] catalog included). Every degradation is a
// field: an unreachable station, an invalid .polyforge.yaml or a Host
// cli.toml that does not load still exits 0 with a reason.
//
// The `workflows` verb module is C7's (verbs/workflows): its listing face
// (no subcommand) calls runWorkflowsList; show/check use cwdWorkspace and
// readDaemonFacts (main-session ruling 12-04).

import { resolve } from 'node:path';
import { go, GoTyped } from '@polyforge/pf-core/contract';
import {
  bundles, DefaultKey, gotext, humanMergeSteps, loadFileConfig, loadWorkspaceYAML, resolveSteps, skippedSteps, stepParamSources, taskModels,
  type WorkspaceConfig,
} from '@polyforge/pf-core/config';
import { Lane, LaneSet, Step } from '@polyforge/pf-core/workflow';
import type { CliContext } from '../../kernel/context.ts';
import type { FlagSet } from '../../kernel/flag.ts';
import type { EngineTransport, Op } from '../../kernel/op.ts';
import { callEngine } from '../../transport/index.ts';
import { emitJSON } from './common.ts';

/** The part of one GET /status read the workspace faces use (Go daemonFacts). */
export interface DaemonFacts {
  reachable: boolean;
  workflowsDir: string;
}

/** Go readDaemonFacts over one transport: the station's status, read once (a failed read answers reachable=false). */
export async function statusFacts(engine: EngineTransport): Promise<DaemonFacts> {
  let raw: Buffer;
  try {
    raw = await callEngine(engine, 'GET', '/status');
  } catch {
    return { reachable: false, workflowsDir: '' };
  }
  let dir = '';
  try {
    const st = JSON.parse(raw.toString('utf8')) as { workflows_dir?: unknown };
    if (typeof st?.workflows_dir === 'string') dir = st.workflows_dir;
  } catch {
    // an unreadable status names no workflows dir
  }
  return { reachable: true, workflowsDir: dir };
}

/**
 * Go readDaemonFacts(ctx): GET /status through the config verbs' client —
 * the Host socket, stamped with profile ("" = no Cell stamp: the listing's
 * own reads carry none).
 */
export function readDaemonFacts(cli: CliContext, profile: string): Promise<DaemonFacts> {
  return statusFacts(cli.engineFor(profile, cli.hostSocket()));
}

/** Go stepsWritable: a steps.* write needs the running station and its workflows dir. */
export function stepsWritable(f: DaemonFacts): { ok: boolean; reason: string } {
  if (!f.reachable) {
    return { ok: false, reason: 'the daemon is not reachable, so the step keys cannot be checked against its installed workflows; start the station (the workstation launcher runs it) and retry' };
  }
  if (f.workflowsDir === '') return { ok: false, reason: 'the daemon reports no workflows dir, so the step keys cannot be checked' };
  return { ok: true, reason: '' };
}

/** What a --cwd directory resolves to (Go cwdResolution): its mapped workspace (null = none), the projects, and the Cell the facts are read through. */
export interface CwdResolution {
  workspace: string | null;
  projects: string[];
  /** each project's Cell, when several Cells map the directory (polyforge#291) */
  projectCells: Map<string, string> | null;
  /** the Cell the station facts are read for ("" = the invocation's own) */
  factsProfile: string;
  /** the invocation the facts are read through (the --cwd directory's own Cell, when the process cwd is shared) */
  factsCli: CliContext;
}

/**
 * Go cwdWorkspace: resolves --cwd for the read-only workflow faces (`pf
 * workflows`, show, check) — the workspace the routed Cell's mapping maps
 * the directory to (its own file, never the Host file's alone), or in a
 * directory several Cells map, the directory's one workspace with every
 * Cell's projects there.
 */
export async function cwdWorkspace(cli: CliContext, cwd: string): Promise<CwdResolution> {
  const out: CwdResolution = { workspace: null, projects: [], projectCells: null, factsProfile: '', factsCli: cli };
  const abs = resolve(cli.cwd, cwd);
  const cands = (await cli.dirCandidates(abs)) ?? [];
  if (cands.length > 1) {
    out.workspace = cands[0]!.workspace;
    out.projectCells = new Map();
    for (const c of cands) {
      for (const p of c.projects) {
        out.projects.push(p);
        out.projectCells.set(p, c.profile);
      }
    }
    out.factsCli = cli.forCell(cands[0]!.profile);
    return out;
  }
  let routed: { plan: { matchWorkspace(d: string): string; projectsOf(w: string): string[] | null } };
  try {
    routed = await cli.routedCellPlanLocal();
  } catch (err) {
    // the process cwd is a shared directory and --cwd is not: the --cwd directory's own Cell answers
    if (cli.ambiguity === null || cands.length !== 1) throw err;
    out.factsCli = cli.forCell(cands[0]!.profile);
    routed = await out.factsCli.routedCellPlanLocal();
  }
  const ws = routed.plan.matchWorkspace(abs);
  if (ws !== '') {
    out.workspace = ws;
    out.projects.push(...(routed.plan.projectsOf(ws) ?? []));
  }
  return out;
}

// ---------------------------------------------------------------------------
// The listing document (Go workflowsDoc and its parts, field for field).

interface EffectiveChain {
  models: string[];
  from: string;
}
interface StepParam {
  value: string;
  from: string;
}
interface WorkflowStep {
  id: string;
  gate?: boolean;
  on_fail?: string;
  rewind_only?: boolean;
  model_tier?: string;
  model_candidates?: string[] | null;
  effective?: Map<string, EffectiveChain>;
  skippable?: boolean;
  skip?: Map<string, boolean>;
  human_mergeable?: boolean;
  by?: Map<string, string>;
  params?: Map<string, Map<string, StepParam>>;
}
interface WorkflowBundle {
  name: string;
  source: string;
  description?: string;
  max_rewinds?: number | bigint;
  resume_reset?: string;
  defaults: { model_candidates: string[] | null; effective?: Map<string, EffectiveChain> };
  steps: WorkflowStep[];
}
/** The `pf workflows` document. */
export interface WorkflowsDoc {
  workflows_dir: string;
  daemon_reachable: boolean;
  reason: string;
  workspace: string | null;
  projects: string[];
  project_cells?: Map<string, string> | null;
  write_capable: boolean;
  write_reason: string;
  task?: Map<string, EffectiveChain>;
  bundles: WorkflowBundle[];
  bundle_errors: { bundle: string; reason: string }[];
}

const chainT = go.struct<EffectiveChain>('cli.effectiveChain', () => [go.field('models', go.slice(go.string)), go.field('from', go.string)]);
const paramT = go.struct<StepParam>('cli.stepParam', () => [go.field('value', go.string), go.field('from', go.string)]);
const stepT = go.struct<WorkflowStep>('cli.workflowStep', () => [
  go.field('id', go.string),
  go.field('gate', go.bool, 'omitempty'),
  go.field('on_fail', go.string, 'omitempty'),
  go.field('rewind_only', go.bool, 'omitempty'),
  go.field('model_tier', go.string, 'omitempty'),
  go.field('model_candidates', go.slice(go.string), 'omitempty'),
  go.field('effective', go.map(chainT), 'omitempty'),
  go.field('skippable', go.bool, 'omitempty'),
  go.field('skip', go.map(go.bool), 'omitempty'),
  go.field('human_mergeable', go.bool, 'omitempty'),
  go.field('by', go.map(go.string), 'omitempty'),
  go.field('params', go.map(go.map(paramT)), 'omitempty'),
]);
const bundleT = go.struct<WorkflowBundle>('cli.workflowBundle', () => [
  go.field('name', go.string),
  go.field('source', go.string),
  go.field('description', go.string, 'omitempty'),
  go.field('max_rewinds', go.int, 'omitempty'),
  go.field('resume_reset', go.string, 'omitempty'),
  go.field('defaults', go.struct('cli.workflowDefaults', () => [
    go.field('model_candidates', go.slice(go.string)),
    go.field('effective', go.map(chainT), 'omitempty'),
  ])),
  go.field('steps', go.slice(stepT)),
]);
const docT = go.struct<WorkflowsDoc>('cli.workflowsDoc', () => [
  go.field('workflows_dir', go.string),
  go.field('daemon_reachable', go.bool),
  go.field('reason', go.string),
  go.field('workspace', go.ptr(go.string)),
  go.field('projects', go.slice(go.string)),
  go.field('project_cells', go.map(go.string), 'omitempty'),
  go.field('write_capable', go.bool),
  go.field('write_reason', go.string),
  go.field('task', go.map(chainT), 'omitempty'),
  go.field('bundles', go.slice(bundleT)),
  go.field('bundle_errors', go.slice(go.struct('cli.workflowBundleError', () => [go.field('bundle', go.string), go.field('reason', go.string)]))),
]);

/** The listing's input: the resolved --cwd (null = none) and the Host file the [step_tiers] catalog is read from ("" = the default). */
export interface WorkflowsListInput {
  cwd: CwdResolution | null;
  facts: DaemonFacts;
  hostConfigPath: string;
}

/** The listing as an op: the document for a resolved --cwd and the station facts. */
export const workflowsList: Op<WorkflowsListInput, WorkflowsDoc> = async (_ctx, input) => listDoc(input);

function listDoc(input: WorkflowsListInput): WorkflowsDoc {
  const doc: WorkflowsDoc = {
    workflows_dir: '', daemon_reachable: false, reason: '', workspace: null, projects: [], write_capable: false, write_reason: '',
    bundles: [], bundle_errors: [],
  };
  if (input.cwd !== null) {
    doc.workspace = input.cwd.workspace;
    doc.project_cells = input.cwd.projectCells;
    doc.projects.push(...input.cwd.projects);
  }
  const fms = fillWorkflows(doc, input.facts, doc.workspace ?? '');
  if (doc.workspace !== null && doc.workflows_dir !== '') {
    let cfg: WorkspaceConfig | null = null;
    try {
      cfg = loadWorkspaceYAML(doc.workspace);
    } catch (err) {
      doc.reason = (err as Error).message;
      return doc;
    }
    let host;
    try {
      host = loadFileConfig(input.hostConfigPath);
    } catch (err) {
      // the Host [step_tiers] catalog is a level of the chain: a Host file that does not load leaves the chains unknown
      doc.reason = (err as Error).message;
      return doc;
    }
    fillEffective(doc, fms, cfg, host.stepTiers);
  }
  return doc;
}

/** `pf workflows [--cwd <dir>]` (C7's verb calls this for the listing face): fs carries --cwd. */
export async function runWorkflowsList(cli: CliContext, fs: FlagSet, args: readonly string[]): Promise<void> {
  if (args.length !== 0) {
    throw new Error(`workflows: unexpected arguments [${args.join(' ')}] (the listing takes only --cwd <dir>; the subcommands are \`validate\`, \`show\`, \`check\` or \`simulate\`)`);
  }
  const cwdFlag = fs.lookup('cwd')?.value.string() ?? '';
  let cw: CwdResolution | null = null;
  let factsCli = cli;
  if (cwdFlag !== '') {
    cw = await cwdWorkspace(cli, cwdFlag);
    factsCli = cw.factsCli;
  }
  const facts = await readDaemonFacts(factsCli, '');
  emitJSON(cli, new GoTyped(docT, listDoc({ cwd: cw, facts, hostConfigPath: cli.configPath })));
}

/** Go fillWorkflows: the station facts and the parsed lanes of the workspace ws's lane set; answers the lanes by name. */
function fillWorkflows(doc: WorkflowsDoc, facts: DaemonFacts, ws: string): Map<string, Lane> {
  doc.daemon_reachable = facts.reachable;
  const w = stepsWritable(facts);
  doc.write_capable = w.ok;
  doc.write_reason = w.reason;
  if (!facts.reachable) {
    doc.reason = 'the daemon is not reachable, so its installed workflows dir is unknown; start the station (the workstation launcher runs it)';
    return new Map();
  }
  if (facts.workflowsDir === '') {
    doc.reason = 'the daemon reports no workflows dir';
    return new Map();
  }
  doc.workflows_dir = facts.workflowsDir;
  const set = LaneSet.forWorkspace(facts.workflowsDir, ws);
  let r: { lanes: Map<string, Lane>; bad: Map<string, Error> };
  try {
    r = bundles(set, '');
  } catch (err) {
    doc.reason = `the workflows dir ${facts.workflowsDir} is unreadable: ${(err as Error).message}`;
    return new Map();
  }
  for (const name of [...r.lanes.keys()].sort(gotext.compareGo)) {
    const fm = r.lanes.get(name)!;
    const source = set.resolve(name).source;
    const b: WorkflowBundle = {
      name, source, description: fm.description, max_rewinds: fm.maxRewinds, resume_reset: fm.resumeReset,
      defaults: { model_candidates: fm.defaults?.modelCandidates ?? null }, steps: [],
    };
    for (const s of fm.steps) {
      b.steps.push({
        id: s.id, gate: s.gate, on_fail: s.onFailTarget, rewind_only: s.rewindOnly, model_tier: s.modelTier, model_candidates: s.modelCandidates,
        skippable: s.skippable, human_mergeable: s.humanMergeable,
      });
    }
    doc.bundles.push(b);
  }
  for (const name of [...r.bad.keys()].sort(gotext.compareGo)) doc.bundle_errors.push({ bundle: name, reason: r.bad.get(name)!.message });
  return r.lanes;
}

/**
 * Go fillEffective: every mapped project's effective chains through the one
 * precedence implementation — per step, the lane's project-level fallback
 * (`default`) and the bundle-less task lane — plus the steps each project
 * skips, each step's param values and the declared step modes.
 */
function fillEffective(doc: WorkflowsDoc, fms: Map<string, Lane>, cfg: WorkspaceConfig | null, catalog: Map<string, string[]> | null): void {
  const put = (m: Map<string, EffectiveChain> | undefined, project: string, list: string[] | null, from: string): Map<string, EffectiveChain> | undefined => {
    if (from === '') return m;
    const out = m ?? new Map<string, EffectiveChain>();
    out.set(project, { models: list ?? [], from });
    return out;
  };
  for (const b of doc.bundles) {
    const fm = fms.get(b.name)!;
    const fallback = new Lane(fm.dir, fm.shared);
    fallback.defaults = fm.defaults;
    fallback.steps = [new Step('', new Map())];
    fallback.steps[0]!.id = DefaultKey;
    for (const project of doc.projects) {
      (resolveSteps(b.name, fm, cfg, project, null, catalog) ?? []).forEach((r, j) => {
        b.steps[j]!.effective = put(b.steps[j]!.effective, project, r.models, r.modelsFrom);
      });
      const r = resolveSteps(b.name, fallback, cfg, project, null, catalog)![0]!;
      b.defaults.effective = put(b.defaults.effective, project, r.models, r.modelsFrom);
      const skipped = new Set(skippedSteps(cfg, fm, project) ?? []);
      for (const st of b.steps) {
        if (!skipped.has(st.id)) continue;
        st.skip ??= new Map();
        st.skip.set(project, true);
      }
      const params = stepParamSources(b.name, fm, cfg, project);
      for (const st of b.steps) {
        for (const [name, p] of params?.get(st.id) ?? []) {
          st.params ??= new Map();
          let byName = st.params.get(project);
          if (byName === undefined) st.params.set(project, (byName = new Map()));
          byName.set(name, { value: p.value, from: p.source });
        }
      }
      // the project's declared step modes (a by its lane cannot honor shows nothing)
      const hm = humanMergeSteps(cfg, fm, project);
      if (hm.reason === '') {
        for (const st of b.steps) {
          const mode = hm.modes?.get(st.id);
          if (mode === undefined) continue;
          st.by ??= new Map();
          st.by.set(project, mode);
        }
      }
    }
  }
  for (const project of doc.projects) {
    const t = taskModels(cfg, project, catalog);
    doc.task = put(doc.task, project, t.list, t.from);
  }
}
