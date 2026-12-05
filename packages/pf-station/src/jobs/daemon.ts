// daemon.ts — the *Daemon helpers the job routes share (polyforge#286 dev.29 E2). Go:
// internal/polyforge/daemon/daemon.go (resolveWI, canonWI, terminalStatus, mapCloseErr, laneOf, tapRuntimeEvent)
// and the api work-item statuses (internal/common/api/types.go), which the generated contract does not carry yet.

import { ERROR_CODES, type api } from '@polyforge/pf-core/contract';
import type { workflow } from '@polyforge/pf-core';
import { LaneSet, pinnedLane } from '@polyforge/pf-core/workflow';
import { PfError, asPfError, errorText } from '@polyforge/pf-core/errors';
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
export async function resolveWI(cell: Pick<JobsCell, 'rt' | 'hub'>, wi: string): Promise<[id: string, item: api.WorkItem | null]> {
  const c = cell.rt.resolve(wi);
  if (c !== '') return [c, null];
  let item: api.WorkItem | null;
  try {
    item = await cell.hub.getWorkItem(wi);
  } catch {
    return ['', null];
  }
  if (!item || item.id === '') return ['', null];
  return [item.id, item];
}

/** Go canonWI: resolveWI with the pass-through fallback (an unresolvable spelling keeps its input form). */
export async function canonWI(cell: Pick<JobsCell, 'rt' | 'hub'>, wi: string): Promise<string> {
  const [c] = await resolveWI(cell, wi);
  return c !== '' ? c : wi;
}

/** Go terminalStatus: a status the wrap/pause arbitration answers already_terminal for. */
export function terminalStatus(s: string): boolean {
  return s === StatusWrapped || s === StatusFailed || s === StatusCanceled;
}

/**
 * Go mapCloseErr: a Runtime.Stop failure for the HTTP face — a lost race ("no active job") is graceful, a PfError
 * passes through, anything else is DAEMON-500.
 */
export function mapCloseErr(err: unknown): { graceful: boolean; ae: PfError | null } {
  if (errorText(err).includes('no active job')) return { graceful: true, ae: null };
  const ae = asPfError(err);
  if (ae !== null) return { graceful: false, ae };
  return { graceful: false, ae: new PfError(ERROR_CODES.ErrDaemonInternal, errorText(err)) };
}

/**
 * Go laneOf: the lane of project's work item on bundle — by its pin when it has one (dev.31 REG-HOST review S2: a work
 * item keeps the version it was bound to; a public version from the host's lane cache, fetched in the background when
 * absent, so the lane reads as unknown until then), else project's lane set (the built-in lanes, the project's
 * installed public workflows as last read and the user lanes of the workspace the project maps to); null when there
 * is no workflows dir or the lane does not load.
 */
export function laneOf(cell: Pick<JobsCell, 'workflowsDir' | 'plan' | 'installedLanes' | 'publicLaneDir'>, project: string, bundle: string, pin: api.LanePin | null = null): workflow.Lane | null {
  if (cell.workflowsDir === '') return null;
  let ws = '';
  try {
    ws = cell.plan()?.workspaceFor(project) ?? '';
  } catch {
    ws = '';
  }
  if (pin !== null) return pinnedLane(LaneSet.forWorkspace(cell.workflowsDir, ws), bundle, pin, (name, hash) => cell.publicLaneDir?.(name, hash) ?? null);
  const { lane, error } = LaneSet.forWorkspace(cell.workflowsDir, ws, cell.installedLanes?.(project) ?? []).load(bundle);
  if (error !== null) return null;
  return lane;
}

/** Go tapRuntimeEvent: one event into the observe lane's durable log (a failed append is dropped, as Go's `_ =`). */
export async function tapRuntimeEvent(cell: Pick<JobsCell, 'obs'>, wi: string, kind: string, body: Record<string, unknown>): Promise<void> {
  if (cell.obs === null) return;
  try {
    await cell.obs.events().append(wi, kind, body);
  } catch {
    // Go: `_ =` — an append failure is a reported degradation of the log, never the route's
  }
}

/** errors.Is: whether sentinel is err or on its cause chain (a cycle ends the walk). */
export function isError(err: unknown, sentinel: Error): boolean {
  const seen = new Set<unknown>();
  for (let e: unknown = err; e instanceof Error && !seen.has(e); e = e.cause) {
    if (e === sentinel) return true;
    seen.add(e);
  }
  return false;
}

