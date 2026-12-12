// skipsteps.ts — the work item's skipped-step set, fixed in the capsule at
// the first claim (polyforge#286 dev.29 D1a; Go:
// internal/polyforge/runtime/skipsteps.go): the steps the lane snapshot
// declares skippable that the project's workspace yaml switches off.
// Written only when the capsule does not carry one yet, so a switch
// flipped while the work item runs never reaches it. The driver reads the
// file, never the yaml.

import { join } from 'node:path';
import { DirWorkflows, SkippedStepsJSON } from '../../../../execution/src/capsule/index.ts';
import { go, marshal } from '../../../../contract/index.ts';
import { skippedSteps } from '../../config/wsyaml.ts';
import { writeAsync, WrappedError } from '@polyforge/kernel';
import { lanePresent, load as loadLane } from '@polyforge/pf-core/workflow';
import type { JobCore } from '../../../../pf-engine/src/runtime/state/core.ts';
import { capsuleFileAbsent, type LoadWorkspaceFn } from './stepmodes.ts';

/** Runtime.writeSkippedSteps: the capsule's skipped-step set unless it already carries one. */
export async function writeSkippedSteps(j: JobCore, loadWorkspace: LoadWorkspaceFn): Promise<void> {
  const path = join(j.capsuleDir, SkippedStepsJSON);
  if (!(await capsuleFileAbsent(path))) return;
  const workflowsDir = join(j.capsuleDir, DirWorkflows);
  if (!lanePresent(workflowsDir, j.bundleName)) return;
  const { lane } = loadLane(join(workflowsDir, j.bundleName));
  const cfg = await loadWorkspace(j.project);
  const skipped = skippedSteps(cfg, lane, j.project) ?? [];
  try {
    await writeAsync(path, Buffer.from(marshal(go.slice(go.string), skipped) + '\n'), 0o644);
  } catch (err) {
    throw new WrappedError(`runtime: ${j.wi}: write ${SkippedStepsJSON}: `, err);
  }
}
