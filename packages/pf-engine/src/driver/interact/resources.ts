// Go: internal/polyforge/driver/resources.go — the station's step-level admission and locks (workflow contract v2,
// orchestration O-5; polyforge#286 dev.29 D2d): what one dispatch holds is its contract-2 `resources` declaration,
// taken in a FIXED order — the heavy-run admission first (cfg.admission), the per-repo merge locks after
// (cfg.forge, in key order) — all or nothing, released in reverse order when the dispatch's process is gone. The
// ports are K0's driver.VerifyAdmission / driver.Forge (implemented by E4).

import type { DriverCore } from '../state/index.ts';

/** Go: ResourceRequest — what one dispatch of a step holds while it runs. */
export interface ResourceRequest {
  /** ask the heavy-run queue for a slot (cfg.admission; null = admitted at once) */
  admission?: boolean;
  /** the repositories whose per-repo merge lock the dispatch holds (mergeLockKey each); empty takes none */
  mergeKeys?: string[] | null;
}

/** The admission's driver events. */
export const EvVerifyQueued = 'verify_queued';
export const EvVerifyAdmitted = 'verify_admitted';

/**
 * Go: acquireResources — takes req's resources for one dispatch of stepID (admission, then merge locks) and
 * answers the release of them all (reverse order, idempotent). All or nothing; an aborted signal gives back what was
 * taken and rejects.
 */
export async function acquireResources(d: DriverCore, signal: AbortSignal, stepID: string, req: ResourceRequest): Promise<() => void> {
  void d, signal, stepID, req;
  throw new Error('unimplemented: acquireResources');
}

/**
 * Go: awaitAdmission — asks the heavy-run queue for this dispatch and waits for the grant (verify_queued and
 * StepQueued while it waits, verify_admitted at the grant). Answers the slot's release.
 */
export async function awaitAdmission(d: DriverCore, signal: AbortSignal, stepID: string): Promise<() => void> {
  void d, signal, stepID;
  throw new Error('unimplemented: awaitAdmission');
}

/** Go: priority — the work item's priority (work-item.json; "" = normal or unreadable). */
export async function priority(d: DriverCore): Promise<string> {
  void d;
  throw new Error('unimplemented: priority');
}

/**
 * Go: takeMergeLocks — the per-repo merge lock of every key, deduplicated and in sorted order, and the release of
 * them all.
 */
export async function takeMergeLocks(d: DriverCore, signal: AbortSignal, keys: readonly string[]): Promise<() => void> {
  void d, signal, keys;
  throw new Error('unimplemented: takeMergeLocks');
}

/**
 * Go: acquireStepResources — takes what an agent step declares (`resources`) for one dispatch; a step declaring
 * nothing holds nothing (a no-op release). Rejects for an unreadable origin or a missing forge binding (the caller
 * parks on it: blockOnResources).
 */
export async function acquireStepResources(d: DriverCore, signal: AbortSignal, stepID: string): Promise<() => void> {
  void d, signal, stepID;
  throw new Error('unimplemented: acquireStepResources');
}

/** Go: stepDeclaresResources — whether a dispatch of stepID holds declared resources (it keeps no warm window). */
export function stepDeclaresResources(d: DriverCore, stepID: string): boolean {
  void d, stepID;
  throw new Error('unimplemented: stepDeclaresResources');
}

/**
 * Go: blockOnResources — parks the workflow when a step's declared resources cannot be taken. Resolves Go's stop
 * (false once the park is written); rejects when the park write failed (Go: true, err).
 */
export async function blockOnResources(d: DriverCore, stepID: string, cause: unknown): Promise<boolean> {
  void d, stepID, cause;
  throw new Error('unimplemented: blockOnResources');
}

/** originURLTimeout bounds one origin URL read, in ms. */
export const originURLTimeout = 60_000;

/** Go: originURL — the origin URL of the clone at dir (`git remote get-url origin` under the forge's env). */
export async function originURL(signal: AbortSignal, env: string[] | null, dir: string): Promise<string> {
  void signal, env, dir;
  throw new Error('unimplemented: originURL');
}

/** Go: mergeLockKey — the merge-lock identity of the clone at dir: its origin URL normalized (originKey). */
export async function mergeLockKey(signal: AbortSignal, env: string[] | null, dir: string): Promise<string> {
  void signal, env, dir;
  throw new Error('unimplemented: mergeLockKey');
}

/** Go: originKey — a remote URL normalized to the repository it names (host/path lower-cased, or a cleaned local path). */
export function originKey(raw: string): string {
  void raw;
  throw new Error('unimplemented: originKey');
}

/** Go: mergeLockKeys — the merge-lock keys of the clones in dirs. */
export async function mergeLockKeys(signal: AbortSignal, env: string[] | null, dirs: readonly string[]): Promise<string[]> {
  void signal, env, dirs;
  throw new Error('unimplemented: mergeLockKeys');
}
