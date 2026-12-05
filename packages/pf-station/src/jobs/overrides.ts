// overrides.ts — the step-overlay face (polyforge#286 dev.29 E2). Go: internal/polyforge/daemon/overrides.go.
//
//   GET  /jobs/{wi}/overrides   the per-step overlay view
//   POST /jobs/{wi}/overrides   one change, one action (models, clear_models, tier, clear_tier, skip, param,
//                               clear_param), applied through the runtime's actor (RuntimeFacade.applyStepOverride)
//
// Reach: the view is a read any local peer may make, a step or task agent included (the guard passes a GET); the
// write is refused to a step or task token by the guard (DAEMON-403) — the user face only.

import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { EngineResponse } from '@polyforge/pf-cli/kernel';
import { ERROR_CODES, GoRawJSON, compareKeys, decode, go, marshal, protocol, type GoType, type api } from '@polyforge/pf-core/contract';
import { CapsuleJSON, DirWorkflows, ExecutionJSON, Identity, StepDone, StepInProgress, StepPending, StepSkipped, readStepOverrides } from '@polyforge/pf-core/capsule';
import type { capsule, config } from '@polyforge/pf-core';
import { DefaultTierName, Pi, normalizeModels, parseCandidate, stepModelSourcesWithTier, stepTierNameProblem, type TieredModelSource } from '@polyforge/pf-core/config';
import * as gostd from '@polyforge/pf-core/gostd';
import { WorkflowFile, load as loadLane, paramValueProblem, type Lane, type Step as LaneStep } from '@polyforge/pf-core/workflow';
import { PfError } from '@polyforge/pf-core/errors';
import { effectiveSkips, loadWorkflowGraph, readSkippedSteps, type StepSpec, type Workflow } from '@polyforge/pf-engine/driver/state';
import {
  OverridePostureBlocked,
  OverridePosturePaused,
  OverridePostureQueued,
  OverridePostureRunning,
  StatePaused,
  StateRunning,
  StepParamAttr,
  StepParamsKey,
  mergedStepOverrides,
  stepParamsOfAttrs,
  type PendingAspects,
} from '@polyforge/pf-engine/runtime/state';
import type { runtime } from '@polyforge/pf-engine/seams';
import { answerError, answerErrorOf, answerJSON, type RouteHandler } from '../routes/index.ts';
import { decodeStrict } from './body.ts';
import { StatusBlocked, StatusPaused, StatusQueued, errText, laneOf, resolveWI } from './daemon.ts';
import { ctxOf, type JobsCell, type JobsDeps, type JobsEngine } from './deps.ts';
import { queuedLaneOf, queuedOverrideView } from './paramsview.ts';
import { loadExecution, readExecutionFile } from './watchsnap.ts';

/** The overlay source labels (protocol.OverrideStepView.source). */
export const overrideSource = 'step override';
export const overrideSourcePend = 'step override (pending)';

/** Go modelEffectNextDispatch: the models/tier overlay's effect scope (polyforge#270). */
export const modelEffectNextDispatch = 'next_dispatch';

/** Go overrideScene: the posture a work item resolves to, with its scene (capsule dir) and bundle name. */
export interface OverrideScene {
  posture: string;
  capsuleDir: string;
  bundle: string;
  /** the scene's execution record once read (execOf caches it); undefined = not read yet */
  exec?: capsule.Execution | null;
  live: boolean;
}

/** The Cell services the scene resolution reads. */
export type SceneCell = Pick<JobsCell, 'rt' | 'plan'>;

const conflict = (detail: string) => new PfError(ERROR_CODES.ErrDaemonConflict, detail);
const badInput = (detail: string) => new PfError(ERROR_CODES.ErrDaemonBadInput, detail);

/**
 * Go resolveOverrideScene: the work item's posture on this Cell — a live running job, a retained paused record, a
 * queued work item (the attrs face), or the sealed scene of a work item no job holds (blocked, or paused with its
 * record gone). Throws a PfError: 409 for a transient or terminal state, 404 when no scene is here.
 */
export async function resolveOverrideScene(
  cell: SceneCell,
  wi: string,
  item: api.WorkItem | null,
  engine: Pick<JobsEngine, 'pathName'>,
): Promise<OverrideScene> {
  const ji = cell.rt.info(wi);
  if (ji !== null) {
    if (ji.state === StateRunning) return { posture: OverridePostureRunning, capsuleDir: ji.capsuleDir, bundle: ji.bundleName, live: true };
    if (ji.state === StatePaused) return { posture: OverridePosturePaused, capsuleDir: ji.capsuleDir, bundle: ji.bundleName, live: true };
    throw conflict(`${wi} is ${ji.state} on this daemon right now; try again in a moment`);
  }
  // polyforge#79: a QUEUED work item takes the attrs face — never a local scene, not even one an earlier claim left
  if (item !== null && item.status === StatusQueued) {
    return { posture: OverridePostureQueued, capsuleDir: '', bundle: item.bundle_name ?? '', live: false };
  }
  // no job here: the sealed scene of the last close (a blocked or long-paused work item), located the answer path's way
  const [ex, dir] = await loadExecution(cell, wi, item, engine.pathName);
  if (dir === '') {
    throw new PfError(
      ERROR_CODES.ErrDaemonNotFound,
      `${wi} is not running on this daemon and holds no capsule of it here; set the overlay on the machine that runs it`,
    );
  }
  // only a work item that will be claimed again takes the change: a blocked one, or a paused one whose record went
  if (item === null || (item.status !== StatusBlocked && item.status !== StatusPaused)) {
    const status = item === null ? 'unknown to aihub' : item.status;
    throw conflict(`${wi} is ${status}: the overlay is for a work item that runs again (running, paused or blocked)`);
  }
  const idn = await capsuleIdentityOf(dir);
  return { posture: OverridePostureBlocked, capsuleDir: dir, bundle: idn.bundle_name ?? '', exec: ex, live: false };
}

/** Go capsuleIdentityOf: a capsule's capsule.json; a torn or absent one answers the zero identity. */
export async function capsuleIdentityOf(dir: string): Promise<capsule.Identity> {
  let raw: string;
  try {
    raw = await readFile(join(dir, CapsuleJSON), 'utf8');
  } catch {
    return {};
  }
  try {
    return decode(Identity, raw) ?? {};
  } catch {
    // Go `_ = json.Unmarshal(raw, &idn)`: what decoded before the defect stays; the TS decoder answers none of it
    return {};
  }
}

/** Go (*overrideScene).execOf: the scene's execution record (null when absent or torn), read once. */
export async function execOf(scene: OverrideScene): Promise<capsule.Execution | null> {
  if (scene.exec !== undefined && scene.exec !== null) return scene.exec;
  scene.exec = await readExecutionFile(join(scene.capsuleDir, ExecutionJSON));
  return scene.exec;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** The scene's lane snapshot directory (capsule workflows/<bundle>). */
function laneDir(scene: OverrideScene): string {
  return join(scene.capsuleDir, DirWorkflows, scene.bundle);
}

/** Go (*overrideScene).laneGraph: the scene's lane graph (the step declarations); throws DAEMON-409. */
export async function laneGraph(scene: OverrideScene): Promise<Workflow> {
  const dir = laneDir(scene);
  if (!(await exists(join(dir, WorkflowFile)))) {
    throw conflict(`the capsule's lane snapshot of ${scene.bundle} does not read here; the overlay needs it (the step declarations)`);
  }
  try {
    return await loadWorkflowGraph(dir);
  } catch (err) {
    throw conflict(errText(err));
  }
}

/** Go (*overrideScene).statusOf: the step's recorded status ("" when absent). */
export async function statusOf(scene: OverrideScene, step: string): Promise<string> {
  const ex = await execOf(scene);
  const steps = ex?.steps;
  if (!steps || !Object.hasOwn(steps, step)) return '';
  return steps[step]?.status ?? '';
}

/** Go laneSnapshotOf: the scene's lane parsed for the source labelling; null when it does not read. */
export async function laneSnapshotOf(scene: OverrideScene): Promise<Lane | null> {
  const dir = laneDir(scene);
  if (!(await exists(join(dir, WorkflowFile)))) return null;
  const { lane, errors } = loadLane(dir);
  if (lane === null && errors.length > 0) return null;
  return lane;
}

/** Go laneProject: the project the source labelling composes for (the item's, else the capsule's). */
export async function laneProject(item: api.WorkItem | null, scene: OverrideScene): Promise<string> {
  if (item !== null && item.project !== '') return item.project;
  return (await capsuleIdentityOf(scene.capsuleDir)).project ?? '';
}

/** Go fillRow: one overlay entry's aspects onto a view row. */
export function fillRow(row: protocol.OverrideStepView, e: capsule.StepOverride | null): void {
  if (e === null) return;
  if (e.models !== undefined && e.models !== null) {
    row.models = e.models;
    row.models_by = e.models_by ?? '';
    row.models_at = e.models_at ?? '';
  }
  if (e.models_cleared) {
    // the pending clear tombstone: the sealed chain no longer governs
    row.models = null;
    row.models_by = '';
    row.models_at = '';
  }
  if ((e.tier ?? '') !== '' && !e.tier_cleared) {
    row.tier = e.tier;
    row.tier_by = e.tier_by ?? '';
    row.tier_at = e.tier_at ?? '';
  }
  if (e.skip !== undefined && e.skip !== null) {
    row.skip = e.skip;
    row.skip_by = e.skip_by ?? '';
    row.skip_at = e.skip_at ?? '';
  }
  // the param overrides only (a cleared param overrides nothing), by name — never the final value
  for (const [name, p] of Object.entries(e.params ?? {})) {
    if (p && !p.cleared) (row.params ??= []).push({ name, value: p.value ?? '', by: p.by ?? '', at: p.at ?? '' });
  }
  row.params?.sort((a, b) => compareKeys(a.name, b.name));
}

const noAspects: PendingAspects = { models: false, tier: false, skip: false, params: false };

/**
 * Go fillEffective: one step's effective chain, its source label and a failed tier's reason onto the row
 * (polyforge#81); the pending record's own aspects are labelled "(pending)".
 */
export function fillEffectiveRow(
  row: protocol.OverrideStepView,
  ov: capsule.StepOverrides,
  a: PendingAspects,
  sources: Map<string, TieredModelSource> | null,
): void {
  const src = sources?.get(row.id);
  if (src === undefined) return;
  row.effective = src.models;
  row.source = src.source;
  row.tier_fallback = src.tierFallback;
  if (!src.fromOverlay) return;
  if (src.tierGoverns && a.tier) {
    const e = ov.steps?.[row.id];
    if (e) row.source = overrideSourcePend + ' tier ' + (e.tier ?? '');
  } else if (!src.tierGoverns && a.models) {
    row.source = overrideSourcePend;
  }
}

/** A Map of the facade's pending entries as the merge reads them. */
export function pendingRecord(m: Map<string, capsule.StepOverride> | null): Record<string, capsule.StepOverride | null> | null {
  return m === null ? null : Object.fromEntries(m);
}

/** rt.loadWorkspace with Go's `cfg, _ :=`: a refusal composes as no yaml. */
async function workspaceOf(rt: runtime.RuntimeFacade, project: string): Promise<config.WorkspaceConfig | null> {
  try {
    return await rt.loadWorkspace(project);
  } catch {
    return null;
  }
}

/** Go overrideView: the per-step overlay view of wi. */
export async function overrideView(cell: JobsCell, wi: string, item: api.WorkItem | null, engine: JobsEngine): Promise<protocol.OverrideView> {
  const scene = await resolveOverrideScene(cell, wi, item, engine);
  // polyforge#79: a queued work item owns no capsule here — its view composes from this machine's lane set
  if (scene.posture === OverridePostureQueued) return queuedOverrideView(cell, wi, item!, scene);
  const wf = await laneGraph(scene);
  // the capsule's overlay record, and (parked) the pending entries merged over it by the claim's own rule
  let ov: capsule.StepOverrides;
  try {
    ov = await readStepOverrides(scene.capsuleDir);
  } catch {
    ov = { steps: {} };
  }
  const pending = scene.live ? null : pendingRecord(await cell.rt.pendingStepOverrides(wi));
  const merged = mergedStepOverrides(ov, pending);
  ov = merged.ov;
  // the effective chain and its source: overlay aspects first, below them the manual/yaml/bundle layers (polyforge#81)
  let sources: Map<string, TieredModelSource> | null = null;
  const lane = await laneSnapshotOf(scene);
  if (lane !== null) {
    const project = await laneProject(item, scene);
    const cfg = await workspaceOf(cell.rt, project);
    sources = stepModelSourcesWithTier(lane, cfg, project, await cell.rt.manualModels(wi), ov, cell.rt.stepTiersCatalog());
  }
  const out: protocol.OverrideView = { work_item: wi, posture: scene.posture, steps: [] };
  for (const spec of wf.steps) {
    const row: protocol.OverrideStepView = { id: spec.id, skippable: spec.skippable === true, status: await statusOf(scene, spec.id), can_override_models: false };
    fillRow(row, ov.steps?.[spec.id] ?? null);
    const a = merged.applied.get(spec.id) ?? noAspects;
    row.pending = a.models || a.tier || a.skip || a.params;
    fillEffectiveRow(row, ov, a, sources);
    [row.can_override_models, row.model_override_reason] = await modelOverlayFace(scene, wf, spec.id);
    // a step with no next dispatch never claims one (review r1#4)
    if (row.can_override_models) row.model_effect_scope = modelEffectNextDispatch;
    out.steps!.push(row);
  }
  return out;
}

/** Go modelOverlayChange: the change is one of the two model aspects a step's next dispatch takes (polyforge#270). */
function modelOverlayChange(req: protocol.OverrideWriteRequest): boolean {
  return (req.models !== undefined && req.models !== null) || req.clear_models === true || (req.tier ?? '') !== '' || req.clear_tier === true;
}

/** Go modelOverlayFace: whether a models/tier write on step is accepted now, and the reason when it is not. */
export async function modelOverlayFace(scene: OverrideScene, wf: Workflow, step: string): Promise<[ok: boolean, why: string]> {
  if (wf.futureDispatchable(step, await execOf(scene), await effectiveSkips(scene.capsuleDir))) return [true, ''];
  return [
    false,
    `step ${step} will not be dispatched again from the work item's current position (no runnable later step can rewind to it): the model overlay is for a step that runs again`,
  ];
}

/** Go appendOverrideNote: the write's note with one more line. */
function appendOverrideNote(note: string, more: string): string {
  return note === '' ? more : note + ' ' + more;
}

/** Go wfStep: the workflow's step spec by id (null when absent). */
function wfStep(wf: Workflow, id: string): StepSpec | null {
  return wf.steps.find((s) => s.id === id) ?? null;
}

/** Go lastAgentStepOf: the last step the workflow still dispatches (null when empty or everything is skipped). */
function lastAgentStepOf(wf: Workflow): StepSpec | null {
  for (let i = wf.steps.length - 1; i >= 0; i--) if (wf.steps[i]!.skipped !== true) return wf.steps[i]!;
  return null;
}

/**
 * Go guardWrapAttrs: refuses a skip whose wrap attrs would strand — the step declares wrap_attrs and every step
 * before it already finished, so nothing that could register the moved attrs will run again.
 */
async function guardWrapAttrs(scene: OverrideScene, wf: Workflow, spec: StepSpec): Promise<void> {
  if ((spec.wrapAttrs ?? []).length === 0) return;
  for (const s of wf.steps) {
    if (s.id === spec.id) break;
    const st = await statusOf(scene, s.id);
    if (st !== StepDone && st !== StepSkipped) return; // something before it still runs: the attrs move to it
  }
  throw conflict(
    `skipping step ${spec.id} now would strand its wrap attrs (${spec.wrapAttrs![0]}): everything before it already finished, so no later step can register them — skip it earlier, or let it run`,
  );
}

/**
 * Go guardStartedLastStep: refuses a skip that would move the lane's last-agent-step onto a step that already
 * started (polyforge#47 AC1).
 */
async function guardStartedLastStep(scene: OverrideScene, wf: Workflow, spec: StepSpec): Promise<void> {
  const skips = await effectiveSkips(scene.capsuleDir);
  const base = lastAgentStepOf(wf.withSkipped(skips));
  if (base === null) return; // an empty lane: nothing runs, guardWrapAttrs owns the attrs
  let set = skips ?? [];
  if (!set.includes(spec.id)) set = [...set, spec.id];
  const after = lastAgentStepOf(wf.withSkipped(set));
  if (after === null || after.id === base.id) return; // the skip strands no last-step obligation
  const st = await statusOf(scene, after.id);
  if (st === StepInProgress || st === StepDone) {
    throw conflict(
      `skipping step ${spec.id} now would make step ${after.id} the lane's last step, but ${after.id} already started (its status is ${st}): the last-step obligations were settled at its dispatch — skip ${spec.id} before ${after.id} starts, or let ${spec.id} run`,
    );
  }
}

/** Go sortedStepTiers: a catalog's tier names in order. */
function sortedStepTiers(catalog: ReadonlyMap<string, readonly string[]>): string[] {
  return [...catalog.keys()].sort(compareKeys);
}

/** Go tierWriteProblem: the refusal a written capability tier takes (the lane tier grammar, then the catalog); null = accepted. */
export function tierWriteProblem(rt: Pick<runtime.RuntimeFacade, 'stepTiersCatalog'>, name: string): PfError | null {
  const why = stepTierNameProblem(name);
  if (why !== '') return badInput('tier: ' + why);
  const catalog = rt.stepTiersCatalog();
  if (catalog !== null && catalog.has(name)) return null;
  if (catalog === null || catalog.size === 0) {
    return badInput(
      "tier: the Host [step_tiers] catalog is empty — set step_tiers.<tier> with `pf config set step_tiers.<tier> '[\"<harness>:<model>\"]' --host` first, or clear the tier (`--clear-tier`)",
    );
  }
  return badInput(
    `tier: the Host [step_tiers] catalog declares no tier ${gostd.goQuote(name)} — its tiers are ${sortedStepTiers(catalog).join(', ')}; set one of them or clear the tier (\`--clear-tier\`)`,
  );
}

/** The models.json shape piModelsAcceptable reads (Go: an anonymous struct; any other JSON kind refuses the file). */
interface ModelsDocT {
  providers?: Record<string, { models?: ({ id?: string } | null)[] | null } | null> | null;
}
const ModelsDoc = go.struct<ModelsDocT>('', () => [
  go.field(
    'providers',
    go.map(
      go.struct('', () => [go.field('models', go.slice(go.struct('', () => [go.field('id', go.string)])))]),
    ),
  ),
]);

/**
 * Go piModelsAcceptable: the pi model ids the Cell's step agent may run, from <harnessRoot>/step-agent/models.json
 * (`<provider>/<id>`, and the bare id when exactly one provider declares it); missing or unparsable = empty.
 */
export async function piModelsAcceptable(harnessRoot: string): Promise<Set<string>> {
  const out = new Set<string>();
  let raw: string;
  try {
    raw = await readFile(join(harnessRoot, 'step-agent', 'models.json'), 'utf8');
  } catch {
    return out;
  }
  let doc: ModelsDocT;
  try {
    doc = decode(ModelsDoc, raw) ?? {};
  } catch {
    return out;
  }
  const bare = new Map<string, number>();
  for (const [prov, p] of Object.entries(doc.providers ?? {})) {
    for (const m of p?.models ?? []) {
      const id = m?.id ?? '';
      if (id === '') continue;
      out.add(prov + '/' + id);
      bare.set(id, (bare.get(id) ?? 0) + 1);
    }
  }
  for (const [id, n] of bare) if (n === 1) out.add(id);
  return out;
}

function answerTyped<T>(t: GoType<T>, v: T): EngineResponse {
  return answerJSON(200, marshal(t, v));
}

/** GET /jobs/{wi}/overrides. */
export function overrideViewRoute(deps: JobsDeps): RouteHandler {
  return async (req) => {
    const { cell, engine } = ctxOf(deps, req);
    let [wi, item] = await resolveWI(cell, req.params['wi']!);
    if (wi === '') wi = req.params['wi']!;
    return answerTyped(protocol.OverrideView, await overrideView(cell, wi, item, engine));
  };
}

/** POST /jobs/{wi}/overrides. */
export function overrideWriteRoute(deps: JobsDeps): RouteHandler {
  return async (req) => {
    const { cell, engine, now } = ctxOf(deps, req);
    const { rt } = cell;
    let [wi, item] = await resolveWI(cell, req.params['wi']!);
    if (wi === '') wi = req.params['wi']!;
    const r = decodeStrict(protocol.OverrideWriteRequest, req.body);
    const step = r.step ?? '';
    if (step === '') return answerError(ERROR_CODES.ErrDaemonBadInput, 'step: the step id is required');
    const hasModels = r.models !== undefined && r.models !== null;
    const hasSkip = r.skip !== undefined && r.skip !== null;
    const hasParam = r.param !== undefined && r.param !== null;
    const actions =
      Number(hasModels) + Number(r.clear_models === true) + Number(hasSkip) + Number(hasParam) + Number((r.clear_param ?? '') !== '') +
      Number((r.tier ?? '') !== '') + Number(r.clear_tier === true);
    if (actions !== 1) {
      return answerError(
        ERROR_CODES.ErrDaemonBadInput,
        'exactly one action per request: models (set), clear_models, tier (set), clear_tier, skip (true/false), param (set) or clear_param',
      );
    }
    const operator = (r.operator ?? '') !== '' ? r.operator! : (req.headers['x-pf-user'] ?? '');
    const scene = await resolveOverrideScene(cell, wi, item, engine);
    // polyforge#79: a queued work item's write is the attrs-key face (params) or the local pending record (tier)
    if (scene.posture === OverridePostureQueued) {
      if ((r.tier ?? '') !== '' || r.clear_tier === true) {
        return answerTyped(protocol.OverrideWriteResult, await queuedTierWrite(cell, req.signal, wi, item!, r, step, operator));
      }
      return answerTyped(protocol.OverrideWriteResult, await queuedParamWrite(cell, wi, item!, r, step, operator, now));
    }
    const wf = await laneGraph(scene);
    const spec = wfStep(wf, step);
    if (spec === null) return answerError(ERROR_CODES.ErrDaemonBadInput, `the lane declares no step ${gostd.goQuote(step)}`);
    // polyforge#81: a written tier is a catalog name — the lane tier grammar, then the Host [step_tiers] catalog
    if ((r.tier ?? '') !== '') {
      const ae = tierWriteProblem(rt, r.tier!);
      if (ae !== null) return answerErrorOf(ae);
    }
    // a param is one the capsule's lane snapshot declares on the step, its value one line within the bound
    if (hasParam || (r.clear_param ?? '') !== '') {
      const name = hasParam ? r.param!.name ?? '' : r.clear_param!;
      if (!(spec.params?.has(name) ?? false)) {
        return answerError(
          ERROR_CODES.ErrDaemonBadInput,
          `the capsule's lane snapshot declares no step param ${gostd.goQuote(name)} on step ${step}: a param is set only where the lane declares it`,
        );
      }
      if (hasParam) {
        const why = paramValueProblem(r.param!.value ?? '');
        if (why !== '') return answerError(ERROR_CODES.ErrDaemonBadInput, `param ${name}: ${why}`);
      }
    }
    const status = await statusOf(scene, step);
    // the write's step-status rule, by posture (polyforge#270): the two model aspects are accepted on any step the
    // lane can still dispatch again; the skip switch and a param keep the old step-status rules
    const modelChange = modelOverlayChange(r);
    if (modelChange) {
      const [ok, why] = await modelOverlayFace(scene, wf, step);
      if (!ok) return answerError(ERROR_CODES.ErrDaemonConflict, why);
    } else if (!hasSkip && (status === StepDone || status === StepSkipped)) {
      return answerError(ERROR_CODES.ErrDaemonConflict, `step ${step} already ran (its status is ${status}): the overlay is for steps that have not started`);
    }
    if (hasSkip) {
      // both directions of the switch are the lane's skippable declaration's
      if (spec.skippable !== true) {
        return answerError(
          ERROR_CODES.ErrDaemonConflict,
          `the lane does not declare step ${step} skippable, so its skip switch cannot be set or cleared mid-run; to let a failed gate of it pass waive it instead (pf answer — the step hands off waive citing your words; waivable gates only)`,
        );
      }
      if (r.skip === true) {
        if (status !== '' && status !== StepPending) {
          return answerError(ERROR_CODES.ErrDaemonConflict, `step ${step} has started (its status is ${status}): the skip switch is for steps that never started`);
        }
        await guardWrapAttrs(scene, wf, spec);
        await guardStartedLastStep(scene, wf, spec);
      } else {
        // an un-skip the effective set would keep anyway is refused naming what it is (polyforge#47 AC2)
        if ((await readSkippedSteps(scene.capsuleDir) ?? []).includes(step)) {
          return answerError(
            ERROR_CODES.ErrDaemonConflict,
            `step ${step} is skipped at the project level (the workspace yaml's skip switch, fixed in this capsule at its first claim), so the per-ticket overlay cannot un-skip it: the project's switch governs the claims made after it changes — skip it on another step, or change the project's switch and file a new ticket`,
          );
        }
        if (status === StepInProgress || status === StepDone) {
          return answerError(ERROR_CODES.ErrDaemonConflict, `step ${step} has started (its status is ${status}): the skip switch is for steps that never started`);
        }
      }
    } else if (!modelChange && status === StepInProgress && scene.live && scene.posture === OverridePostureRunning) {
      return answerError(
        ERROR_CODES.ErrDaemonConflict,
        `step ${step} has a live dispatch (its status is ${status}): only a model chain or a tier is recorded for its next dispatch — the skip switch and a param need a step that has not started, or a parked work item`,
      );
    }
    // the chain's shape, and the pi models' membership in the Cell's step-agent models.json
    let models: string[] | null = r.models ?? null;
    if (hasModels) {
      let norm: string[];
      try {
        norm = normalizeModels(r.models!);
      } catch (e) {
        return answerError(ERROR_CODES.ErrDaemonBadInput, 'models: ' + errText(e));
      }
      const acceptable = await piModelsAcceptable(cell.harnessRoot);
      for (const c of norm) {
        let parsed: { harness: string; model: string };
        try {
          parsed = parseCandidate(c);
        } catch {
          parsed = { harness: '', model: '' };
        }
        if (parsed.harness === Pi && !acceptable.has(parsed.model)) {
          return answerError(
            ERROR_CODES.ErrDaemonBadInput,
            `models: the pi model ${gostd.goQuote(parsed.model)} is not in this Cell's step-agent models.json, so a pi step could not run it — add it there first, then retry`,
          );
        }
      }
      models = norm;
    }
    const ch: runtime.OverrideChange = {
      step,
      operator,
      models,
      clearModels: r.clear_models === true,
      skip: hasSkip ? r.skip! : null,
      param: hasParam ? { name: r.param!.name ?? '', value: r.param!.value ?? '' } : null,
      clearParam: r.clear_param ?? '',
      tier: r.tier ?? '',
      clearTier: r.clear_tier === true,
    };
    if (!scene.live) ch.sealedDir = scene.capsuleDir; // a clear reaches the chain the sealed scene carries
    const out = await rt.applyStepOverride(req.signal, wi, ch);
    // the answer's step row (the scene may have moved — the posture the actor answered is the authority)
    const row: protocol.OverrideStepView = { id: step, skippable: spec.skippable === true, status, can_override_models: false };
    fillRow(row, out.entry);
    [row.can_override_models, row.model_override_reason] = await modelOverlayFace(scene, wf, step);
    if (row.can_override_models) row.model_effect_scope = modelEffectNextDispatch;
    let note = out.note;
    if (out.changed && modelChange) {
      if (status === StepDone) note = appendOverrideNote(note, "the change applies on the step's next dispatch; the round that already ran is unchanged");
      else if (status === StepInProgress) note = appendOverrideNote(note, "the change applies on the step's next dispatch; the live dispatch is not interrupted");
    }
    if (out.changed && out.posture === OverridePostureBlocked) row.pending = true;
    if (out.changed && row.models !== undefined && row.models !== null) {
      row.effective = row.models;
      row.source = row.pending ? overrideSourcePend : overrideSource;
    }
    if (out.changed && (row.tier ?? '') !== '' && (row.models === undefined || row.models === null)) {
      const list = rt.stepTiersCatalog()?.get(row.tier!);
      if (list !== undefined && list.length > 0 && row.tier !== DefaultTierName) {
        row.effective = list;
        row.source = (row.pending ? overrideSourcePend : overrideSource) + ' tier ' + row.tier;
      }
    }
    return answerTyped(protocol.OverrideWriteResult, {
      work_item: wi,
      changed: out.changed,
      posture: out.posture,
      published: out.published,
      note,
      step: row,
    });
  };
}

/** The lane step of id (Go's loop keeps the last match). */
function laneStep(lane: Lane, id: string): LaneStep | null {
  let spec: LaneStep | null = null;
  for (const s of lane.steps) if (s.id === id) spec = s;
  return spec;
}

/**
 * Go queuedTierWrite: one tier change of a QUEUED work item (polyforge#81 Q8 A) — it rides the Cell's local pending
 * override record, so the next claim of the work item on this machine inherits it.
 */
async function queuedTierWrite(
  cell: JobsCell,
  signal: AbortSignal,
  wi: string,
  item: api.WorkItem,
  r: protocol.OverrideWriteRequest,
  step: string,
  operator: string,
): Promise<protocol.OverrideWriteResult> {
  const scene: OverrideScene = { posture: OverridePostureQueued, capsuleDir: '', bundle: item.bundle_name ?? '', live: false };
  const lane = queuedLaneOf(cell, wi, item, scene, "a queued work item's tier is written against its lane");
  const spec = laneStep(lane, step);
  if (spec === null) throw badInput(`the lane declares no step ${gostd.goQuote(step)}`);
  if ((r.tier ?? '') !== '') {
    const ae = tierWriteProblem(cell.rt, r.tier!);
    if (ae !== null) throw ae;
  }
  const out = await cell.rt.applyStepOverride(signal, wi, { step, operator, tier: r.tier ?? '', clearTier: r.clear_tier === true });
  const row: protocol.OverrideStepView = { id: step, skippable: spec.skippable, can_override_models: false };
  fillRow(row, out.entry);
  row.pending = out.changed;
  if (row.pending) row.source = overrideSourcePend;
  // a claim that landed first sends the write to the running capsule: the answer must not pretend otherwise
  let note =
    "queued: the tier rides this daemon's local pending record — the next claim of the work item on this machine carries it into the fresh capsule (a claim on another machine does not inherit it; set it there instead)";
  if (out.posture !== OverridePostureBlocked) {
    note = `the work item was claimed while the write landed (posture ${out.posture}): read the view before you send the change again`;
  }
  return { work_item: wi, changed: out.changed, posture: OverridePostureQueued, published: false, note, step: row };
}

/** The step_params attrs key's whole-key value. */
const StepParamsValue = go.map(go.map(StepParamAttr));

/**
 * Go queuedParamWrite: one param change of a QUEUED work item to the reserved step_params attrs key (polyforge#79):
 * the Cell's machine-signed write, whole-key read-merge-write, judged against the Cell's lane set first. A claim
 * that lands while the write does is detected by the re-read.
 */
async function queuedParamWrite(
  cell: JobsCell,
  wi: string,
  item: api.WorkItem,
  r: protocol.OverrideWriteRequest,
  step: string,
  operator: string,
  now: () => Date,
): Promise<protocol.OverrideWriteResult> {
  const hasParam = r.param !== undefined && r.param !== null;
  if (!hasParam && (r.clear_param ?? '') === '') {
    throw conflict(
      `${wi} is queued: a queued work item takes its params (they ride the work item's attrs until its claim) and its capability tier (it rides this daemon's local pending record) — set the model chain or the skip switch once it runs`,
    );
  }
  const bundle = item.bundle_name ?? '';
  if (bundle === '') throw conflict(`${wi} names no bundle: its params are written against the lane it will run, and the lane is the bundle it names`);
  const lane = laneOf(cell, item.project, bundle);
  if (lane === null) {
    throw conflict(
      `the lane ${bundle} of ${item.project} does not load on this daemon — a queued work item's params are written against its lane (the step declarations); write them on a machine whose lane set has it`,
    );
  }
  const spec = laneStep(lane, step);
  if (spec === null) throw badInput(`the lane declares no step ${gostd.goQuote(step)}`);
  const name = hasParam ? r.param!.name ?? '' : r.clear_param!;
  if (!(spec.params?.has(name) ?? false)) {
    throw badInput(`the lane declares no step param ${gostd.goQuote(name)} on step ${step}: a param is set only where the lane declares it`);
  }
  if (hasParam) {
    const why = paramValueProblem(r.param!.value ?? '');
    if (why !== '') throw badInput(`param ${name}: ${why}`);
  }
  // the whole-key read-merge-write: the current key (this route's own reads resolved the item fresh), the change on a copy
  const merged = new Map<string, Map<string, StepParamAttr>>();
  for (const [s, params] of stepParamsOfAttrs(item.attrs) ?? []) merged.set(s, new Map(params));
  if (hasParam) {
    const value = r.param!.value ?? '';
    // the idempotent no-change success: nothing written
    if (merged.get(step)?.get(name)?.value === value) return queuedParamAnswer(wi, step, spec, merged, false, '', operator);
    if (!merged.has(step)) merged.set(step, new Map());
    // the entry's own write time — the claim merges by it (review r2#1)
    merged.get(step)!.set(name, { value, at: formatNow(now) });
  } else {
    if (!(merged.get(step)?.has(name) ?? false)) return queuedParamAnswer(wi, step, spec, merged, false, '', operator);
    merged.get(step)!.delete(name);
    if (merged.get(step)!.size === 0) merged.delete(step);
  }
  // the last param's clear deletes the key
  const raw = merged.size === 0 ? 'null' : marshal(StepParamsValue, merged);
  const out = await cell.hub.writeAttrs(wi, { key: StepParamsKey, value: new GoRawJSON(raw) });
  let note = 'queued: the params ride the work item\'s step_params attrs key — the claim merges them into its capsule and clears the key once that publish succeeded';
  if (out && out.status !== StatusQueued) {
    // the claim race the write side detects: one re-read says which of the two races it was
    let cur: api.WorkItem | null = null;
    try {
      cur = await cell.hub.getWorkItem(wi);
    } catch {
      cur = null;
    }
    if (cur !== null) {
      note =
        stepParamsOfAttrs(cur.attrs) === null
          ? `the work item was claimed while the write landed (its status is ${cur.status}) and the claim merged the params into its capsule: read them with pf params`
          : `the work item was claimed while the write landed (its status is ${cur.status}) and this change did not reach its capsule: set the param on the running ticket again`;
    } else {
      note = `the work item was claimed while the write landed (its status is ${out.status}): read the view before you send the change again`;
    }
  }
  return queuedParamAnswer(wi, step, spec, merged, true, note, operator);
}

/** Go time.Now().UTC().Format(time.RFC3339Nano) of the injected clock (ms precision: a JS Date's). */
function formatNow(now: () => Date): string {
  return gostd.formatRFC3339NanoUTC(BigInt(now().getTime()) * 1_000_000n);
}

/** Go queuedParamAnswer: the attrs-key write's answer — the step's row carries the params the merged key holds for it. */
function queuedParamAnswer(
  wi: string,
  step: string,
  spec: LaneStep,
  merged: Map<string, Map<string, StepParamAttr>>,
  changed: boolean,
  note: string,
  operator: string,
): protocol.OverrideWriteResult {
  const row: protocol.OverrideStepView = { id: step, skippable: spec.skippable, can_override_models: false };
  const params = merged.get(step);
  for (const name of [...(params?.keys() ?? [])].sort(compareKeys)) {
    (row.params ??= []).push({ name, value: params!.get(name)!.value, by: operator });
  }
  return { work_item: wi, changed, posture: OverridePostureQueued, published: false, note, step: row };
}
