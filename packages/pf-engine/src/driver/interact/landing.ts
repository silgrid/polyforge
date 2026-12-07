// Go: internal/polyforge/driver/landing.go — the lane-declared landing-lock interval (polyforge#245;
// polyforge#286 dev.29 D2d). A lane declaring `landing_lock: {enter, exit}` runs the closed step range under one
// server landing lease of its task repositories: taken before the enter step dispatches, held across the
// interval's dispatches, released when the interval ends or the workflow leaves it; a lost lease, an ask of a
// non-gate step or a blocked workflow re-enters at the enter step (charged to no rewind budget). The manager is
// cfg.intervalLeases (K0 driver.IntervalLeases, implemented by E4); tokens never reach a step, an event or a log.
// leaseInterval is D2a's (driver/state).

import { gostd } from '@polyforge/pf-core';
import type { driver } from '../../seams/index.ts';
import { currentSpawnN, fact, snapshot } from '../loop/index.ts';
import { TransLeaseMark, TransLeaseReentry, emit, leaseInterval, now, stepBlockedPrefix, transition, type DriverCore } from '../state/index.ts';
import { parkedAsk } from './ask.ts';
import { WrappedError } from '@polyforge/pf-core/errors';
import { sleepFor } from './internal.ts';

/** Go's `hold.(leaseCycleInfo)`: the optional face a station lease group implements. */
function cycleInfoOf(hold: driver.IntervalLease): driver.LeaseCycleInfo | null {
  const h = hold as Partial<driver.LeaseCycleInfo>;
  return typeof h.cycle === 'function' && typeof h.keys === 'function' ? (hold as unknown as driver.LeaseCycleInfo) : null;
}

/** time.Time.UTC().Format(time.RFC3339Nano) of a Date. */
function rfc3339Nano(t: Date): string {
  return gostd.formatRFC3339NanoUTC(BigInt(t.getTime()) * 1_000_000n);
}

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
  const info = cycleInfoOf(hold);
  if (info !== null) {
    const c = info.cycle();
    return [c !== '' ? c : fallbackCycle, info.keys()];
  }
  return [fallbackCycle, null];
}

/** Go: leaseEventKeys — landing keys as the event body's non-secret list. */
export function leaseEventKeys(keys: readonly driver.LeaseKey[] | null): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const k of keys ?? []) {
    const row: Record<string, unknown> = { repo: k.repo, branch: k.branch, position: k.position, queued_ms: k.queuedMs };
    if (k.since !== null) row.since = rfc3339Nano(k.since);
    out.push(row);
  }
  return out;
}

/** Go: inLeaseInterval — whether stepID's dispatch runs under the interval's lease. */
export function inLeaseInterval(d: DriverCore, stepID: string): boolean {
  const iv = leaseInterval(d);
  if (iv === null) return false;
  const i = d.workflow.indexOf(stepID);
  return i !== null && i >= iv[0] && i <= iv[1];
}

/** Go: releaseLease — gives the held lease group back (idempotent) and names why (merge_lock_released). */
export async function releaseLease(d: DriverCore, reason: string): Promise<void> {
  if (d.leaseHold === null) return;
  const hold = d.leaseHold;
  const [cycle, keys] = leaseInfo(hold, '');
  hold.release();
  d.leaseHold = null;
  const body: Record<string, unknown> = { reason, requeue_count: leaseRequeues(d) };
  if (cycle !== '') body.cycle_id = cycle;
  if (keys !== null && keys.length > 0) body.keys = leaseEventKeys(keys);
  await emit(d, EvLeaseReleased, body);
}

/** Go: emitLeaseLoss — the renew_failed then lost pair a renewal failure produces. */
export async function emitLeaseLoss(d: DriverCore, stepID: string): Promise<void> {
  if (d.leaseHold === null) return;
  const [cycle, keys] = leaseInfo(d.leaseHold, '');
  const body: Record<string, unknown> = { step: stepID, requeue_count: leaseRequeues(d) };
  if (cycle !== '') body.cycle_id = cycle;
  if (keys !== null && keys.length > 0) body.keys = leaseEventKeys(keys);
  await emit(d, EvLeaseRenewFailed, { ...body, reason: 'renew_failed' });
  await emit(d, EvLeaseLost, { ...body, reason: 'lost' });
}

/** Go: leaseRequeues — how many times this driver re-entered the interval after a release (memory only). */
export function leaseRequeues(d: DriverCore): number {
  if (d.leaseHolds <= 1) return 0;
  return d.leaseHolds - 1;
}

/**
 * Go: releaseLeaseForAsk — releases the interval's lease before the driver parks on the owner's question; a
 * non-gate step's ask persists the re-entry at the enter step.
 */
export async function releaseLeaseForAsk(d: DriverCore, stepID: string): Promise<void> {
  if (!inLeaseInterval(d, stepID)) return;
  if (d.leaseHold !== null) {
    // Owner ruling 2026-11-24 (1A): a gate's ask (verification's waiver, the human merge's person) resumes that
    // gate in place; an ask of a non-gate step re-enters at the declared enter step after the reply, and that intent
    // is persisted so a restart lands it too.
    const spec = d.workflow.step(stepID);
    if (spec === null || !spec.gate) {
      await markLeaseReentry(d);
      d.leaseReentry = true;
    }
    await releaseLease(d, 'ask');
  }
}

/**
 * Whether the park keeps its gate in place inside the interval: the gate handed off blocked itself (a person's
 * merge or review, a red only a person can settle), so its resume must not re-run sync over work a person may
 * already have landed.
 */
export function parkKeepsGate(d: DriverCore): boolean {
  const spec = d.workflow.step(snapshot(d).current_step ?? '');
  return spec !== null && spec.gate === true && (snapshot(d).blocked_reason ?? '').startsWith(stepBlockedPrefix);
}

/** Marks the interval's re-entry for a blocked workflow, unless the park keeps its gate in place. */
export async function markParkReentry(d: DriverCore): Promise<void> {
  if (parkKeepsGate(d)) return;
  await markLeaseReentry(d);
}

/**
 * Go: markLeaseReentry — persists the interval's enter step as the re-entry point (lease_mark transition) when the
 * current step is inside the interval past its enter step; a failed write is ignored (Go: `_ =`).
 */
export async function markLeaseReentry(d: DriverCore): Promise<void> {
  const iv = leaseInterval(d);
  if (iv === null) return;
  const [enter, exit] = iv;
  const cur = snapshot(d).current_step ?? '';
  const i = d.workflow.indexOf(cur);
  if (i === null || i < enter || i > exit || i === enter) return;
  try {
    await transition(d, { kind: TransLeaseMark, leaseReentry: d.workflow.steps[enter]!.id, spawnN: currentSpawnN(d) });
  } catch {
    // Go: `_ = d.transition(...)` — the mark is best effort; a refused write leaves no re-entry
  }
}

/**
 * Go: consumeLeaseReentry — lands a persisted re-entry once no ask is open. Resolves true when it wrote something
 * (the caller plans again); rejects when the lease_reentry transition failed.
 */
export async function consumeLeaseReentry(d: DriverCore): Promise<boolean> {
  if ((snapshot(d).lease_reentry ?? '') === '') return false;
  if ((await parkedAsk(d)) !== null) return false;
  const iv = leaseInterval(d);
  const cur = snapshot(d).current_step ?? '';
  const i = d.workflow.indexOf(cur);
  if (iv === null || i === null || i < iv[0] || i > iv[1] || i === iv[0]) {
    try {
      await transition(d, { kind: TransLeaseMark, spawnN: currentSpawnN(d) });
    } catch {
      // Go: `_ = d.transition(...)`
    }
    return true;
  }
  await transition(d, { kind: TransLeaseReentry, stepID: cur, spawnN: currentSpawnN(d) });
  return true;
}

/**
 * Go: watchLease — terminates run (bounded 5 s) once hold reports a lost lease; one poll a second until stop
 * aborts (the caller aborts it when the dispatch ends). Never rejects.
 */
export async function watchLease(d: DriverCore, run: driver.StepRun, hold: driver.IntervalLease | null, stop: AbortSignal): Promise<void> {
  while (await sleepFor(1000, stop)) {
    if (hold !== null && hold.err() !== null) {
      try {
        await run.terminate(5000);
      } catch {
        // Go: `_ = run.Terminate(...)`
      }
      return;
    }
  }
}

/**
 * Go: ensureLease — takes the interval's lease before a dispatch inside it, releases it when the planned step is
 * outside, and lands a lock-loss or ask re-entry as a rewind to the enter step. Resolves true when it wrote that
 * rewind (the caller plans again); rejects when the re-entry transition or the hold failed.
 */
export async function ensureLease(d: DriverCore, signal: AbortSignal, stepID: string): Promise<boolean> {
  const iv = leaseInterval(d);
  if (iv === null) {
    await releaseLease(d, 'lane declares no lease_interval');
    return false;
  }
  const enter = iv[0];
  if (!inLeaseInterval(d, stepID)) {
    await releaseLease(d, 'left the landing-lock interval');
    return false;
  }
  if (d.leaseHold !== null) {
    if (d.leaseHold.err() === null) return false;
    await emitLeaseLoss(d, stepID);
    await markLeaseReentry(d);
    await releaseLease(d, 'lost');
    d.leaseReentry = true;
  }
  if (d.leaseReentry) {
    d.leaseReentry = false;
    const target = d.workflow.steps[enter]!.id;
    if (stepID !== target) {
      try {
        await transition(d, {
          kind: TransLeaseReentry,
          stepID,
          reason: 'the landing lock was released (an ask, a lost lease or a step failure): the interval re-enters at ' + target,
          spawnN: currentSpawnN(d),
        });
      } catch (err) {
        throw new WrappedError(`driver: landing-lock re-entry failed: `, err);
      }
      return true;
    }
    // Already standing on the declared enter step: no rewind is needed, but the re-entry still takes the lease
    // BEFORE it dispatches (a return here would run the enter step outside the lock — review r4#1).
  }
  // A driver built without the station's manager (the unit tests' lanes) runs no lease.
  const leases = d.cfg.intervalLeases ?? null;
  if (leases === null) return false;
  const repos = [...(d.claimRepos ?? [])];
  const next = d.leaseHolds + 1;
  let cycleID = d.wi.id + '#' + String(next);
  const announced = new Set<string>();
  let announcedAny = false;
  // the last queue observation (Go's position, since)
  const seen: { position: number; since: Date | null } = { position: 0, since: null };
  // Go's queued callback emits synchronously inside Hold; TS chains the emits in call order and Hold's answer waits
  // for them, so the events keep Go's order (every queued before granted).
  let emits: Promise<void> = Promise.resolve();
  const queued = (q: driver.LeaseQueue): void => {
    const id = q.repo + '\n' + q.branch;
    if (announced.has(id)) return;
    announced.add(id);
    if (q.cycle !== '') cycleID = q.cycle;
    seen.position = q.position;
    seen.since = q.since;
    const body: Record<string, unknown> = {
      step: stepID,
      cycle_id: cycleID,
      position: q.position,
      requeue_count: next - 1,
      reason: 'waiting',
    };
    if (q.since !== null) body.since = rfc3339Nano(q.since);
    body.keys = [{ repo: q.repo, branch: q.branch, position: q.position, queued_ms: 0 }];
    emits = emits.then(() => emit(d, EvLeaseQueued, body));
    if (!announcedAny) {
      announcedAny = true;
      fact(d, { kind: 'step_queued', step: stepID, reason: 'waiting for the landing lock' });
    }
  };
  let hold: driver.IntervalLease;
  try {
    hold = await leases.hold(signal, d.wi.id, d.wi.capsuleDir, repos, queued);
  } catch (err) {
    await emits;
    throw new WrappedError(`taking the landing lock: `, err);
  }
  await emits;
  d.leaseHolds = next;
  d.leaseHold = hold;
  const [cycle, keys] = leaseInfo(hold, cycleID);
  // An immediately granted key still formed a 0 ms queued→granted pair (Q4); announce each key this cycle did not
  // see queue.
  for (const k of keys ?? []) {
    const id = k.repo + '\n' + k.branch;
    if (announced.has(id)) continue;
    announced.add(id);
    const body: Record<string, unknown> = {
      step: stepID,
      cycle_id: cycle,
      requeue_count: next - 1,
      reason: 'waiting',
      position: k.position,
      queued_ms: 0,
      keys: [{ repo: k.repo, branch: k.branch, position: k.position, queued_ms: 0 }],
    };
    if (k.since !== null) body.since = rfc3339Nano(k.since);
    await emit(d, EvLeaseQueued, body);
  }
  const body: Record<string, unknown> = { step: stepID, cycle_id: cycle, reason: 'granted', requeue_count: next - 1 };
  if (keys !== null && keys.length > 0) {
    body.keys = leaseEventKeys(keys);
    body.position = keys[0]!.position;
    body.queued_ms = keys[0]!.queuedMs;
    for (const k of keys) {
      if (k.queuedMs > 0) {
        body.queued_ms = k.queuedMs;
        break;
      }
    }
  } else if (announcedAny) {
    body.position = seen.position;
    if (seen.since !== null) body.queued_ms = now(d).getTime() - seen.since.getTime();
  }
  await emit(d, EvLeaseGranted, body);
  return false;
}
