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
import { canonicalID, type JobCore, type mailbox } from '../state/index.ts';
import { EventRetryExhausted } from './lifecycle.ts';
import type { Runtime } from './runtime.ts';

/**
 * Runtime.post (actor.go:39): queues fn on wi's queue, starting the work item's loop when the queue was empty, and
 * answers true. Never blocks; fn starts on a later tick, never inside post. After the shutdown it refuses fn and
 * answers false. A loop is registered in r.actors as it starts, so drain waits for every loop ever accepted.
 */
export function post(r: Runtime, wi: string, fn: () => Promise<void> | void): boolean {
  if (r.signal.aborted) return false;
  const mb = r.boxes.get(wi);
  if (mb) {
    mb.q.push(fn);
    return true;
  }
  const box: mailbox = { q: [fn] };
  r.boxes.set(wi, box);
  const loop = runBox(r, wi, box);
  r.actors.add(loop);
  void loop.then(() => r.actors.delete(loop));
  return true;
}

/**
 * Runtime.call (actor.go:78): posts fn on wi's queue and settles with its outcome once the turns queued before it
 * settled. A caller whose signal aborts while fn still waits its turn gets errAbandoned and fn never runs; once fn
 * runs, call waits for it. After the shutdown the queue refuses fn: call rejects errStopped at once. signal null =
 * never abandoned (Go's context.Background).
 */
export async function call<T>(r: Runtime, signal: AbortSignal | null, wi: string, fn: () => Promise<T>): Promise<T> {
  let turn = 0; // 0 waiting, 1 running, 2 abandoned
  const done = Promise.withResolvers<T>();
  const posted = post(r, wi, async () => {
    if (turn !== 0) return;
    turn = 1;
    try {
      done.resolve(await fn());
    } catch (err) {
      done.reject(err);
    }
  });
  if (!posted) throw errStopped;
  if (signal === null) return done.promise;
  if (signal.aborted) {
    turn = 2; // fn starts on a later tick: it is still waiting
    throw errAbandoned;
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      if (turn === 0) {
        turn = 2;
        reject(errAbandoned);
      } // running: the answer is fn's
    };
    signal.addEventListener('abort', onAbort, { once: true });
    done.promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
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
  r.cancel();
  // the entry is closed: post refuses from here on, so the set only shrinks
  while (r.actors.size > 0) {
    await untilAborted(Promise.all([...r.actors]), signal);
  }
}

/**
 * Runtime.retry (actor.go:155): reconciles j's work item again after a backoff (r.lc.reconcile posted on its queue):
 * base, doubling up to max, then every max; the chain is bounded by cfg.endRetryWindowMs since its first retry —
 * past it nothing is scheduled, j is marked exhausted and retry_exhausted names it. The shutdown stops the chain.
 * Only j's actor calls it.
 */
export function retry(r: Runtime, j: JobCore): void {
  if (r.signal.aborted) return;
  const now = Date.now();
  if (j.retryN === 0) {
    j.retrySince = new Date(now);
  } else {
    const elapsedMs = now - (j.retrySince?.getTime() ?? 0);
    if (elapsedMs >= (r.cfg.endRetryWindowMs ?? 0)) {
      const st = j.state;
      const attempts = j.retryN + 1; // the chain's first attempt plus every retry
      j.retryExhausted = true;
      const reason = `the retry chain gave up after ${attempts} attempts over ${roundedSeconds(elapsedMs)} without the hub settling this record (latest state ${st}): nothing more is retried and the record stays ${st} for a human — a daemon start reconciles it afresh`;
      tapEvent(r, j.wi, EventRetryExhausted, {
        work_item: j.wi,
        state: st,
        attempts,
        elapsed_seconds: Math.trunc(elapsedMs / 1000),
        reason,
      });
      process.stderr.write(`runtime: ${j.wi}: ${reason}\n`);
      return;
    }
  }
  j.retryN++;
  j.retryExhausted = false;
  j.retryInMs = Math.min(Math.max(2 * j.retryInMs, r.cfg.endRetryBaseMs ?? 0), r.cfg.endRetryMaxMs ?? 0);
  j.retryPending = true;
  const timer = setTimeout(() => {
    r.signal.removeEventListener('abort', onAbort);
    j.retryPending = false; // consumed: the attempt runs now
    post(r, j.wi, () => r.lc.reconcile(j.wi));
  }, j.retryInMs);
  const onAbort = (): void => clearTimeout(timer); // the shutdown ends the waiting chain
  r.signal.addEventListener('abort', onAbort, { once: true });
}

/** job.retryChainNote (actor.go:204): the operator-facing tail of an answer about an operation the retry chain owns. */
export function retryChainNote(j: JobCore, live: string): string {
  if (j.retryExhausted) {
    return 'its retry chain is exhausted (retry_exhausted) and nothing retries it any more — restart the daemon (`pf ops shutdown`, then `pf daemon ensure`), whose start reconciles the record afresh';
  }
  return live;
}

/** job.closeRetryNote (actor.go:215): retryChainNote for a close. */
export function closeRetryNote(j: JobCore): string {
  return retryChainNote(j, "retried with backoff until the chain's bound; a typed 4xx refusal parks the record");
}

/** job.retryOutstanding (actor.go:222): the actor's next retry is already on a timer. */
export function retryOutstanding(j: JobCore): boolean {
  return j.retryPending;
}

/** Runtime.Idle (actor.go:230): no work item has an operation queued or running. */
export function idle(r: Runtime): boolean {
  return r.boxes.size === 0;
}

/** Runtime.Busy (actor.go:238): wi (any id form) has an operation queued or running. */
export function busy(r: Runtime, wi: string): boolean {
  return r.boxes.has(canonicalID(r, wi));
}

/** A work item's loop: runs the queued turns one at a time, then leaves (Go: the mailbox goroutine). */
async function runBox(r: Runtime, wi: string, box: mailbox): Promise<void> {
  await undefined; // a later tick: a turn never runs inside the post that queued it
  for (;;) {
    const next = box.q.shift();
    if (next === undefined) {
      if (r.boxes.get(wi) === box) r.boxes.delete(wi);
      return;
    }
    try {
      await next();
    } catch (err) {
      // Go's turns answer through their own channels and never panic; a throw here is a bug, not an answer
      process.stderr.write(`runtime: ${wi}: an actor turn threw: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
}

/** p, or signal's reason once signal aborts first (null = never). */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal | null): Promise<T> {
  if (signal === null) return p;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/** time.Duration.Round(time.Second).String() of a non-negative span in milliseconds. */
function roundedSeconds(ms: number): string {
  const total = Math.round(ms / 1000);
  if (total === 0) return '0s';
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  if (h > 0) return `${h}h${m}m${sec}s`;
  if (m > 0) return `${m}m${sec}s`;
  return `${sec}s`;
}

/** Runtime.tap without the import cycle's evaluation order: cfg.eventTap, none when unset. */
function tapEvent(r: Runtime, wi: string, kind: string, body: Record<string, unknown>): void {
  r.cfg.eventTap?.(wi, kind, body);
}
