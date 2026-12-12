// paramsview.ts — the queued work item's overlay faces the overlay routes share with the params view
// (polyforge#286 dev.29 E2). Go: internal/polyforge/daemon/paramsview.go queuedOverrideView (:94), queuedLaneOf
// (:122) and queuedOverlayOf (:139). The params view itself (paramsViewRoute, queuedParamsView, paramsRow) is E3's.

import { ERROR_CODES, protocol, type api } from '../../../contract/index.ts';
import type * as capsule from '../../../execution/src/capsule/index.ts';
import type { WorkspaceConfig } from '../config/wsyaml.ts';
import { stepModelSources } from '../../../settings/src/index.ts';
import { PfError } from '@polyforge/kernel';
import type { Lane } from '@polyforge/pf-core/workflow';
import { StepParamsClaimedBy } from '../runtime/state/claimedparams.ts';
import { mergedStepOverrides, stepParamsOfAttrs, type PendingAspects } from '../runtime/state/stepoverrides.ts';
import { laneOf } from '../../../pf-station/src/jobs/daemon.ts';
import type { JobsHubContext } from '../../../pf-station/src/jobs/deps.ts';
import { fillEffectiveRow, fillRow, pendingRecord, type OverrideScene } from './overrides.ts';

/**
 * Go queuedLaneOf: a queued work item's lane from the Cell's lane set — the one resolution both queued faces share
 * (the bundle must name the lane, and it must load here; why names the face's own wording). Throws DAEMON-409.
 */
export function queuedLaneOf(
  cell: Pick<JobsHubContext, 'workflowsDir' | 'plan'>,
  wi: string,
  item: api.WorkItem,
  scene: OverrideScene,
  why: string,
): Lane {
  if (scene.bundle === '') throw new PfError(ERROR_CODES.ErrDaemonConflict, `${wi} names no bundle: ${why}, and the lane is the bundle it names`);
  const lane = laneOf(cell, item.project, scene.bundle, item.lane_pin ?? null);
  if (lane === null) {
    throw new PfError(
      ERROR_CODES.ErrDaemonConflict,
      `the lane ${scene.bundle} of ${item.project} does not load on this daemon — ${why} (the step declarations); it loads on a machine whose lane set has it`,
    );
  }
  return lane;
}

/**
 * Go queuedOverlayOf: the reserved step_params attrs key as the overlay-layer record the two queued faces read —
 * one entry per kept param, by the face's own writer label.
 */
export function queuedOverlayOf(attrs: Record<string, unknown> | null | undefined, by: string): capsule.StepOverrides {
  const steps: Record<string, capsule.StepOverride | null> = {};
  for (const [step, params] of stepParamsOfAttrs(attrs) ?? []) {
    const e: capsule.StepOverride = { params: {} };
    for (const [name, entry] of params) Object.defineProperty(e.params!, name, { value: { value: entry.value, by }, enumerable: true, writable: true, configurable: true });
    Object.defineProperty(steps, step, { value: e, enumerable: true, writable: true, configurable: true });
  }
  return { steps };
}

const noAspects: PendingAspects = { models: false, skip: false, params: false };

/**
 * Go queuedOverrideView: a queued work item's overlay view — its lane from the Cell's set, the step_params attrs
 * key merged with the Cell's pending record as the overlay layer, the model sources below it.
 */
export async function queuedOverrideView(
  cell: JobsHubContext,
  wi: string,
  item: api.WorkItem,
  scene: OverrideScene,
): Promise<protocol.OverrideView> {
  const lane = queuedLaneOf(cell, wi, item, scene, 'its overlay is composed from its lane');
  let cfg: WorkspaceConfig | null;
  try {
    cfg = await cell.rt.loadWorkspace(item.project);
  } catch {
    cfg = null;
  }
  // the queued overlay is its step_params attrs key (the params) merged with the Cell's pending record (whatever a
  // parked turn left there), by the same time rule the claim applies
  const { ov, applied } = mergedStepOverrides(queuedOverlayOf(item.attrs, StepParamsClaimedBy), pendingRecord(await cell.rt.pendingStepOverrides(wi)));
  const sources = stepModelSources(lane, cfg, item.project, await cell.rt.manualModels(wi), ov, cell.rt.stepTiersCatalog());
  const out: protocol.OverrideView = { work_item: wi, posture: scene.posture, steps: [] };
  for (const s of lane.steps) {
    const row: protocol.OverrideStepView = { id: s.id, skippable: s.skippable, can_override_models: false };
    fillRow(row, ov.steps?.[s.id] ?? null);
    const a = applied.get(s.id) ?? noAspects;
    row.pending = a.models || a.skip || a.params;
    fillEffectiveRow(row, ov, a, sources);
    out.steps!.push(row);
  }
  return out;
}
