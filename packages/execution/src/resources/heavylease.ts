// heavylease.ts — the command-level heavy-run lease behind `pf step heavy`: a running dispatch asks the Host's one
// heavy-run queue (VerifyQueue.enterCommand — the same slots, load gate and order a step-level admission uses) for
// one command. A lease is bound to the dispatch the step token names and lives in memory only: it ends when the
// command releases it, when its holder stops renewing it for ttlMs (the CLI killed), or when the dispatch ends.
// A dispatch that already holds an admitted slot (its step's own admission, or another lease) re-enters at once,
// so a heavy command inside an admitted step, or one nested in another, never waits behind itself.
//
// Reach: station code only — the step face's heavy verbs (step/stepheavy.ts), whose callers are step agents.

import { randomUUID } from 'node:crypto';
import type { VerifyQueue, VerifyTicket } from './verifyqueue.ts';

/** The dispatch a lease belongs to (the step token's claims). */
export interface HeavyDispatch {
  wi: string;
  step: string;
  spawn: number;
}

/** What an enter or a wait answers. lease "" = re-entered (no lease of its own). */
export interface HeavyAnswer {
  lease: string;
  granted: boolean;
  reentrant: boolean;
  position: number;
  reason: string;
}

/** The construction knobs (tests inject them). */
export interface HeavyLeasesOptions {
  /** ms since the epoch; default Date.now */
  now?: () => number;
  /** a lease nobody renewed for this long is released; default DefaultHeavyTTLms */
  ttlMs?: number;
  /** the dispatch started (true) or stopped (false) waiting for a slot: the supervisor judges nothing meanwhile */
  onWait?: (d: HeavyDispatch, waiting: boolean) => void;
}

/** The renew deadline: the CLI renews every 30 s, so three missed renewals release the slot. */
export const DefaultHeavyTTLms = 90_000;

/** HeavyLeaseGone: the lease is unknown, expired or another dispatch's. */
export class HeavyLeaseGone extends Error {}

class Lease {
  granted = false;
  seen: number;
  readonly id: string;
  readonly d: HeavyDispatch;
  readonly key: string;
  readonly ticket: VerifyTicket;
  constructor(id: string, d: HeavyDispatch, key: string, ticket: VerifyTicket, now: number) {
    this.id = id;
    this.d = d;
    this.key = key;
    this.ticket = ticket;
    this.seen = now;
  }
}

function sameDispatch(a: HeavyDispatch, b: HeavyDispatch): boolean {
  return a.wi === b.wi && a.step === b.step && a.spawn === b.spawn;
}

const reentered: HeavyAnswer = { lease: '', granted: true, reentrant: true, position: 0, reason: '' };

/** HeavyLeases: one per Cell, over the Host's shared queue. */
export class HeavyLeases {
  readonly #queue: VerifyQueue;
  readonly #now: () => number;
  readonly #ttl: number;
  readonly #onWait: (d: HeavyDispatch, waiting: boolean) => void;
  readonly #leases = new Map<string, Lease>();

  constructor(queue: VerifyQueue, opts?: HeavyLeasesOptions) {
    this.#queue = queue;
    this.#now = opts?.now ?? Date.now;
    this.#ttl = opts?.ttlMs ?? DefaultHeavyTTLms;
    this.#onWait = opts?.onWait ?? (() => {});
  }

  /**
   * enter asks a slot for one command of d. outer names the lease of an enclosing `pf step heavy` (its environment);
   * key identifies the command, so the same command run again after a wait bound keeps its place.
   */
  enter(d: HeavyDispatch, key: string, priority: string, outer = ''): HeavyAnswer {
    this.sweep();
    const o = outer === '' ? undefined : this.#leases.get(outer);
    if (o !== undefined && sameDispatch(o.d, d) && o.granted) {
      o.seen = this.#now();
      return reentered;
    }
    for (const l of this.#leases.values()) {
      if (sameDispatch(l.d, d) && l.key === key && !l.granted) {
        l.seen = this.#now();
        return this.#answer(l);
      }
    }
    if (this.#queue.admittedFor(d.wi)) return reentered;
    const ticket = this.#queue.enterCommand({ wi: d.wi, step: d.step, priority, since: new Date(this.#now()) });
    const l = new Lease(randomUUID(), d, key, ticket, this.#now());
    this.#leases.set(l.id, l);
    const [pos] = ticket.state();
    if (pos === 0) l.granted = true;
    else {
      this.#onWait(d, true);
      void ticket.ready().then(() => {
        if (!this.#leases.has(l.id)) return;
        l.granted = true;
        this.#onWait(d, false);
      });
    }
    return this.#answer(l);
  }

  /** wait holds the call until the lease is granted, maxMs passed or the caller left; answers its state then. */
  async wait(d: HeavyDispatch, id: string, maxMs: number, signal?: AbortSignal): Promise<HeavyAnswer> {
    const l = this.#own(d, id);
    l.seen = this.#now();
    if (!l.granted) {
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      await Promise.race([
        l.ticket.ready(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, maxMs));
        }),
        new Promise<void>((resolve) => {
          onAbort = resolve;
          signal?.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
      clearTimeout(timer);
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
      // the ready() continuation in enter flips granted; read the ticket itself so the answer never lags it
      if (l.ticket.state()[0] === 0) l.granted = true;
    }
    l.seen = this.#now();
    return this.#answer(l);
  }

  /** renew keeps a lease alive while its command runs. */
  renew(d: HeavyDispatch, id: string): HeavyAnswer {
    const l = this.#own(d, id);
    l.seen = this.#now();
    return this.#answer(l);
  }

  /** release gives the slot back (or leaves the queue); an unknown lease is already gone. */
  release(d: HeavyDispatch, id: string): void {
    const l = this.#leases.get(id);
    if (l === undefined || !sameDispatch(l.d, d)) return;
    this.#drop(l);
  }

  /** releaseDispatch ends every lease of a dispatch that ended. */
  releaseDispatch(wi: string, step: string, spawn: number): void {
    for (const l of [...this.#leases.values()]) if (sameDispatch(l.d, { wi, step, spawn })) this.#drop(l);
  }

  /** sweep releases every lease nobody renewed within the TTL. */
  sweep(): void {
    const now = this.#now();
    for (const l of [...this.#leases.values()]) if (now - l.seen > this.#ttl) this.#drop(l);
  }

  /** The live leases' count (tests). */
  get size(): number {
    return this.#leases.size;
  }

  #own(d: HeavyDispatch, id: string): Lease {
    this.sweep();
    const l = this.#leases.get(id);
    if (l === undefined || !sameDispatch(l.d, d)) {
      throw new HeavyLeaseGone(`heavy lease ${id} is not held by this dispatch (released, expired after ${this.#ttl / 1000} s without a renewal, or never taken): run the command again`);
    }
    return l;
  }

  #drop(l: Lease): void {
    this.#leases.delete(l.id);
    const waiting = !l.granted;
    l.ticket.release();
    if (waiting) this.#onWait(l.d, false);
  }

  #answer(l: Lease): HeavyAnswer {
    const [position, reason] = l.ticket.state();
    return { lease: l.id, granted: l.granted || position === 0, reentrant: false, position, reason };
  }
}
