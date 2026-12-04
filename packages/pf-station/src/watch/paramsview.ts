// paramsview.ts — the params read face (polyforge#286 dev.29 E3). Go: internal/polyforge/daemon/paramsview.go
// (polyforge#79) — GET /jobs/{wi}/params -> protocol.ParamsView.
//
// One row per declared step, with every param the lane declares on it and each one's FINAL value and source: the
// per-ticket layer ("step override" — the capsule's overlay record of a claimed work item, merged with the
// Cell-local pending record of a parked one; the reserved step_params attrs key of a queued one), else the project's
// steps.<project>.<step>.params.<name>, else the lane default (bundle <lane> step <step> params.<name>). The overlay
// view (E2's overrides) stays the overlay layer alone, per #78's ruling; this face is the composed one Pi Web's panel
// and work-item detail read through `pf params`. The queued overlay faces both views share (queuedLaneOf,
// queuedOverlayOf, and the overlay view's queuedOverrideView) are E2's.
//
// Reach: a read any caller may make (a step or task agent included), exactly like the overlay view. A queued work
// item holds no capsule: its lane comes from this Cell's lane set (the project's mapped workspace), so the view is
// this Cell's answer — the machine that claims it may compose the project layer differently.

import { capsule, type config } from '@polyforge/pf-core';
import { stepParamSources } from '@polyforge/pf-core/config';
import { marshal, protocol, type api } from '@polyforge/pf-core/contract';
import { OverridePostureQueued, mergedStepOverrides } from '@polyforge/pf-engine/runtime/state';
import { answerErrorOf, answerJSON, type RouteHandler } from '../routes/index.ts';
import { overrideSource, type OverrideScene } from '../jobs/index.ts';
import { contextOf, type WatchCtx, type WatchDeps } from './deps.ts';

type Below = Map<string, Map<string, config.StepParamSource>> | null;

/** Go paramsViewRoute: GET /jobs/{wi}/params, the per-step params face (the final values and their sources). */
export function paramsViewRoute(deps: WatchDeps): RouteHandler {
  return async (req) => {
    const ctx = contextOf(deps, req.cell);
    let [wi, item] = await ctx.fns.resolveWI(ctx.cell, req.params.wi!);
    if (wi === '') wi = req.params.wi!;
    try {
      return answerJSON(200, marshal(protocol.ParamsView, await paramsView(ctx, wi, item)));
    } catch (e) {
      return answerErrorOf(e);
    }
  };
}

/** Go paramsView: the composed view of a claimed (running, paused or blocked) or queued work item. */
export async function paramsView(ctx: WatchCtx, wi: string, item: api.WorkItem | null): Promise<protocol.ParamsView> {
  const { cell, fns } = ctx;
  const scene = await fns.resolveOverrideScene(cell, wi, item, fns);
  if (scene.posture === OverridePostureQueued) return queuedParamsView(ctx, wi, item!, scene);
  const wf = await fns.laneGraph(scene);
  // the layers below the per-ticket one, then the overlay record merged with the pending record of a parked work
  // item — the values the next claim here runs with
  const project = await fns.laneProject(item, scene);
  let below: Below = null;
  const lane = await fns.laneSnapshotOf(scene);
  if (lane !== null) {
    const cfg = await cell.rt.loadWorkspace(project).catch(() => null);
    below = stepParamSources(scene.bundle, lane, cfg, project);
  }
  let ov: capsule.StepOverrides;
  try {
    ov = await capsule.readStepOverrides(scene.capsuleDir);
  } catch {
    ov = { steps: {} };
  }
  if (!scene.live) {
    const pending = await cell.rt.pendingStepOverrides(wi);
    ov = mergedStepOverrides(ov, pending === null ? null : Object.fromEntries(pending)).ov;
  }
  const out: protocol.ParamsView = { work_item: wi, posture: scene.posture, steps: [] };
  for (const spec of wf.steps) {
    out.steps!.push(paramsRow(spec.id, spec.params ?? null, await fns.statusOf(scene, spec.id), below, ov));
  }
  return out;
}

/** Go queuedParamsView: a queued work item's face — this Cell's lane set, the project's yaml and the step_params attrs key. */
async function queuedParamsView(ctx: WatchCtx, wi: string, item: api.WorkItem, scene: OverrideScene): Promise<protocol.ParamsView> {
  const { cell, fns } = ctx;
  const lane = fns.queuedLaneOf(cell, wi, item, scene, "a queued work item's params are composed from its lane");
  const project = item.project;
  const cfg = await cell.rt.loadWorkspace(project).catch(() => null);
  const below = stepParamSources(scene.bundle, lane, cfg, project);
  const ov = fns.queuedOverlayOf(item.attrs, '');
  const out: protocol.ParamsView = { work_item: wi, posture: scene.posture, steps: [] };
  for (const s of lane.steps) out.steps!.push(paramsRow(s.id, s.params, '', below, ov));
  return out;
}

/** sort.Strings: byte-wise UTF-8 order. */
function compareBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * Go paramsRow: one step's row — every param the lane declares (names sorted, the lane default the floor), the layer
 * below it, and the per-ticket record on top.
 */
export function paramsRow(
  step: string,
  declared: ReadonlyMap<string, string> | null,
  status: string,
  below: Below,
  ov: capsule.StepOverrides,
): protocol.ParamsStepView {
  const row: protocol.ParamsStepView = { id: step, status, params: [] };
  const names = [...(declared?.keys() ?? [])].sort(compareBytes);
  const e = ov.steps && Object.hasOwn(ov.steps, step) ? ov.steps[step] : null;
  for (const name of names) {
    const p: protocol.ParamFinalView = { name, value: declared!.get(name)!, source: '' };
    const src = below?.get(step)?.get(name);
    if (src !== undefined) [p.value, p.source] = [src.value, src.source];
    if (e) {
      const pv = e.params && Object.hasOwn(e.params, name) ? e.params[name] : null;
      if (pv && !pv.cleared) [p.value, p.source] = [pv.value ?? '', overrideSource];
    }
    row.params!.push(p);
  }
  return row;
}
