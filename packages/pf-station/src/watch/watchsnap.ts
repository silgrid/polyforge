// watchsnap.ts — the per-WI watch snapshot (polyforge#286 dev.29 E3). Go: internal/polyforge/daemon/watchsnap.go —
// GET /jobs/{wi}/watch?after=<seq>: execution.json authority + events after a cursor + job bookkeeping.
// `pf watch <wi> --once` and the Pi Web panel's job detail read it.
//
// Not ported (cut-list D4, summarize): humanSidePeer, summarizeDemand, resolveDispatch and the `?demand=1` marker
// (the parameter is ignored, as Go ignores any other value); the snapshot's summary fields stay absent.

import type { runtime } from '@polyforge/pf-engine/seams';
import { watchFunctions, type WatchFns } from './deps.ts';

/**
 * Go execFace: one running job's status-face reading of its execution.json — the open `pf ask` of its current
 * dispatch (questionID, "" = none) and a pending retry backoff (driver.RetryOwed; retryInMs 0 = none owed).
 */
export interface ExecFace {
  questionID: string;
  retryInMs: number;
  retryCause: string;
}

/**
 * Go execFaces: per running job with a live driver, what its execution.json holds at the current step (E6's
 * statusJobs reads it). A job whose reading is the zero ExecFace is not keyed.
 */
export async function execFaces(
  cell: { rt: Pick<runtime.RuntimeFacade, 'list'> },
  now: Date,
  fns: Pick<WatchFns, 'readExecutionFile'> = watchFunctions,
): Promise<Map<string, ExecFace>> {
  void cell, now, fns;
  throw new Error('unimplemented: execFaces');
}
