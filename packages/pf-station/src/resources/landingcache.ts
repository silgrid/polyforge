// landingcache.ts — the station's last successful landing-lock projection per work item (polyforge#245 epic 3/3,
// Q1/Q2; polyforge#286 dev.29 E4). Go: internal/polyforge/daemon/landingcache.go. A watch snapshot reads the
// projection from the hub on every request; when that read fails, the last successful snapshot still answers while it
// is younger than the ticket's 15 s window and is marked stale after it. The age is the server's own observation gap
// (as_of − observed_at) plus this station's monotonic time since receipt, so two machines' wall clocks are never
// subtracted.
//
// Reach: station code only; a step or task agent sees the projection through the watch route (E3), never this cache.

import { performance } from 'node:perf_hooks';
import { parseRFC3339Nano } from '@polyforge/pf-core/capsule';
import type { api } from '@polyforge/pf-core/contract';

/** Go: a copy of the projection — its keys slice copied (nil when empty, as append(nil, keys...) answers). */
function copyOf(lock: api.LeaseProjection): api.LeaseProjection {
  const keys = lock.keys ?? null;
  return { ...lock, keys: keys === null || keys.length === 0 ? null : keys.map((k) => ({ ...k })) };
}

/** Go leaseSnapCache. */
export class LeaseSnapCache {
  readonly #monotonic: () => number;
  readonly #entries = new Map<string, { lock: api.LeaseProjection; at: number }>();

  /** monotonic is the receipt clock in ms (Go time.Now's monotonic reading; default performance.now). */
  constructor(monotonic?: () => number) {
    this.#monotonic = monotonic ?? (() => performance.now());
  }
  /** Go put: stores a copy of one fresh projection (only the hub's answer is stored, so the cache cannot renew itself) */
  put(wi: string, lock: api.LeaseProjection | null): void {
    if (wi === '' || lock === null) return;
    this.#entries.set(wi, { lock: copyOf(lock), at: this.#monotonic() });
  }
  /** Go get: the cached projection (a copy) and its age in ms (server gap plus local elapsed); null = none */
  get(wi: string): [lock: api.LeaseProjection, ageMs: number] | null {
    const e = this.#entries.get(wi);
    if (e === undefined) return null;
    let age = this.#monotonic() - e.at;
    const d = parseRFC3339Nano(e.lock.as_of ?? '');
    const o = parseRFC3339Nano(e.lock.observed_at ?? '');
    if (d !== null && o !== null && d > o) age += Number(d - o) / 1e6;
    return [copyOf(e.lock), age];
  }
  /** Go drop: forgets a ticket's projection (a terminal hub status outranks a leftover waiting snapshot) */
  drop(wi: string): void {
    this.#entries.delete(wi);
  }
}
