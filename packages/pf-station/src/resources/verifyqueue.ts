// verifyqueue.ts — the heavy-run admission queue (polyforge#286 dev.29 E4). Go:
// internal/polyforge/daemon/verifyqueue.go. Every dispatch of a step declaring `resources: { admission: heavy }`
// asks it before its process starts; a run is admitted only while two gates are open at once:
//   - a global heavy-run slot: fewer than [daemon] max_concurrent_bars (live, default 2) admitted runs are running;
//   - the load: the 1-minute load average is below [daemon] bar_load_threshold (live, default cores-4, at least 1) —
//     ignored when the load cannot be read, and while no admitted run is running.
// A denied run waits in the admission order (priority, then the time it first queued, then arrival) and holds no
// process, no budget and no job slot. State is memory only (the driver's execution.json is the durable record).
//
// Reach: station code only — the drivers call it in-process through the VerifyAdmission port (cellAdmission); the
// status and watch faces read statusFace/waiting. No route serves it.

import type { protocol } from '@polyforge/pf-core/contract';
import type { driver } from '@polyforge/pf-engine/seams';

/** The construction knobs (tests inject both). */
export interface VerifyQueueOptions {
  /** the 1-minute load average; null = unknown (the load gate is ignored). Default readLoadAvg */
  load?: () => number | null;
  /** stamps an entry that carries no since; default () => new Date() */
  now?: () => Date;
}

/** Go vqEntry: one ask, queued until granted, then running until released (the driver's AdmissionTicket). */
export interface VerifyTicket extends driver.AdmissionTicket {}

/** Go verifyWaiting: one work item's queued state for the watch and status faces. */
export interface VerifyWaiting {
  position: number;
  reason: string;
  since: Date;
}

/** Go verifyQueue: one per Host (shared by its Cells), or one per station when unhosted. */
export class VerifyQueue {
  /** Go newVerifyQueue: the configured slot count and load threshold (0 = the default). */
  constructor(maxBars: number, threshold: number, opts?: VerifyQueueOptions) {
    void maxBars, threshold, opts;
  }
  /** Go SetLimits: re-sets the configured values (0 = the default) and admits what they now allow */
  setLimits(maxBars: number, threshold: number): void {
    void maxBars, threshold;
    throw new Error('unimplemented: VerifyQueue.setLimits');
  }
  /** Go enter: queues one ask and admits what the gates allow now */
  enter(req: driver.AdmissionRequest): VerifyTicket {
    void req;
    throw new Error('unimplemented: VerifyQueue.enter');
  }
  /** Go Tick: re-evaluates the queue (the dispatch tick) */
  tick(): void {
    throw new Error('unimplemented: VerifyQueue.tick');
  }
  /** Go queuedFor: a run of wi waits in the queue (it then holds no job slot) */
  queuedFor(wi: string): boolean {
    void wi;
    throw new Error('unimplemented: VerifyQueue.queuedFor');
  }
  /** Go waiting: wi's queued state; null when no run of wi is queued */
  waiting(wi: string): VerifyWaiting | null {
    void wi;
    throw new Error('unimplemented: VerifyQueue.waiting');
  }
  /** Go statusFace: wi's queued state as the status face's job row shows it (null = not queued) */
  statusFace(wi: string): protocol.WatchVerifyQueue | null {
    void wi;
    throw new Error('unimplemented: VerifyQueue.statusFace');
  }
}

/** Go readLoadAvg: the 1-minute load average (null where there is none). */
export function readLoadAvg(): number | null {
  throw new Error('unimplemented: readLoadAvg');
}

/** Go cellAdmission: a Cell's driver.VerifyAdmission over the (possibly shared) queue — port factory. */
export function cellAdmission(q: VerifyQueue): driver.VerifyAdmission {
  void q;
  throw new Error('unimplemented: cellAdmission');
}
