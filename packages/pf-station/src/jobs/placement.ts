// placement.ts — the submit face's placement and missing-clone signalling (polyforge#286 dev.29 E2). Go:
// internal/polyforge/daemon/placement.go. A submit answer states where the claim will land — the Cell's machine id
// and the capsule landing path the claim itself resolves — and warns on every repo clone missing from the mapped
// workspace, still accepting. Warn-only throughout: a hub read that fails skips that part of the check.

import type { api } from '@polyforge/pf-core/contract';
import type { JobsCell, JobsEngine } from './deps.ts';

/** Go submitPlacement: one submit's placement and missing-clone context. */
export interface SubmitPlacement {
  /** the Cell's machine id (the claim's target machine) */
  machineID: string;
  /** <mapped ws>/capsules/<path name>, the claim's own resolution */
  capsulePath: string;
  /** sorted; every checked repo whose clone is missing (null = none) */
  missingRepos: string[] | null;
}

/**
 * Go placementFor: one probed work item's placement — machine id, capsule landing path and every repo the claim
 * will clone whose clone is missing; null for an unmapped project (no placement exists to state).
 */
export async function placementFor(cell: JobsCell, probe: api.WorkItem, engine: JobsEngine): Promise<SubmitPlacement | null> {
  void cell, probe, engine;
  throw new Error('unimplemented: placementFor');
}

/**
 * Go claimRepoNames: the repo names the claim will clone — the work item's frozen repo_inventory when it declares
 * one, else every repo of its project; null when either read fails (the check is silently skipped).
 */
export async function claimRepoNames(cell: JobsCell, wi: string, project: string): Promise<string[] | null> {
  void cell, wi, project;
  throw new Error('unimplemented: claimRepoNames');
}

/**
 * Go warnMissingClones: the auto-pull face of the missing-clone warning — one stderr line naming every missing
 * clone of wi's claim; nothing blocked, a failed read skips it silently. log defaults to process.stderr.write.
 */
export async function warnMissingClones(cell: JobsCell, wi: string, engine: JobsEngine, log?: (line: string) => void): Promise<void> {
  void cell, wi, engine, log;
  throw new Error('unimplemented: warnMissingClones');
}
