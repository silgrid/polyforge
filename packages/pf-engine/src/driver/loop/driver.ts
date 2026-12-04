// Go: internal/polyforge/driver/driver.go — the driver's construction (New), its main loop (Run) and the plan /
// dispatch helpers around it (polyforge#286 dev.29 D2c). The execution.json state machine, the loads and the
// helpers listed in D2a/interface.md §2 are @polyforge/pf-engine/driver/state's; every execution.json write here
// goes through its transition().

import type { capsule } from '@polyforge/pf-core';
import type { driver } from '../../seams/index.ts';
import type { DriverCore } from '../state/index.ts';

/**
 * Go: New — validates the config (work item id, capsule dir, spawner), resolves the paths, loads the workflow graph
 * (or takes cfg.workflow), applies the effective skips, loads execution.json (missing = a fresh skeleton the init
 * transition persists; torn = a rejection), seeds the derivation counter (never below the current step's recorded
 * dispatch) and reads the claim's repos. Rejects with Go's error texts.
 */
export async function newDriver(cfg: driver.Config): Promise<DriverCore> {
  void cfg;
  throw new Error('unimplemented: newDriver');
}

/**
 * Go: ClaimRepos — the task repos the station materialized for the claim (capsule.json's repos, sorted); null when
 * the file is unreadable.
 */
export async function claimRepos(capsuleDir: string): Promise<string[] | null> {
  void capsuleDir;
  throw new Error('unimplemented: claimRepos');
}

/**
 * Go: Run — the main loop (01 §6.5). Resolves when the workflow reaches a terminal state or parks blocked (the
 * durable file says why); rejects on an infrastructure failure (spawn, persist, rejected result, the signal's abort,
 * the supervisor's driver_stalled verdict = ErrDriverStalled): the recovery lane owns re-derivation. Not
 * re-entrant: one run per driver.
 */
export async function run(d: DriverCore, signal: AbortSignal): Promise<void> {
  void d, signal;
  throw new Error('unimplemented: run');
}

/**
 * Go: ResumeCurrent — the owner's resume of a blocked workflow: the unblock transition plus a wake, consuming no
 * derivation ordinal; the caller then runs the loop (start does). Rejects when the workflow is not blocked.
 */
export async function resumeCurrent(d: DriverCore): Promise<void> {
  void d;
  throw new Error('unimplemented: resumeCurrent');
}

/** Go: Snapshot — a deep copy of the current execution state. */
export function snapshot(d: DriverCore): capsule.Execution {
  void d;
  throw new Error('unimplemented: snapshot');
}

/** Go: SpawnN — the current derivation counter (the fence key a TransitionRequest carries). */
export function spawnN(d: DriverCore): number {
  void d;
  throw new Error('unimplemented: spawnN');
}

/** Go: currentSpawnN — the same counter (the name the loop and the interaction lane call it by). */
export function currentSpawnN(d: DriverCore): number {
  void d;
  throw new Error('unimplemented: currentSpawnN');
}

/** Go: stepRound — the step's current round (capsule Step.round; 0 before its first step_start). */
export function stepRound(d: DriverCore, stepID: string): number {
  void d, stepID;
  throw new Error('unimplemented: stepRound');
}

/** Go: readWorkItemDoc — runtime-state/work-item.json; rejects when it is missing, unreadable or torn. */
export async function readWorkItemDoc(capsuleDir: string): Promise<capsule.WorkItemDoc> {
  void capsuleDir;
  throw new Error('unimplemented: readWorkItemDoc');
}

/** Go: repoDir — a task repo's clone in the capsule (<capsuleDir>/repos/<repo>). */
export function repoDir(d: DriverCore, repo: string): string {
  void d, repo;
  throw new Error('unimplemented: repoDir');
}
