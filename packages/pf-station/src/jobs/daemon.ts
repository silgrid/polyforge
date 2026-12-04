// daemon.ts — the *Daemon helpers the job routes share (polyforge#286 dev.29 E2). Go:
// internal/polyforge/daemon/daemon.go (resolveWI, canonWI, terminalStatus, mapCloseErr, laneOf, tapRuntimeEvent)
// and the api work-item statuses (internal/common/api/types.go), which the generated contract does not carry yet.

import type { api } from '@polyforge/pf-core/contract';
import type { workflow } from '@polyforge/pf-core';
import type { PfError } from '@polyforge/pf-core/errors';
import type { JobsCell } from './deps.ts';

/** Go api.Status* (reference.md §2.1). */
export const StatusQueued = 'queued';
export const StatusRunning = 'running';
export const StatusPaused = 'paused';
export const StatusBlocked = 'blocked';
export const StatusWrapped = 'wrapped';
export const StatusFailed = 'failed';
export const StatusCanceled = 'canceled';

/**
 * Go resolveWI: any work-item id form → the canonical id, the runtime's alias table first, else aihub's
 * id-or-slug read. item is aihub's record when aihub answered (null when the alias table did); "" only when both
 * failed (callers degrade to the input spelling).
 */
export async function resolveWI(cell: JobsCell, wi: string): Promise<[id: string, item: api.WorkItem | null]> {
  void cell, wi;
  throw new Error('unimplemented: resolveWI');
}

/** Go canonWI: resolveWI with the pass-through fallback (an unresolvable spelling keeps its input form). */
export async function canonWI(cell: JobsCell, wi: string): Promise<string> {
  void cell, wi;
  throw new Error('unimplemented: canonWI');
}

/** Go terminalStatus: a status the wrap/pause arbitration answers already_terminal for. */
export function terminalStatus(s: string): boolean {
  void s;
  throw new Error('unimplemented: terminalStatus');
}

/**
 * Go mapCloseErr: a Runtime.Stop failure for the HTTP face — a lost race ("no active job") is graceful, a PfError
 * passes through, anything else is DAEMON-500.
 */
export function mapCloseErr(err: unknown): { graceful: boolean; ae: PfError | null } {
  void err;
  throw new Error('unimplemented: mapCloseErr');
}

/**
 * Go laneOf: the lane bundle of project's lane set (the built-in lanes and the user lanes of the workspace the
 * project maps to); null when there is no workflows dir or the lane does not load.
 */
export function laneOf(cell: JobsCell, project: string, bundle: string): workflow.Lane | null {
  void cell, project, bundle;
  throw new Error('unimplemented: laneOf');
}

/** Go tapRuntimeEvent: one event into the observe lane's durable log (a failed append is dropped, as Go's `_ =`). */
export async function tapRuntimeEvent(cell: JobsCell, wi: string, kind: string, body: Record<string, unknown>): Promise<void> {
  void cell, wi, kind, body;
  throw new Error('unimplemented: tapRuntimeEvent');
}

/** errors.Is: whether sentinel is err or on its cause chain (a cycle ends the walk). */
export function isError(err: unknown, sentinel: Error): boolean {
  void err, sentinel;
  throw new Error('unimplemented: isError');
}
