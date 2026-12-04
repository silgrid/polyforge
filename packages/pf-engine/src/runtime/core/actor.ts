// actor.ts — Go: internal/polyforge/runtime/actor.go (polyforge#286 dev.29 D1d): one queue per work item. Every
// operation that changes a work item's job — a start, a close, a resume, a recovery, a supersession, a
// reconciliation or its retry — is a turn of that work item's queue, and the turns run one at a time on its
// loop, which exists while the queue holds work (Go: one goroutine per mailbox). Reads (info, list, persist's
// snapshot) touch only the tables, so status and watch never wait on an actor.
//
// The shutdown closes the entry: once the actors' signal aborts a queue takes no new operation (a call answers
// errStopped), while the operations already accepted run to their end; drain waits for them.
//
// Locks (AGENTS.md "Runtime locking"): the tables (jobs, boxes, aliases) are touched with no await between a read
// and its write, so they need no lock and none is ever held across I/O; the I/O leaf locks (gitops' per-WI lock,
// claimMu, manualMu, pendingMu, persistMu) are SerialLocks, none nested in another. An invariant never spans an
// await outside a turn of the work item's own queue.

import { ERROR_CODES } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import type { JobCore } from '../state/index.ts';
import type { Runtime } from './runtime.ts';

/**
 * Runtime.post (actor.go:39): queues fn on wi's queue, starting the work item's loop when the queue was empty, and
 * answers true. Never blocks; fn starts on a later tick, never inside post. After the shutdown it refuses fn and
 * answers false. A loop is registered in r.actors as it starts, so drain waits for every loop ever accepted.
 */
export function post(r: Runtime, wi: string, fn: () => Promise<void> | void): boolean {
  throw new Error('unimplemented: post');
}

/**
 * Runtime.call (actor.go:78): posts fn on wi's queue and settles with its outcome once the turns queued before it
 * settled. A caller whose signal aborts while fn still waits its turn gets errAbandoned and fn never runs; once fn
 * runs, call waits for it. After the shutdown the queue refuses fn: call rejects errStopped at once. signal null =
 * never abandoned (Go's context.Background).
 */
export async function call<T>(r: Runtime, signal: AbortSignal | null, wi: string, fn: () => Promise<T>): Promise<T> {
  throw new Error('unimplemented: call');
}

/** errAbandoned (actor.go:104): a call whose caller gave up before its turn; nothing was done. */
export const errAbandoned: Error = new Error(
  "runtime: the caller gave up before the work item's queued operations settled; nothing was done",
);

/** errStopped (actor.go:110): a call the shutdown refused (DAEMON-410); nothing was done. */
export const errStopped: PfError = new PfError(
  ERROR_CODES.ErrDaemonGone,
  "runtime: the daemon is shutting down — the work item's actor takes no new operation; nothing was done",
);

/**
 * Runtime.Drain (actor.go:119): closes the actors' entry (aborts their signal, as close does) and settles once every
 * operation accepted before that ran to its end — its persist included. Rejects signal's reason when signal aborts
 * first (the loops keep running; a later drain waits for them again). Concurrent and repeated calls are safe.
 */
export async function drain(r: Runtime, signal: AbortSignal | null): Promise<void> {
  throw new Error('unimplemented: drain');
}

/**
 * Runtime.retry (actor.go:155): reconciles j's work item again after a backoff (r.lc.reconcile posted on its queue):
 * base, doubling up to max, then every max; the chain is bounded by cfg.endRetryWindowMs since its first retry —
 * past it nothing is scheduled, j is marked exhausted and retry_exhausted names it. The shutdown stops the chain.
 * Only j's actor calls it.
 */
export function retry(r: Runtime, j: JobCore): void {
  throw new Error('unimplemented: retry');
}

/** job.retryChainNote (actor.go:204): the operator-facing tail of an answer about an operation the retry chain owns. */
export function retryChainNote(j: JobCore, live: string): string {
  throw new Error('unimplemented: retryChainNote');
}

/** job.closeRetryNote (actor.go:215): retryChainNote for a close. */
export function closeRetryNote(j: JobCore): string {
  throw new Error('unimplemented: closeRetryNote');
}

/** job.retryOutstanding (actor.go:222): the actor's next retry is already on a timer. */
export function retryOutstanding(j: JobCore): boolean {
  throw new Error('unimplemented: retryOutstanding');
}

/** Runtime.Idle (actor.go:230): no work item has an operation queued or running. */
export function idle(r: Runtime): boolean {
  throw new Error('unimplemented: idle');
}

/** Runtime.Busy (actor.go:238): wi (any id form) has an operation queued or running. */
export function busy(r: Runtime, wi: string): boolean {
  throw new Error('unimplemented: busy');
}
