// Go: internal/polyforge/gitops/wip.go (polyforge#286 dev.29 D3b).
//
// The uncommitted-work lane of the task-repo carrier (polyforge#167): at a
// close point where the step process is already gone, pushTaskWIP snapshots
// a dirty task repo as ONE WIP commit whose single parent is HEAD and pushes
// it to refs/pf-wip/<name>; the claim-time restore reads it with
// fetchTaskWIP.

import type { Opts } from './gitops.ts';

/** The scratch ref namespace carrying each task repo's uncommitted work across a re-claim. */
export const TaskWIPNamespace = 'refs/pf-wip/';

/** Answers the WIP ref for one task repo. */
export function taskWIPRefName(repo: string): string {
  return TaskWIPNamespace + repo;
}

/** The event the claim-time restore raises when a WIP ref exists but is not applied. */
export const EventTaskWIPNotApplied = 'task_wip_not_applied';

/** The event the snapshot raises when it left paths of a task repo's uncommitted work out. */
export const EventTaskWIPSkipped = 'task_wip_skipped';

/** SnapshotTaskRepos' answer: what should have been carried and what was not written. */
export interface SnapshotResult {
  want: string[];
  failed: string[];
}

/**
 * Runs the WIP lane at a close point: mirrors every task-repo HEAD to its
 * carrier ref, then per repo snapshots (keep) or deletes (clean / !keep) the
 * hub's WIP ref. Best-effort-loud; never rejects. Takes the per-WI lock.
 */
export async function pushTaskWIP(o: Opts, keep: boolean, chainOK: boolean): Promise<void> {
  void o, keep, chainOK;
  throw new Error('unimplemented: pushTaskWIP');
}

/** Runs the WIP lane (keep) and answers what it should have carried and the repos whose carrier or WIP snapshot was not written. */
export async function snapshotTaskRepos(o: Opts): Promise<SnapshotResult> {
  void o;
  throw new Error('unimplemented: snapshotTaskRepos');
}

/** Fetches refs/pf-wip/<name> into the task worktree at dir and answers the WIP commit SHA; "" when the hub holds none. */
export async function fetchTaskWIP(signal: AbortSignal | null, o: Opts, dir: string, name: string): Promise<string> {
  void signal, o, dir, name;
  throw new Error('unimplemented: fetchTaskWIP');
}
