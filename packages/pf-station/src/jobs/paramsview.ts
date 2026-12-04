// paramsview.ts — the queued work item's overlay faces the overlay routes share with the params view
// (polyforge#286 dev.29 E2). Go: internal/polyforge/daemon/paramsview.go queuedOverrideView (:94), queuedLaneOf
// (:122) and queuedOverlayOf (:139). The params view itself (paramsViewRoute, queuedParamsView, paramsRow) is E3's.

import type { api, protocol } from '@polyforge/pf-core/contract';
import type { capsule, workflow } from '@polyforge/pf-core';
import type { JobsCell } from './deps.ts';
import type { OverrideScene } from './overrides.ts';

/**
 * Go queuedLaneOf: a queued work item's lane from the Cell's lane set — the one resolution both queued faces share
 * (the bundle must name the lane, and it must load here; why names the face's own wording). Throws DAEMON-409.
 */
export function queuedLaneOf(
  cell: Pick<JobsCell, 'workflowsDir' | 'plan'>,
  wi: string,
  item: api.WorkItem,
  scene: OverrideScene,
  why: string,
): workflow.Lane {
  void cell, wi, item, scene, why;
  throw new Error('unimplemented: queuedLaneOf');
}

/**
 * Go queuedOverlayOf: the reserved step_params attrs key as the overlay-layer record the two queued faces read —
 * one entry per kept param, by the face's own writer label.
 */
export function queuedOverlayOf(attrs: Record<string, unknown> | null | undefined, by: string): capsule.StepOverrides {
  void attrs, by;
  throw new Error('unimplemented: queuedOverlayOf');
}

/**
 * Go queuedOverrideView: a queued work item's overlay view — its lane from the Cell's set, the step_params attrs
 * key merged with the Cell's pending record as the overlay layer, the model sources below it.
 */
export async function queuedOverrideView(
  cell: JobsCell,
  wi: string,
  item: api.WorkItem,
  scene: OverrideScene,
): Promise<protocol.OverrideView> {
  void cell, wi, item, scene;
  throw new Error('unimplemented: queuedOverrideView');
}
