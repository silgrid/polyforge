// stepmodes.ts — the work item's step modes, fixed in the capsule at the
// first claim (polyforge#286 dev.29 D1a; Go:
// internal/polyforge/runtime/stepmodes.go): each step the capsule's lane
// snapshot declares human_mergeable that the project's workspace yaml
// declares `by: human`. Written only when the capsule does not carry the
// file yet — a re-claim keeps the first claim's — so a declaration changed
// while the work item runs never reaches it. A `by` the lane cannot honor
// refuses the claim; one for a step the lane does not carry rides along.

import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { DirWorkflows, StepModesJSON } from '@polyforge/pf-core/capsule';
import { go, marshal } from '@polyforge/pf-core/contract';
import { humanMergeSteps, type WorkspaceConfig } from '@polyforge/pf-core/config';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import { WrappedError } from '@polyforge/pf-core/errors';
import { lanePresent, load as loadLane } from '@polyforge/pf-core/workflow';
import type { JobCore } from './core.ts';
import { isNotExist } from '@polyforge/pf-core/gostd';

/** Runtime.LoadWorkspace (runtime.go:1196, D1d): the project's yaml through the strict load; throws the typed refusal. */
export type LoadWorkspaceFn = (project: string) => Promise<WorkspaceConfig | null>;

/**
 * capsuleFileAbsent: true when path does not exist; false when it does;
 * any other lstat failure throws (Go: `err == nil || !IsNotExist(err)`
 * returns err).
 */
export async function capsuleFileAbsent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (err) {
    if (isNotExist(err)) return true;
    throw err;
  }
}

/**
 * Runtime.writeStepModes: the capsule's step modes unless it already
 * carries them. A capsule without a lane snapshot gets none. The yaml is
 * read through loadWorkspace; a `by` the lane cannot honor refuses the
 * claim naming the step.
 */
export async function writeStepModes(j: JobCore, loadWorkspace: LoadWorkspaceFn): Promise<void> {
  const path = join(j.capsuleDir, StepModesJSON);
  if (!(await capsuleFileAbsent(path))) return;
  const workflowsDir = join(j.capsuleDir, DirWorkflows);
  if (!lanePresent(workflowsDir, j.bundleName)) return;
  const { lane } = loadLane(join(workflowsDir, j.bundleName));
  const cfg = await loadWorkspace(j.project);
  const { modes: judged, reason } = humanMergeSteps(cfg, lane, j.project);
  if (reason !== '') throw new Error(`runtime: ${j.wi}: the claim refuses over the workspace yaml: ${reason}`);
  const modes = new Map(judged ?? []);
  const by = cfg?.by?.get(j.project);
  if (lane && by) {
    const carried = new Set(lane.steps.map((s) => s.id));
    for (const [id, mode] of by) if (!carried.has(id)) modes.set(id, mode);
  }
  try {
    await writeAsync(path, Buffer.from(marshal(go.map(go.string), modes) + '\n'), 0o644);
  } catch (err) {
    throw new WrappedError(`runtime: ${j.wi}: write ${StepModesJSON}: `, err);
  }
}
