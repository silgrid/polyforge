// restartsignal.ts — the restart-side events (polyforge#286 dev.29 E2). Go:
// internal/polyforge/daemon/restartsignal.go: the daemon_restarted signal and the submit_rejected event (the queue
// replay and its submit_dropped event live with the queue, E4).

import type { protocol } from '@polyforge/pf-core/contract';
import type { JobsCell } from './deps.ts';

/** The queue entry fields a submit_rejected event carries (Go qEntry's). */
export interface RejectedEntry {
  workItemID: string;
  /** the wall time the submit was accepted */
  submittedAt: Date;
  origin: protocol.Origin;
}

/** Go announceRestart: the durable daemon_restarted event into every work item the Cell recovered. */
export async function announceRestart(cell: JobsCell): Promise<void> {
  void cell;
  throw new Error('unimplemented: announceRestart');
}

/** Go recordSubmitRejected: the submit_rejected event of an entry whose claim was refused. */
export async function recordSubmitRejected(cell: JobsCell, e: RejectedEntry, err: unknown): Promise<void> {
  void cell, e, err;
  throw new Error('unimplemented: recordSubmitRejected');
}
