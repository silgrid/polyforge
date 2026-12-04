// Go: internal/polyforge/driver/landing.go — the lane-declared landing-lock interval (polyforge#245;
// polyforge#286 dev.29 D2d). A lane declaring `landing_lock: {enter, exit}` runs the closed step range under one
// server landing lease of its task repositories: taken before the enter step dispatches, held across the
// interval's dispatches, released when the interval ends or the workflow leaves it; a lost lease, an ask of a
// non-gate step or a blocked workflow re-enters at the enter step (charged to no rewind budget). The manager is
// cfg.intervalLeases (K0 driver.IntervalLeases, implemented by E4); tokens never reach a step, an event or a log.
// leaseInterval is D2a's (driver/state).

import type { driver } from '../../seams/index.ts';
import type { DriverCore } from '../state/index.ts';

/** The landing-lock events (non-secret: the ticket, the interval, the queue position and the reason). */
export const EvLeaseQueued = 'merge_lock_queued';
export const EvLeaseGranted = 'merge_lock_granted';
export const EvLeaseRenewFailed = 'merge_lock_renew_failed';
export const EvLeaseReleased = 'merge_lock_released';
export const EvLeaseLost = 'merge_lock_lost';

/**
 * Go: leaseInfo — the group's cycle id and keys (a lease with the LeaseCycleInfo face), or fallbackCycle and no key
 * list for one without it.
 */
export function leaseInfo(hold: driver.IntervalLease, fallbackCycle: string): [cycle: string, keys: driver.LeaseKey[] | null] {
  void hold, fallbackCycle;
  throw new Error('unimplemented: leaseInfo');
}

/** Go: leaseEventKeys — landing keys as the event body's non-secret list. */
export function leaseEventKeys(keys: readonly driver.LeaseKey[] | null): Record<string, unknown>[] {
  void keys;
  throw new Error('unimplemented: leaseEventKeys');
}

/** Go: inLeaseInterval — whether stepID's dispatch runs under the interval's lease. */
export function inLeaseInterval(d: DriverCore, stepID: string): boolean {
  void d, stepID;
  throw new Error('unimplemented: inLeaseInterval');
}

/** Go: releaseLease — gives the held lease group back (idempotent) and names why (merge_lock_released). */
export async function releaseLease(d: DriverCore, reason: string): Promise<void> {
  void d, reason;
  throw new Error('unimplemented: releaseLease');
}

/** Go: emitLeaseLoss — the renew_failed then lost pair a renewal failure produces. */
export async function emitLeaseLoss(d: DriverCore, stepID: string): Promise<void> {
  void d, stepID;
  throw new Error('unimplemented: emitLeaseLoss');
}

/** Go: leaseRequeues — how many times this driver re-entered the interval after a release (memory only). */
export function leaseRequeues(d: DriverCore): number {
  void d;
  throw new Error('unimplemented: leaseRequeues');
}

/**
 * Go: releaseLeaseForAsk — releases the interval's lease before the driver parks on the owner's question; a
 * non-gate step's ask persists the re-entry at the enter step.
 */
export async function releaseLeaseForAsk(d: DriverCore, stepID: string): Promise<void> {
  void d, stepID;
  throw new Error('unimplemented: releaseLeaseForAsk');
}

/**
 * Go: markLeaseReentry — persists the interval's enter step as the re-entry point (lease_mark transition) when the
 * current step is inside the interval past its enter step; a failed write is ignored (Go: `_ =`).
 */
export async function markLeaseReentry(d: DriverCore): Promise<void> {
  void d;
  throw new Error('unimplemented: markLeaseReentry');
}

/**
 * Go: consumeLeaseReentry — lands a persisted re-entry once no ask is open. Resolves true when it wrote something
 * (the caller plans again); rejects when the lease_reentry transition failed.
 */
export async function consumeLeaseReentry(d: DriverCore): Promise<boolean> {
  void d;
  throw new Error('unimplemented: consumeLeaseReentry');
}

/**
 * Go: watchLease — terminates run (bounded 5 s) once hold reports a lost lease; one poll a second until stop
 * aborts (the caller aborts it when the dispatch ends). Never rejects.
 */
export async function watchLease(d: DriverCore, run: driver.StepRun, hold: driver.IntervalLease | null, stop: AbortSignal): Promise<void> {
  void d, run, hold, stop;
  throw new Error('unimplemented: watchLease');
}

/**
 * Go: ensureLease — takes the interval's lease before a dispatch inside it, releases it when the planned step is
 * outside, and lands a lock-loss or ask re-entry as a rewind to the enter step. Resolves true when it wrote that
 * rewind (the caller plans again); rejects when the re-entry transition or the hold failed.
 */
export async function ensureLease(d: DriverCore, signal: AbortSignal, stepID: string): Promise<boolean> {
  void d, signal, stepID;
  throw new Error('unimplemented: ensureLease');
}
