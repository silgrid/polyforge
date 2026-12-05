// core.ts — the driver's shared field table (polyforge#286 dev.29 D2a, freeze F13). Go:
// internal/polyforge/driver/driver.go:224 Driver, and the field types it carries for the other driver lanes
// (handoff.go:87 cleanupParkFlavor, relay.go:282 relayRequest).
//
// The Go driver is one struct whose methods spread over 15 files and four TS lanes (D2a state, D2b prompt, D2c
// loop, D2d interact). TS keeps the struct as the plain field table `DriverCore` and turns every method into a
// function over it (`func (d *Driver) f(…)` → `f(d: DriverCore, …)`), so each lane writes its own files and
// imports the others' functions from their module (`@polyforge/pf-engine/driver/<lane dir>`).
//
// Mapping (K0 interface.md §1, §3, plus):
// - `d.mu` (held across the persist in transition) → `mu: SerialLock`: transition runs its apply, persist and
//   emit inside `d.mu.run`; a `…Locked` function is synchronous and runs inside a caller's section (or, as
//   Go's memory-only readers, with no await between its read and its use).
// - A refused apply throws (Go returns the error before persisting); transition rejects with it.
// - The RFC3339Nano stamps of execution.json stay strings; where they are compared, the instant is a bigint of
//   nanoseconds (pf-core capsule.parseRFC3339Nano), Go's zero time being GoZeroTimeNs — a Date keeps only
//   milliseconds and would reorder two stamps of one millisecond.
// - execution.json's integers (version, attempt_seq, round, dispatch, wall_ms) are numbers.

import type { capsule } from '@polyforge/pf-core';
import type { driver } from '../../seams/index.ts';
import type { Delivery } from '../../spawn/index.ts';
import { Queue, WakeUp } from '../../supervise/index.ts';
import type { Workflow } from './workflow.ts';

// ---------------------------------------------------------------------------
// SerialLock: a Go mutex held across I/O.

/** A mutex held across awaits: run(fn) runs fn after every earlier run settled (FIFO), and answers its result. */
export interface SerialLock {
  run<T>(fn: () => Promise<T> | T): Promise<T>;
}

/** newSerialLock answers an unheld SerialLock. */
export function newSerialLock(): SerialLock {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run<T>(fn: () => Promise<T> | T): Promise<T> {
      const p = tail.then(() => fn());
      tail = p.then(
        () => undefined,
        () => undefined,
      );
      return p;
    },
  };
}

/** Go's zero time.Time in nanoseconds since the Unix epoch (0001-01-01T00:00:00Z). */
export const GoZeroTimeNs = -62135596800n * 1_000_000_000n;

// ---------------------------------------------------------------------------
// handoff.go, relay.go: the field types DriverCore carries for D2d.

/** Go: cleanupParkFlavor (handoff.go:87) — the path a cleanup_failed park sits on. */
export type CleanupParkFlavor = 0 | 1 | 2 | 3;
/** no cleanup_failed park (the zero value) */
export const cleanupParkNone: CleanupParkFlavor = 0;
/** the dispatch handed off; the park keeps the hand-off for the resume to settle */
export const cleanupParkKeptHandoff: CleanupParkFlavor = 1;
/** the dispatch died or exited without a hand-off */
export const cleanupParkFailedDispatch: CleanupParkFlavor = 2;
/** the dispatch asked the owner; the ask stays open */
export const cleanupParkOpenAsk: CleanupParkFlavor = 3;

/** Go: relayTaken (relay.go:293) — how the harness took a relayed message. */
export interface RelayTaken {
  delivery: Delivery;
  dropped: boolean;
  err: Error | null;
}

/**
 * Go: relayRequest (relay.go:282) — one owner message handed to the live dispatch's wait loop. `taken` answers
 * once (Go: a chan of capacity 1); `confirmed` settles once the marker was observed and the delivered line is on
 * the record (Go: a chan closed).
 */
export interface RelayRequest {
  line: capsule.AskLine;
  taken: PromiseWithResolvers<RelayTaken>;
  confirmed: PromiseWithResolvers<void>;
}

// ---------------------------------------------------------------------------
// driver.go:224: the field table.

/** The WIInfo a running driver holds (Go's value struct: every field present, "" = unset). */
export type DriverWI = Required<driver.WIInfo>;

/**
 * DriverCore is the per-WI execution driver's state (Go: Driver, driver.go:224). One per work item; Run (D2c) is
 * the only loop. Every field is Go's, in Go's order; `mu` and `askWriteMu` are SerialLocks (held across I/O).
 */
export interface DriverCore {
  wi: DriverWI;
  workflow: Workflow;
  /** the loaded graph BEFORE the skip set is applied (never mutated) */
  lane: Workflow;
  /** the skip-set id list currently applied to workflow (recomputed by each plan pass) */
  skips: string[] | null;
  exec: capsule.Execution;
  execPath: string;
  /** the task repos the station materialized for the claim (capsule.json repos, read once) */
  claimRepos: string[] | null;
  /** serializes every transition (the single write entry) */
  mu: SerialLock;
  /** serializes asks.jsonl's read-check-append pairs of the relay and the automatic reply */
  askWriteMu: SerialLock;
  spawnN: number;
  /** execution.json exists on disk (loaded, or written by the init transition) */
  initialized: boolean;
  cfg: driver.Config;
  log: driver.EventLogger | null;
  /** the candidate map of the dispatch in flight (or about to start): composed at that dispatch */
  cands: Map<string, string[]> | null;
  /** the per-step param values of the dispatch in flight (null = the lane defaults) */
  params: Map<string, Map<string, string>> | null;
  /** a transition's persist failed: memory may be ahead of execution.json; every further transition answers it */
  failed: Error | null;
  /** the "state changed, re-plan" signal to a Run loop parked on an open question (coalescing) */
  wake: WakeUp;
  /** the wall time (ms) of finished dispatches not yet written into the step's cumulative runtime */
  unbooked: Map<string, number>;
  /** the question id step_waiting_human was last sent for */
  waitingAnnounced: string;
  /** the stamp of the ask the awaiting_owner event was last emitted for in this driver life */
  inputEventFor: string;
  /** the flavor of the cleanup_failed park the resume just unblocked (cleanupParkNone = none) */
  resumeCleanupPark: CleanupParkFlavor;
  /** the open ask of the current dispatch the driver last read from asks.jsonl (null = none) */
  parked: capsule.AskLine | null;
  /** owner messages to the live dispatch's wait loop (Go: an unbuffered chan; see interface.md on abandonment) */
  relay: Queue<RelayRequest>;
  liveStep: string;
  liveSpawn: number;
  messageResume: string;
  /** the landing-lock interval's held lease group (null = none) */
  leaseHold: driver.IntervalLease | null;
  leaseReentry: boolean;
  /** the interval's hold cycles this driver made (memory-only across a restart) */
  leaseHolds: number;
  /** the dispatch in flight, as its dispatch_ended event names it (null = none since the last end) */
  dispatch: DispatchFacts | null;
}

/** One dispatch's facts from its start, for the dispatch_ended event at its end (polyforge#286 dev.31 FLEET). */
export interface DispatchFacts {
  step: string;
  spawnN: number;
  round: number;
  harness: string;
  model: string;
  effort: string;
  candidate: string;
  startedAt: Date;
}

/** What newDriverCore needs; the rest of DriverCore starts at Go's zero value (as driver.go:381 New builds it). */
export interface DriverCoreInit {
  wi: driver.WIInfo;
  workflow: Workflow;
  /** default: workflow */
  lane?: Workflow;
  skips?: string[] | null;
  exec: capsule.Execution;
  execPath: string;
  spawnN?: number;
  initialized?: boolean;
  cfg: driver.Config;
  claimRepos?: string[] | null;
}

/**
 * newDriverCore builds the field table New (D2c) answers after its loads: log = cfg.log, fresh locks, wake and
 * relay, an empty unbooked map, everything else zero.
 */
export function newDriverCore(init: DriverCoreInit): DriverCore {
  const wi = init.wi;
  return {
    wi: { id: wi.id ?? '', capsuleDir: wi.capsuleDir ?? '', bundleName: wi.bundleName ?? '', sessionHandle: wi.sessionHandle ?? '' },
    workflow: init.workflow,
    lane: init.lane ?? init.workflow,
    skips: init.skips ?? null,
    exec: init.exec,
    execPath: init.execPath,
    claimRepos: init.claimRepos ?? null,
    mu: newSerialLock(),
    askWriteMu: newSerialLock(),
    spawnN: init.spawnN ?? 0,
    initialized: init.initialized ?? false,
    cfg: init.cfg,
    log: init.cfg.log ?? null,
    cands: null,
    params: null,
    failed: null,
    wake: new WakeUp(),
    unbooked: new Map(),
    waitingAnnounced: '',
    inputEventFor: '',
    resumeCleanupPark: cleanupParkNone,
    parked: null,
    relay: new Queue<RelayRequest>(),
    liveStep: '',
    liveSpawn: 0,
    messageResume: '',
    leaseHold: null,
    leaseReentry: false,
    leaseHolds: 0,
    dispatch: null,
  };
}

// ---------------------------------------------------------------------------
// Go map reads of execution.json's steps.

/** Go: `exec.Steps[id]` — the step record (null when absent or recorded null; own keys only). */
export function stepOf(exec: capsule.Execution, id: string): capsule.Step | null {
  const steps = exec.steps;
  if (!steps || !Object.hasOwn(steps, id)) return null;
  return steps[id] ?? null;
}

/** Go: `_, ok := exec.Steps[id]` — whether the steps map has the key (its value may be null). */
export function hasStep(exec: capsule.Execution, id: string): boolean {
  return !!exec.steps && Object.hasOwn(exec.steps, id);
}

/** Go: `exec.Steps[id] = st` (the map is never nil in a loaded execution). */
export function setStep(exec: capsule.Execution, id: string, st: capsule.Step | null): void {
  exec.steps ??= {};
  exec.steps[id] = st;
}
