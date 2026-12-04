// landingcache.ts — the station's last successful landing-lock projection per work item (polyforge#245 epic 3/3,
// Q1/Q2; polyforge#286 dev.29 E4). Go: internal/polyforge/daemon/landingcache.go. A watch snapshot reads the
// projection from the hub on every request; when that read fails, the last successful snapshot still answers while it
// is younger than the ticket's 15 s window and is marked stale after it. The age is the server's own observation gap
// (as_of − observed_at) plus this station's monotonic time since receipt, so two machines' wall clocks are never
// subtracted.
//
// Reach: station code only; a step or task agent sees the projection through the watch route (E3), never this cache.

import type { api } from '@polyforge/pf-core/contract';

/** Go leaseSnapCache. */
export class LeaseSnapCache {
  /** monotonic is the receipt clock in ms (Go time.Now's monotonic reading; default performance.now). */
  constructor(monotonic?: () => number) {
    void monotonic;
  }
  /** Go put: stores a copy of one fresh projection (only the hub's answer is stored, so the cache cannot renew itself) */
  put(wi: string, lock: api.LeaseProjection | null): void {
    void wi, lock;
    throw new Error('unimplemented: LeaseSnapCache.put');
  }
  /** Go get: the cached projection (a copy) and its age in ms (server gap plus local elapsed); null = none */
  get(wi: string): [lock: api.LeaseProjection, ageMs: number] | null {
    void wi;
    throw new Error('unimplemented: LeaseSnapCache.get');
  }
  /** Go drop: forgets a ticket's projection (a terminal hub status outranks a leftover waiting snapshot) */
  drop(wi: string): void {
    void wi;
    throw new Error('unimplemented: LeaseSnapCache.drop');
  }
}
