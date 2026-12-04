// overrides.ts — the step-overlay face (polyforge#286 dev.29 E2). Go: internal/polyforge/daemon/overrides.go.
//
//   GET  /jobs/{wi}/overrides   the per-step overlay view
//   POST /jobs/{wi}/overrides   one change, one action (models, clear_models, tier, clear_tier, skip, param,
//                               clear_param), applied through the runtime's actor (RuntimeFacade.applyStepOverride)
//
// Reach: the view is a read any local peer may make, a step or task agent included (the guard passes a GET); the
// write is refused to a step or task token by the guard (DAEMON-403) — the user face only.

import type { api, protocol } from '@polyforge/pf-core/contract';
import type { capsule, workflow } from '@polyforge/pf-core';
import type { PfError } from '@polyforge/pf-core/errors';
import type { Workflow } from '@polyforge/pf-engine/driver/state';
import type { runtime } from '@polyforge/pf-engine/seams';
import type { RouteHandler } from '../routes/index.ts';
import type { JobsCell, JobsDeps, JobsEngine } from './deps.ts';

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
  void cell, wi, item, engine;
  throw new Error('unimplemented: resolveOverrideScene');
}

/** Go capsuleIdentityOf: a capsule's capsule.json; a torn or absent one answers the zero identity. */
export async function capsuleIdentityOf(dir: string): Promise<capsule.Identity> {
  void dir;
  throw new Error('unimplemented: capsuleIdentityOf');
}

/** Go (*overrideScene).execOf: the scene's execution record (null when absent or torn), read once. */
export async function execOf(scene: OverrideScene): Promise<capsule.Execution | null> {
  void scene;
  throw new Error('unimplemented: execOf');
}

/** Go (*overrideScene).laneGraph: the scene's lane graph (the step declarations); throws DAEMON-409. */
export async function laneGraph(scene: OverrideScene): Promise<Workflow> {
  void scene;
  throw new Error('unimplemented: laneGraph');
}

/** Go (*overrideScene).statusOf: the step's recorded status ("" when absent). */
export async function statusOf(scene: OverrideScene, step: string): Promise<string> {
  void scene, step;
  throw new Error('unimplemented: statusOf');
}

/** Go laneSnapshotOf: the scene's lane parsed for the source labelling; null when it does not read. */
export async function laneSnapshotOf(scene: OverrideScene): Promise<workflow.Lane | null> {
  void scene;
  throw new Error('unimplemented: laneSnapshotOf');
}

/** Go laneProject: the project the source labelling composes for (the item's, else the capsule's). */
export async function laneProject(item: api.WorkItem | null, scene: OverrideScene): Promise<string> {
  void item, scene;
  throw new Error('unimplemented: laneProject');
}

/** Go fillRow: one overlay entry's aspects onto a view row. */
export function fillRow(row: protocol.OverrideStepView, e: capsule.StepOverride | null): void {
  void row, e;
  throw new Error('unimplemented: fillRow');
}

/** Go overrideView: the per-step overlay view of wi. */
export async function overrideView(cell: JobsCell, wi: string, item: api.WorkItem | null, engine: JobsEngine): Promise<protocol.OverrideView> {
  void cell, wi, item, engine;
  throw new Error('unimplemented: overrideView');
}

/** Go modelOverlayFace: whether a models/tier write on step is accepted now, and the reason when it is not. */
export async function modelOverlayFace(scene: OverrideScene, wf: Workflow, step: string): Promise<[ok: boolean, why: string]> {
  void scene, wf, step;
  throw new Error('unimplemented: modelOverlayFace');
}

/** Go tierWriteProblem: the refusal a written capability tier takes (the lane tier grammar, then the catalog); null = accepted. */
export function tierWriteProblem(rt: Pick<runtime.RuntimeFacade, 'stepTiersCatalog'>, name: string): PfError | null {
  void rt, name;
  throw new Error('unimplemented: tierWriteProblem');
}

/**
 * Go piModelsAcceptable: the pi model ids the Cell's step agent may run, from <harnessRoot>/step-agent/models.json
 * (`<provider>/<id>`, and the bare id when exactly one provider declares it); missing or unparsable = empty.
 */
export async function piModelsAcceptable(harnessRoot: string): Promise<Set<string>> {
  void harnessRoot;
  throw new Error('unimplemented: piModelsAcceptable');
}

/** GET /jobs/{wi}/overrides. */
export function overrideViewRoute(deps: JobsDeps): RouteHandler {
  void deps;
  return async () => {
    throw new Error('unimplemented: overrideViewRoute');
  };
}

/** POST /jobs/{wi}/overrides. */
export function overrideWriteRoute(deps: JobsDeps): RouteHandler {
  void deps;
  return async () => {
    throw new Error('unimplemented: overrideWriteRoute');
  };
}
