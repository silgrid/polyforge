// restartsignal.ts — the restart-side events (polyforge#286 dev.29 E2). Go:
// internal/polyforge/daemon/restartsignal.go: the daemon_restarted signal and the submit_rejected event (the queue
// replay and its submit_dropped event live with the queue, E4).

import type { protocol } from '@polyforge/pf-core/contract';
import { formatRFC3339NanoUTC } from '@polyforge/pf-core/capsule';
import { asPfError } from '@polyforge/pf-core/errors';
import { EvDaemonRestarted, EvSubmitRejected } from '@polyforge/pf-engine/observe';
import { errText } from './daemon.ts';
import type { JobsCell } from './deps.ts';

/** The queue entry fields a submit_rejected event carries (Go qEntry's). */
export interface RejectedEntry {
  workItemID: string;
  /** the wall time the submit was accepted */
  submittedAt: Date;
  origin: protocol.Origin;
}

/** Go announceRestart: the durable daemon_restarted event into every work item the Cell recovered. */
export async function announceRestart(cell: Pick<JobsCell, 'rt' | 'obs'>): Promise<void> {
  if (cell.obs === null) return;
  for (const ji of cell.rt.list()) {
    try {
      await cell.obs.events().append(ji.workItem, EvDaemonRestarted, { state: ji.state });
    } catch {
      // Go: `_ =`
    }
  }
}

/** Go recordSubmitRejected: the submit_rejected event of an entry whose claim was refused. */
export async function recordSubmitRejected(cell: Pick<JobsCell, 'obs'>, e: RejectedEntry, err: unknown): Promise<void> {
  if (cell.obs === null) return;
  const body: Record<string, unknown> = {
    error: errText(err),
    submitted_at: formatRFC3339NanoUTC(BigInt(e.submittedAt.getTime()) * 1_000_000n),
  };
  const ae = asPfError(err);
  if (ae !== null) body['code'] = ae.code;
  if (e.origin.kind !== '') body['origin'] = e.origin;
  try {
    await cell.obs.events().append(e.workItemID, EvSubmitRejected, body);
  } catch {
    // Go: `_ =`
  }
}
