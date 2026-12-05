// compose.ts — the model-candidate precedence chain (Go:
// internal/polyforge/workspace/compose.go, polyforge#286 dev.29 B2) as PURE
// functions over the lane's workflow.yaml, the parsed workspace yaml
// (wsyaml.ts), the claimed project and the Host [step_tiers] catalog the
// caller passes — no I/O (bundles() aside, which reads the lane set), no
// state. The runtime computes it at EVERY dispatch, so an edit governs the
// next dispatch; nothing is snapshotted at claim.
//
// The chain, outermost first (ten levels):
//
//	step overlay models/chain (runtime-state/step-overrides.json) >
//	step overlay capability tier, expanded through the Host catalog >
//	manual `pf submit --models` > yaml steps.<project>.<step-id>.models >
//	yaml tiers.<project>.<tier>.models (a step naming model_tier <tier>) >
//	the Host catalog's row of that tier ([step_tiers].<tier>) >
//	bundle step-level model_candidates, or the bundle's defaults.tiers list
//	of the step's model_tier > yaml steps.<project>.default.models >
//	the Host catalog's `default` row ([step_tiers].default) >
//	bundle defaults.model_candidates
//
// Resolution is non-merge: the first PRESENT level wholly replaces the
// others; a declared-but-empty list is present and governs. A list the
// composition takes from the catalog, the overlay or the manual list is a
// copy; a yaml or lane list is the caller's own array (Go's slice alias).
//
// Go → TS: a Go map is a Map, a Go nil map/slice that differs from an empty
// one is null; Go's (value, error) returns throw the error; the catalog
// (map[string][]string, nil = none) is a ReadonlyMap or null.
// SummarizeSettings, DefaultSummarizeLanguage and the summarize interval
// constants of compose.go live in memorypolicy.ts.

import type { ParamOverride, StepOverride, StepOverrides } from '../capsule/overrides.ts';
import { asLoadError, type Lane, type LaneSet, type Step } from '../workflow/index.ts';
import { WrappedError } from '../errors/index.ts';
import { Pi, normalizeCandidate, parseCandidate } from './candidate.ts';
import { goQuote, trimSpace } from '../gostd/text.ts';
import { DefaultKey, TaskKey, TiersKey, type WorkspaceConfig } from './wsyaml.ts';

/** The Host [step_tiers] catalog: tier → candidate list (null = none). */
export type Catalog = ReadonlyMap<string, readonly string[]> | null;

type Lists = ReadonlyMap<string, string[]> | null;

/** A list and the level it came from (list null and from "" when none applies). */
export interface Sourced {
  list: string[] | null;
  from: string;
}

/**
 * TaskModels: the one-shot task lane's effective candidate list of project —
 * `steps.<project>.task.models` when declared, else the default chain's
 * shared tail (the yaml project default, else the catalog's `default` row).
 * list is non-null exactly when a level governs (present-empty answers []);
 * from names the level ("" when none).
 */
export function taskModels(cfg: WorkspaceConfig | null, project: string, catalog: Catalog): Sourced {
  const pm = cfg?.models?.get(project) ?? null;
  const l = pm?.get(TaskKey);
  if (l !== undefined) return { list: l, from: `steps.${project}.${TaskKey}.models` };
  return projectDefault(pm, catalog, project);
}

/**
 * MissingTaskModelsError: the refusal naming every key a task spawn of
 * project needs one of (there is no hardcoded model).
 */
export function missingTaskModelsError(project: string): Error {
  return new Error(
    `task model candidates for project ${goQuote(project)} are not configured: set steps.${project}.${TaskKey}.models or fall back to steps.${project}.${DefaultKey}.models or the Host catalog's ${catalogSource(DefaultTierName)} (\`pf config set ${catalogSource(DefaultTierName)} '["<harness>:<model>"]' --host\`; there is no default model)`,
  );
}

/**
 * projectDefault: the default chain's shared tail — the yaml's
 * `steps.<project>.default.models` (present-empty governs), else the
 * catalog's `default` row (a copy), else nothing.
 */
function projectDefault(pm: Lists, catalog: Catalog, project: string): Sourced {
  const l = pm?.get(DefaultKey);
  if (l !== undefined) return { list: l, from: `steps.${project}.${DefaultKey}.models` };
  const row = catalog?.get(DefaultTierName);
  if (row !== undefined && row.length > 0) return { list: [...row], from: catalogSource(DefaultTierName) };
  return { list: null, from: '' };
}

/**
 * ComposeCandidates: the per-step effective candidate lists of one claim of
 * project with no overlay and no catalog; an entry for every step whose
 * composed list is non-null (present-empty included); null when none.
 * manual is the work item's `pf submit --models` list (null/empty = none).
 */
export function composeCandidates(fm: Lane | null, cfg: WorkspaceConfig | null, project: string, manual: readonly string[] | null): Map<string, string[]> | null {
  return composeCandidatesWithTier(fm, cfg, project, manual, {}, null).lists;
}

/**
 * DefaultTierName: the catalog's mainline tier (the row a step without a
 * tier and the task lane fall to); in the overlay it means "unset".
 */
export const DefaultTierName = 'default';

/**
 * TierFallback: one step whose overlay tier did not expand ("missing" from
 * the catalog or "empty" there); the step composes from nextSource.
 */
export interface TierFallback {
  step: string;
  tier: string;
  reason: string;
  nextSource: string;
  scope: string;
}

/** Go's ov.Steps[id]: an own entry only (an Object.prototype name is no step). */
function overlayEntry(ov: StepOverrides, id: string): StepOverride | null {
  const steps = ov.steps;
  if (steps === undefined || steps === null || !Object.hasOwn(steps, id)) return null;
  return steps[id] ?? null;
}

/**
 * overlayTier: one step's overlay tier — the catalog-expanded list when it
 * governs, else the reason it did not ("missing"/"empty"), else nothing (no
 * tier, a cleared tier, or `default`).
 */
function overlayTier(e: StepOverride | null, catalog: Catalog): { list: string[] | null; governs: boolean; fallback: string } {
  const tier = e?.tier ?? '';
  if (e === null || e.tier_cleared === true || tier === '' || tier === DefaultTierName) return { list: null, governs: false, fallback: '' };
  const row = catalog?.get(tier);
  if (row !== undefined && row.length > 0) return { list: [...row], governs: true, fallback: '' };
  if (row !== undefined) return { list: null, governs: false, fallback: 'empty' };
  return { list: null, governs: false, fallback: 'missing' };
}

/** The overlay's explicit chain when it has one (len > 0). */
function overlayModels(e: StepOverride | null): string[] | null {
  const m = e?.models;
  return m !== undefined && m !== null && m.length > 0 ? m : null;
}

/**
 * ComposeCandidatesWithTier: the dispatch-time composition with the Host
 * catalog — an overlay chain, else an overlay tier the catalog declares and
 * fills, else the manual list and every yaml/catalog/bundle level. A tier the
 * catalog lacks (or declares empty) falls through and is answered as a
 * TierFallback (null when none).
 */
export function composeCandidatesWithTier(
  fm: Lane | null, cfg: WorkspaceConfig | null, project: string, manual: readonly string[] | null, ov: StepOverrides, catalog: Catalog,
): { lists: Map<string, string[]> | null; fallbacks: TierFallback[] | null } {
  if (fm === null || fm.steps.length === 0) return { lists: null, fallbacks: null };
  const { pm, pt } = projectLists(cfg, project);
  const out = new Map<string, string[]>();
  let fallbacks: TierFallback[] | null = null;
  for (const s of fm.steps) {
    const e = overlayEntry(ov, s.id);
    const chain = overlayModels(e);
    if (chain !== null) {
      out.set(s.id, [...chain]);
      continue;
    }
    const t = overlayTier(e, catalog);
    if (t.governs) {
      out.set(s.id, t.list!);
      continue;
    }
    const below = composeBelow(fm, pm, pt, catalog, s, project, manual);
    if (below.list !== null) out.set(s.id, below.list);
    if (t.fallback !== '') {
      fallbacks ??= [];
      fallbacks.push({ step: s.id, tier: e!.tier!, reason: t.fallback, nextSource: below.from, scope: 'composition' });
    }
  }
  return { lists: out.size === 0 ? null : out, fallbacks };
}

/**
 * TieredModelSource: one step's effective chain with the layer it came from
 * (the override view): fromOverlay when an overlay aspect governed,
 * tierGoverns when it was the expanded tier, tierFallback why a set tier did
 * not expand.
 */
export interface TieredModelSource {
  models: string[] | null;
  source: string;
  fromOverlay: boolean;
  tierGoverns: boolean;
  tierFallback: string;
}

/**
 * StepModelSourcesWithTier: the override view's source labelling, overlay
 * aspects first, then the manual/yaml/catalog/bundle layers; an entry for
 * every step (null for no lane or no steps).
 */
export function stepModelSourcesWithTier(
  fm: Lane | null, cfg: WorkspaceConfig | null, project: string, manual: readonly string[] | null, ov: StepOverrides, catalog: Catalog,
): Map<string, TieredModelSource> | null {
  if (fm === null || fm.steps.length === 0) return null;
  const { pm, pt } = projectLists(cfg, project);
  const out = new Map<string, TieredModelSource>();
  for (const s of fm.steps) {
    const e = overlayEntry(ov, s.id);
    const chain = overlayModels(e);
    if (chain !== null) {
      out.set(s.id, { models: [...chain], source: 'step override', fromOverlay: true, tierGoverns: false, tierFallback: '' });
      continue;
    }
    const t = overlayTier(e, catalog);
    if (t.governs) {
      out.set(s.id, { models: t.list, source: 'step override tier ' + e!.tier!, fromOverlay: true, tierGoverns: true, tierFallback: '' });
      continue;
    }
    const below = composeBelow(fm, pm, pt, catalog, s, project, manual);
    out.set(s.id, { models: below.list, source: below.from, fromOverlay: false, tierGoverns: false, tierFallback: t.fallback });
  }
  return out;
}

/** composeBelow: one step below the overlay — the manual list, else composeStepFrom. */
function composeBelow(fm: Lane, pm: Lists, pt: Lists, catalog: Catalog, s: Step, project: string, manual: readonly string[] | null): Sourced {
  if (manual !== null && manual.length > 0) return { list: [...manual], from: 'pf submit --models' };
  return composeStepFrom(fm, pm, pt, catalog, s, project, '');
}

/**
 * ComposeStepParams: per step of lane that declares params, each declared
 * name to its lane default overridden by the project's
 * steps.<project>.<step>.params value (null when no step declares params).
 */
export function composeStepParams(lane: Lane | null, cfg: WorkspaceConfig | null, project: string): Map<string, Map<string, string>> | null {
  const src = stepParamSources('', lane, cfg, project);
  if (src === null) return null;
  const out = new Map<string, Map<string, string>>();
  for (const [id, params] of src) {
    const m = new Map<string, string>();
    for (const [name, p] of params) m.set(name, p.value);
    out.set(id, m);
  }
  return out;
}

/** Go's e.Params[name] over the decoded record (own entries only). */
function paramEntries(e: StepOverride): [string, ParamOverride | null][] {
  const ps = e.params;
  if (ps === undefined || ps === null) return [];
  return Object.keys(ps).map((name) => [name, ps[name] ?? null]);
}

/**
 * ComposeStepParamsWithOverlay: ComposeStepParams with the work item's
 * overlay on top — a set (not cleared) overlay value of a declared param
 * governs; an undeclared one governs nothing.
 */
export function composeStepParamsWithOverlay(lane: Lane | null, cfg: WorkspaceConfig | null, project: string, ov: StepOverrides): Map<string, Map<string, string>> | null {
  const out = composeStepParams(lane, cfg, project);
  for (const [id, params] of out ?? []) {
    const e = overlayEntry(ov, id);
    if (e === null) continue;
    for (const [name, p] of paramEntries(e)) {
      if (params.has(name) && p !== null && p.cleared !== true) params.set(name, p.value ?? '');
    }
  }
  return out;
}

/** StepParamSource: one param's value and the level it came from. */
export interface StepParamSource {
  value: string;
  source: string;
}

/**
 * StepParamSources: ComposeStepParams naming each value's level —
 * `steps.<project>.<step>.params.<name>` or `bundle <lane> step <step>
 * params.<name>` (null for no lane or no step declaring params).
 */
export function stepParamSources(bundle: string, lane: Lane | null, cfg: WorkspaceConfig | null, project: string): Map<string, Map<string, StepParamSource>> | null {
  if (lane === null) return null;
  const pp = cfg?.params?.get(project);
  let out: Map<string, Map<string, StepParamSource>> | null = null;
  for (const s of lane.steps) {
    if (s.params === null || s.params.size === 0) continue;
    const params = new Map<string, StepParamSource>();
    for (const [name, def] of s.params) {
      const v = pp?.get(s.id)?.get(name);
      if (v !== undefined) params.set(name, { value: v, source: `steps.${project}.${s.id}.params.${name}` });
      else params.set(name, { value: def, source: `bundle ${bundle} step ${s.id} params.${name}` });
    }
    out ??= new Map();
    out.set(s.id, params);
  }
  return out;
}

/** projectLists: the claimed project's yaml step lists and tier lists (null when none). */
function projectLists(cfg: WorkspaceConfig | null, project: string): { pm: Lists; pt: Lists } {
  if (cfg === null) return { pm: null, pt: null };
  return { pm: cfg.models?.get(project) ?? null, pt: cfg.tiers?.get(project) ?? null };
}

/**
 * composeStepFrom: the one resolver of a step below the overlay and the
 * manual list, naming the level ("" when none applies): the yaml step key >
 * (a tiered step) the yaml tier list > the catalog's tier row > the lane tier
 * list > the step's model_candidates > the project default (yaml, then the
 * catalog's `default` row) > the lane's defaults.model_candidates. A lane
 * list of placeholders only is undeclared.
 */
function composeStepFrom(fm: Lane, pm: Lists, pt: Lists, catalog: Catalog, s: Step, project: string, bundle: string): Sourced {
  const own = pm?.get(s.id);
  if (own !== undefined) return { list: own, from: `steps.${project}.${s.id}.models` };
  if (s.modelTier !== '') {
    const yt = pt?.get(s.modelTier);
    if (yt !== undefined) return { list: yt, from: `${TiersKey}.${project}.${s.modelTier}.models` };
    const row = catalog?.get(s.modelTier);
    if (row !== undefined && row.length > 0) return { list: [...row], from: catalogSource(s.modelTier) };
  }
  const lt = fm.tierCandidates(s);
  if (lt !== null && !placeholdersOnly(lt)) return { list: lt, from: `bundle ${bundle} step ${s.id} model_tier ${s.modelTier} (defaults.tiers)` };
  if (s.modelCandidates !== null && !placeholdersOnly(s.modelCandidates)) return { list: s.modelCandidates, from: `bundle ${bundle} step ${s.id} model_candidates` };
  const d = projectDefault(pm, catalog, project);
  if (d.from !== '') return d;
  if (fm.defaults !== null && fm.defaults.modelCandidates !== null) return { list: fm.defaults.modelCandidates, from: `bundle ${bundle} defaults.model_candidates` };
  return { list: null, from: '' };
}

/** catalogSource: the label of a catalog row, its config key `step_tiers.<tier>`. */
function catalogSource(tier: string): string {
  return 'step_tiers.' + tier;
}

/** PlaceholderPrefix opens a placeholder model name (`<harness>:example-…`). */
export const PlaceholderPrefix = 'example-';

/** IsPlaceholder: whether a candidate names a placeholder model (an unparseable one does not). */
export function isPlaceholder(candidate: string): boolean {
  let model: string;
  try {
    model = parseCandidate(candidate).model;
  } catch {
    return false;
  }
  return model.startsWith(PlaceholderPrefix);
}

/** placeholdersOnly: whether a non-empty list is placeholders only. */
function placeholdersOnly(list: readonly string[]): boolean {
  return list.length > 0 && list.every(isPlaceholder);
}

/**
 * StepResolution: one step's resolved candidate list and its level (the
 * doctor's resolution table); Go's json tags: project, bundle, step,
 * models,omitempty, models_from,omitempty.
 */
export interface StepResolution {
  project: string;
  bundle: string;
  step: string;
  models: string[] | null;
  modelsFrom: string;
}

/**
 * StepResolution.Harnesses: the distinct harnesses of the resolved
 * candidates in candidate order ([pi] for no or an empty list); an
 * unparseable candidate throws (an internal inconsistency).
 */
export function stepResolutionHarnesses(r: StepResolution): string[] {
  const out: string[] = [];
  const models = r.models ?? [];
  for (let i = 0; i < models.length; i++) {
    let h: string;
    try {
      h = parseCandidate(models[i]!).harness;
    } catch (err) {
      throw new WrappedError(`${r.project}/${r.bundle}/${r.step}: candidate ${i} (${r.modelsFrom}): `, err);
    }
    if (!out.includes(h)) out.push(h);
  }
  return out.length === 0 ? [Pi] : out;
}

/**
 * ResolveSteps: every step of one lane for one project, below the overlay
 * (manual list, else composeStepFrom), for the views with no work item
 * (`pf workflows`, `pf doctor`); null for no lane.
 */
export function resolveSteps(bundle: string, fm: Lane | null, cfg: WorkspaceConfig | null, project: string, manual: readonly string[] | null, catalog: Catalog): StepResolution[] | null {
  if (fm === null) return null;
  const { pm, pt } = projectLists(cfg, project);
  return fm.steps.map((s) => {
    const r = manual !== null && manual.length > 0 ? { list: [...manual], from: 'pf submit --models' } : composeStepFrom(fm, pm, pt, catalog, s, project, bundle);
    return { project, bundle, step: s.id, models: r.list, modelsFrom: r.from };
  });
}

/**
 * Bundles: the lanes of the set (name → lane), or only the named one; a lane
 * the loader refuses is in bad instead (keyed by name; a shadowed user lane
 * by its directory); a name the set lacks is in neither. An unreadable lane
 * root throws (Go's third return).
 */
export function bundles(set: LaneSet, bundle: string): { lanes: Map<string, Lane>; bad: Map<string, Error> } {
  const lanes = new Map<string, Lane>();
  const bad = new Map<string, Error>();
  if (bundle !== '') {
    const r = set.load(bundle);
    if (r.error !== null) bad.set(bundle, r.error);
    else if (r.lane !== null) lanes.set(bundle, r.lane);
    return { lanes, bad };
  }
  for (const sl of set.lanes()) {
    const key = sl.shadowed ? sl.dir : sl.name;
    const err = asLoadError(sl.dir, sl.errors);
    if (err !== null) {
      bad.set(key, err);
      continue;
    }
    lanes.set(key, sl.lane!);
  }
  return { lanes, bad };
}

/**
 * NormalizeModels: a manual `--models` list validated — non-empty, every
 * entry a `<harness>:<model>` candidate, no duplicates — in canonical form
 * (throws the refusal).
 */
export function normalizeModels(list: readonly string[] | null): string[] {
  if (list === null || list.length === 0) throw new Error('models list is empty');
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of list) {
    if (trimSpace(m) === '') throw new Error('models list has an empty candidate');
    const c = normalizeCandidate(m);
    if (seen.has(c)) throw new Error(`models list repeats ${goQuote(c)}`);
    seen.add(c);
    out.push(c);
  }
  return out;
}
