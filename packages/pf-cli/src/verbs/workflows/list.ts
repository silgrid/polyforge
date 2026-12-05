// list.ts — `pf workflows [--cwd <dir>]`, the read-only workflow listing
// (polyforge#286 dev.29 C7; Go: internal/polyforge/cli/config_workflows.go
// runWorkflows, fillWorkflows, fillEffective). It parses the installed
// lanes the station runs on every call (no cache) and answers one JSON
// document: each lane's steps in declared order with their candidates, a
// broken lane in bundle_errors (never failing the verb), and — when --cwd
// resolves a mapped workspace — every mapped project's effective chain per
// step through resolveSteps (the Host [step_tiers] catalog included).
// Every degradation is a field: an unreachable station, an invalid
// .polyforge.yaml or a Host cli.toml that does not load still exits 0.

import {
  bundles, DefaultKey, humanMergeSteps, loadFileConfig, loadWorkspaceYAML, resolveSteps, skippedSteps, stepParamSources, taskModels,
  type Catalog, type WorkspaceConfig,
} from '@polyforge/pf-core/config';
import { api, go, type GoType } from '@polyforge/pf-core/contract';
import { Lane, LaneSet, Step, type GoInt } from '@polyforge/pf-core/workflow';
import type { CliContext } from '../../kernel/index.ts';
import { readHostFacts, stepsWritable, type DaemonFacts } from '../../shared/lanes.ts';
import { cwdWorkspace, emitJSON, nonNil, S, sortedKeys, strs } from './common.ts';
import { goList } from '@polyforge/pf-core/gostd';
import { errorText } from '@polyforge/pf-core/errors';
import { registryCli, workflowsCatalog, workflowsInstalls } from './registry.ts';

/** effectiveChain: one effective chain and the level it came from. */
export interface EffectiveChain {
  models: string[];
  from: string;
}

/** stepParam: one param's final value and the level it came from. */
export interface StepParam {
  value: string;
  from: string;
}

export interface WorkflowDefaults {
  model_candidates: string[] | null;
  effective: Map<string, EffectiveChain> | null;
}

export interface WorkflowStep {
  id: string;
  gate: boolean;
  on_fail: string;
  rewind_only: boolean;
  model_tier: string;
  model_candidates: string[] | null;
  effective: Map<string, EffectiveChain> | null;
  skippable: boolean;
  skip: Map<string, boolean> | null;
  human_mergeable: boolean;
  by: Map<string, string> | null;
  params: Map<string, Map<string, StepParam>> | null;
}

export interface WorkflowBundle {
  name: string;
  /** builtin (the station's release) or workspace (a user lane of the --cwd workspace) */
  source: string;
  description: string;
  max_rewinds: GoInt;
  resume_reset: string;
  defaults: WorkflowDefaults;
  steps: WorkflowStep[];
}

export interface WorkflowBundleError {
  bundle: string;
  reason: string;
}

/** workflowsDoc: `pf workflows`'s document. */
export interface WorkflowsDoc {
  workflows_dir: string;
  daemon_reachable: boolean;
  reason: string;
  workspace: string | null;
  projects: string[];
  /** each project's Cell when several Cells map the --cwd directory */
  project_cells: Map<string, string> | null;
  write_capable: boolean;
  write_reason: string;
  task: Map<string, EffectiveChain> | null;
  bundles: WorkflowBundle[];
  bundle_errors: WorkflowBundleError[];
  /** --public: the AIHub's public workflows by name, each with its newest version (absent without --public) */
  catalog?: api.Workflow[] | null;
  /** --project: that project's installs, each with its workflow's status, newest version and scope (absent without --project) */
  installed?: { project: string; installs: InstalledRow[] } | null;
  /** why --public or --project read nothing (an AIHub without the registry, an unreachable station); "" otherwise */
  registry_reason?: string;
}

/** One install of the listing's --project group: AIHub's install row and its workflow's scope (global|project). */
export interface InstalledRow extends api.WorkflowInstall {
  scope: string;
}

const InstalledRowT: GoType<InstalledRow> = go.struct<InstalledRow>('cli.workflowInstalledRow', () => [
  go.field('project_id', S), go.field('name', S), go.field('version', go.int), go.field('content_hash', S), go.field('installed_by', S),
  go.field('installed_at', S), go.field('status', S), go.field('latest_version', go.int), go.field('scope', S),
]);

export const EffectiveChainT: GoType<EffectiveChain> = go.struct<EffectiveChain>('cli.effectiveChain', () => [go.field('models', strs), go.field('from', S)]);
export const StepParamT: GoType<StepParam> = go.struct<StepParam>('cli.stepParam', () => [go.field('value', S), go.field('from', S)]);

export const WorkflowsDocT: GoType<WorkflowsDoc> = go.struct<WorkflowsDoc>('cli.workflowsDoc', () => [
  go.field('workflows_dir', S), go.field('daemon_reachable', go.bool), go.field('reason', S), go.field('workspace', go.ptr(S)),
  go.field('projects', strs), go.field('project_cells', go.map(S), 'omitempty'), go.field('write_capable', go.bool),
  go.field('write_reason', S), go.field('task', go.map(EffectiveChainT), 'omitempty'),
  go.field('bundles', go.slice(go.struct('cli.workflowBundle', () => [
    go.field('name', S), go.field('source', S), go.field('description', S, 'omitempty'), go.field('max_rewinds', go.int, 'omitempty'),
    go.field('resume_reset', S, 'omitempty'),
    go.field('defaults', go.struct('cli.workflowDefaults', () => [go.field('model_candidates', strs), go.field('effective', go.map(EffectiveChainT), 'omitempty')])),
    go.field('steps', go.slice(go.struct('cli.workflowStep', () => [
      go.field('id', S), go.field('gate', go.bool, 'omitempty'), go.field('on_fail', S, 'omitempty'), go.field('rewind_only', go.bool, 'omitempty'),
      go.field('model_tier', S, 'omitempty'), go.field('model_candidates', strs, 'omitempty'), go.field('effective', go.map(EffectiveChainT), 'omitempty'),
      go.field('skippable', go.bool, 'omitempty'), go.field('skip', go.map(go.bool), 'omitempty'), go.field('human_mergeable', go.bool, 'omitempty'),
      go.field('by', go.map(S), 'omitempty'), go.field('params', go.map(go.map(StepParamT)), 'omitempty'),
    ]))),
  ]))),
  go.field('bundle_errors', go.slice(go.struct('cli.workflowBundleError', () => [go.field('bundle', S), go.field('reason', S)]))),
  go.field('catalog', go.slice(api.Workflow), 'omitempty'),
  go.field('installed', go.ptr(go.struct('cli.workflowInstalled', () => [go.field('project', S), go.field('installs', go.slice(InstalledRowT))])), 'omitempty'),
  go.field('registry_reason', S, 'omitempty'),
]);

/** A listing step of a loaded step (the lane's own facts; the per-project ones come from fillEffective). */
export function workflowStepOf(s: Step): WorkflowStep {
  return {
    id: s.id, gate: s.gate, on_fail: s.onFailTarget, rewind_only: s.rewindOnly, model_tier: s.modelTier, model_candidates: s.modelCandidates,
    effective: null, skippable: s.skippable, skip: null, human_mergeable: s.humanMergeable, by: null, params: null,
  };
}

/** An empty listing step with only its id (show's one-bundle listing). */
export function bareStep(id: string): WorkflowStep {
  return { id, gate: false, on_fail: '', rewind_only: false, model_tier: '', model_candidates: null, effective: null, skippable: false, skip: null, human_mergeable: false, by: null, params: null };
}

/** runWorkflows: the listing (args: the positionals; none allowed); --public and --project add the AIHub groups. */
export async function runWorkflows(cli: CliContext, opts: { cwd: string; project: string; public: boolean }, args: string[]): Promise<void> {
  if (args.length !== 0) {
    throw new Error(`workflows: unexpected arguments ${goList(args)} (the listing takes only --cwd <dir>, --project <p> and --public; the subcommands are \`validate\`, \`show\`, \`check\`, \`simulate\`, \`publish\`, \`clone\`, \`install\`, \`uninstall\`, \`widen\` or \`delete\`)`);
  }
  const doc = await workflowsList(cli, opts.cwd);
  if (opts.public || opts.project !== '') await fillRegistry(cli, doc, opts);
  emitJSON(cli, WorkflowsDocT, doc);
}

/**
 * fillRegistry: the listing's AIHub groups — the catalog of the workflows the caller can see (--public: the global
 * ones and the project workflows of the projects it reads, each with its scope) and one project's installs
 * (--project), each install carrying its workflow's scope, whether a newer version exists (latest_version > version)
 * and whether its author deleted it.
 * A failure is the registry_reason field, as every degradation of the listing is.
 */
export async function fillRegistry(cli: CliContext, doc: WorkflowsDoc, opts: { project: string; public: boolean }): Promise<void> {
  try {
    registryCli(cli);
    if (opts.public) doc.catalog = (await workflowsCatalog(cli)).workflows ?? [];
    if (opts.project !== '') {
      const installs = (await workflowsInstalls(cli, { project: opts.project })).installs ?? [];
      // the scope is the workflow's: one catalog read (tombstones too: an author-deleted install still lists)
      const scopes = new Map(((await workflowsCatalog(cli, { includeDeleted: true })).workflows ?? []).map((w) => [w.name, w.scope]));
      doc.installed = { project: opts.project, installs: installs.map((i) => ({ ...i, scope: scopes.get(i.name) ?? '' })) };
    }
  } catch (e) {
    doc.registry_reason = errorText(e);
  }
}

/** `pf workflows [--cwd <dir>]` without argv (the station's, F1): the listing document; cwdFlag "" = the built-in lanes alone. */
export async function workflowsList(cli: CliContext, cwdFlag: string): Promise<WorkflowsDoc> {
  const doc: WorkflowsDoc = {
    workflows_dir: '', daemon_reachable: false, reason: '', workspace: null, projects: [], project_cells: null,
    write_capable: false, write_reason: '', task: null, bundles: [], bundle_errors: [],
  };
  let factsCtx = cli;
  if (cwdFlag !== '') {
    const cw = await cwdWorkspace(cli, cwdFlag);
    doc.workspace = cw.workspace;
    doc.project_cells = cw.projectCells;
    factsCtx = cw.factsCtx;
    doc.projects.push(...cw.projects);
  }
  const ws = doc.workspace ?? '';
  const fms = fillWorkflows(doc, await readHostFacts(factsCtx), ws);
  if (doc.workspace !== null && doc.workflows_dir !== '') {
    let cfg: WorkspaceConfig | null = null;
    let reason = '';
    try {
      cfg = loadWorkspaceYAML(doc.workspace);
    } catch (e) {
      reason = errorText(e);
    }
    if (reason !== '') doc.reason = reason;
    else {
      let catalog: Catalog = null;
      try {
        catalog = loadFileConfig(cli.configPath).stepTiers;
      } catch (e) {
        // the Host [step_tiers] catalog is a level of the chain: a Host file that does not load leaves the chains unknown
        reason = errorText(e);
      }
      if (reason !== '') doc.reason = reason;
      else fillEffective(doc, fms!, cfg, catalog);
    }
  }
  return doc;
}

/**
 * fillWorkflows: sets the station facts and the parsed lanes of doc — the
 * lane set of the workspace ws (the built-in lanes alone for "") — and
 * answers the parsed lanes by name (null when none were read).
 */
export function fillWorkflows(doc: WorkflowsDoc, facts: DaemonFacts, ws: string): Map<string, Lane> | null {
  doc.daemon_reachable = facts.reachable;
  const w = stepsWritable(facts);
  doc.write_capable = w.ok;
  doc.write_reason = w.reason;
  if (!facts.reachable) {
    doc.reason = 'the daemon is not reachable, so its installed workflows dir is unknown; start the station (the workstation launcher runs it)';
    return null;
  }
  if (facts.workflowsDir === '') {
    doc.reason = 'the daemon reports no workflows dir';
    return null;
  }
  doc.workflows_dir = facts.workflowsDir;
  const set = LaneSet.forWorkspace(facts.workflowsDir, ws);
  let fms: Map<string, Lane>;
  let bad: Map<string, Error>;
  try {
    ({ lanes: fms, bad } = bundles(set, ''));
  } catch (e) {
    doc.reason = `the workflows dir ${facts.workflowsDir} is unreadable: ${errorText(e)}`;
    return null;
  }
  for (const name of sortedKeys(fms)) {
    const fm = fms.get(name)!;
    const { source } = set.resolve(name);
    const b: WorkflowBundle = {
      name, source, description: fm.description, max_rewinds: fm.maxRewinds, resume_reset: fm.resumeReset,
      defaults: { model_candidates: fm.defaults?.modelCandidates ?? null, effective: null }, steps: [],
    };
    for (const s of fm.steps) b.steps.push(workflowStepOf(s));
    doc.bundles.push(b);
  }
  for (const name of sortedKeys(bad)) doc.bundle_errors.push({ bundle: name, reason: errorText(bad.get(name)) });
  return fms;
}

/**
 * fillEffective: every mapped project's effective chains through the one
 * precedence implementation (resolveSteps, taskModels): per step, the
 * lane's project-level fallback (`default`) and the lane-less task lane;
 * an entry is absent when no level governs. It also marks the steps each
 * project skips, each step's param values and each project's step modes.
 */
export function fillEffective(doc: Pick<WorkflowsDoc, 'projects' | 'bundles' | 'task'>, fms: ReadonlyMap<string, Lane>, cfg: WorkspaceConfig | null, catalog: Catalog): void {
  const set = (m: Map<string, EffectiveChain> | null, project: string, list: string[] | null, from: string): Map<string, EffectiveChain> | null => {
    if (from === '') return m;
    m ??= new Map();
    m.set(project, { models: nonNil(list), from });
    return m;
  };
  for (const b of doc.bundles) {
    const fm = fms.get(b.name)!;
    const fallback = new Lane('', '');
    fallback.defaults = fm.defaults;
    const d = new Step('', new Map());
    d.id = DefaultKey;
    fallback.steps = [d];
    for (const project of doc.projects) {
      (resolveSteps(b.name, fm, cfg, project, null, catalog) ?? []).forEach((r, j) => {
        b.steps[j]!.effective = set(b.steps[j]!.effective, project, r.models, r.modelsFrom);
      });
      const r = resolveSteps(b.name, fallback, cfg, project, null, catalog)![0]!;
      b.defaults.effective = set(b.defaults.effective, project, r.models, r.modelsFrom);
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
          if (!st.params.has(project)) st.params.set(project, new Map());
          st.params.get(project)!.set(name, { value: p.value, from: p.source });
        }
      }
      // the project's declared step modes (a by its lane cannot honor shows nothing: the claim and the doctor name it)
      const { modes, reason } = humanMergeSteps(cfg, fm, project);
      if (reason === '') {
        for (const st of b.steps) {
          const mode = modes?.get(st.id);
          if (mode === undefined) continue;
          st.by ??= new Map();
          st.by.set(project, mode);
        }
      }
    }
  }
  for (const project of doc.projects) {
    const { list, from } = taskModels(cfg, project, catalog);
    doc.task = set(doc.task, project, list, from);
  }
}
