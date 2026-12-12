// submitwait.ts — one submit's dispatch outcome carried to the route answering it, and the Cell's JobsQueue port
// (polyforge#286 dev.29 E4). Go: internal/polyforge/daemon/daemon.go submitWait (:1419), armSubmitWait (:1444),
// takeSubmitWait (:1460), dropSubmitWait (:1471). The dispatcher that takes the entries (d.dispatch, startEntry) is
// E6's; jobsQueueOf binds it with the queue and the waiters into E2's JobsQueue.
//
// Reach: station code only; the claim route (E2, user face) arms and drops a waiter, the dispatch settles it.

import type { JobsQueue, SubmitWait } from '../../../pf-station/src/jobs/index.ts';
import type { JobQueue } from './modes.ts';

/**
 * Go *submitWait: exactly one outcome is ever delivered — null once aihub answered the claim, else the error that
 * ended the attempt; after abandon (the caller hung up) nothing is delivered.
 */
export class SubmitWaiter implements SubmitWait {
  readonly outcome: Promise<unknown>;
  #deliver!: (outcome: unknown) => void;
  #done = false;

  constructor() {
    this.outcome = new Promise((resolve) => {
      this.#deliver = resolve;
    });
  }
  /** Go settle: delivers err (null = claimed) unless an outcome was already delivered or the caller hung up */
  settle(err: unknown): void {
    if (this.#done) return;
    this.#done = true;
    this.#deliver(err ?? null);
  }
  /** Go abandon */
  abandon(): void {
    this.#done = true;
  }
}

/** Go d.submitWaits: the waiters by work item. */
export class SubmitWaits {
  readonly #waits = new Map<string, SubmitWaiter>();

  /** Go armSubmitWait: registers wi's waiter before its entry is enqueued; null when one is already armed */
  arm(wi: string): SubmitWaiter | null {
    if (this.#waits.has(wi)) return null;
    const w = new SubmitWaiter();
    this.#waits.set(wi, w);
    return w;
  }
  /** Go takeSubmitWait: removes and answers wi's waiter (null: nobody waits — a queued, replayed or auto entry) */
  take(wi: string): SubmitWaiter | null {
    const w = this.#waits.get(wi) ?? null;
    this.#waits.delete(wi);
    return w;
  }
  /** Go dropSubmitWait: removes w if it is still wi's waiter; false = the dispatch already took it */
  drop(wi: string, w: SubmitWait): boolean {
    if (this.#waits.get(wi) !== w) return false;
    this.#waits.delete(wi);
    return true;
  }
}

/** E2's JobsQueue over one Cell's queue, waiters and dispatcher (dispatch is E6's d.dispatch, synchronous). */
export function jobsQueueOf(q: JobQueue, waits: SubmitWaits, dispatch: () => void): JobsQueue {
  return {
    isPending: (wi) => q.isPending(wi),
    enqueue: (e) => q.enqueue({ workItemID: e.workItemID, priority: e.priority, models: e.models, origin: e.origin }),
    armSubmitWait: (wi) => waits.arm(wi),
    dropSubmitWait: (wi, w) => waits.drop(wi, w),
    dispatch,
  };
}
