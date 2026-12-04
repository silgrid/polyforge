// contract.ts — Go: internal/polyforge/supervise/contract.go (polyforge#286 dev.29 D3c).
//
// The driver <-> supervisor contract of the v2 converge (v2-converge 2.2-2.5).
// The two sides live in the same engine process and talk through one Link per
// work item:
//
//   - driver -> supervisor FACTS (step_started, step_waiting_human,
//     step_ended, plus the additive exec_committed commit boundary notice and
//     step_retry_wait backoff declaration): an unbounded per-WI queue, the
//     sender never blocks and a fact is never dropped;
//   - supervisor -> driver VERDICTS (step_dead, driver_stalled): the same
//     queue shape in the other direction;
//   - harness output rides a third, MERGED channel: the harness translator
//     folds native records into one Tracker per dispatch (latest state only,
//     nothing queues), which the supervisor judges.
//
// The fence is the spawn ordinal: the driver accepts a verdict only for its
// current dispatch, at most one verdict and one failure record exist per
// dispatch, and every piece of supervisor state is per dispatch (created on
// step_started, dropped on step_ended).
//
// TS shape: Go's Fact / Verdict interfaces are discriminated unions on `kind`
// (the FactKind / VerdictKind string); durations are milliseconds; a Go zero
// time.Time is null; Go's `chan struct{}` wake-up (capacity 1) is WakeUp.

import { Tracker } from './tracker.ts';

/**
 * The supervisor's judgement of why a dispatch is dead (v2-converge 2.3).
 * Open like Go's `type Cause string`: persisted records may carry any value.
 */
export type Cause = string;

export const CauseHarnessSilent = 'harness_silent'; // rule 0
export const CauseModelError = 'model_error'; // rule 1 (error-ended turn)
export const CauseEndedWithoutResult = 'ended_without_result'; // rule 1 (ok-ended turn)
export const CauseModelHung = 'model_hung'; // rule 2
export const CauseToolHung = 'tool_hung'; // rule 3
export const CauseStepTimeoutLongTask = 'step_timeout_long_task'; // rule 4a
export const CauseStepTimeoutSlowModel = 'step_timeout_slow_model'; // rule 4b
/** The provider's transient throttle, judged by the driver's exit classification (polyforge#147 D7). */
export const CauseRateLimited = 'rate_limited';

/** How a dispatch ended, as reported by step_ended. */
export type Outcome = 'result' | 'exited_without_result' | 'awaiting_owner';

/** The dispatch delivered a result envelope. */
export const OutcomeResult: Outcome = 'result';
/** The process is gone (or was killed on a verdict / cancellation) and no usable envelope landed. */
export const OutcomeExitedWithoutResult: Outcome = 'exited_without_result';
/** The dispatch asked the owner and its process is gone with the ask still open (PR 6d). */
export const OutcomeAwaitingOwner: Outcome = 'awaiting_owner';

/**
 * The per-dispatch judging limits the driver sends with step_started (relaxed
 * values already folded in, 2.4). Absent / 0 = Go's zero value: the rule is
 * disabled (silence, tool, stepTimeout) or the documented default applies
 * (slow-model bounds).
 */
export interface Thresholds {
  /** X: no work-class signal after dispatch (rule 0) and no model output while waiting for the model (rule 2). */
  silenceMs?: number;
  /** Y: one tool running longer than this is tool_hung. */
  toolMs?: number;
  /** T: the CUMULATIVE step runtime bound. */
  stepTimeoutMs?: number;
  /** The step's own part of T, excluding the global step_timeout (the monitor recomputes T every tick). */
  stepTimeoutFloorMs?: number;
  /** The step runtime already spent by earlier dispatches of the same step; T is judged against this + age. */
  priorRuntimeMs?: number;
  /** Rule 4's single-call bounds (polyforge#51); 0 takes the documented default. */
  slowModelMedianLatencyMs?: number;
  slowModelP90LatencyMs?: number;
}

// ---------------------------------------------------------------------------
// Facts (driver -> supervisor).

/** Announces a dispatch. */
export interface StepStarted {
  readonly kind: 'step_started';
  step: string;
  spawnN: number;
  model?: string;
  /** The candidate's thinking effort (polyforge#176; '' = the harness default). */
  effort?: string;
  harness: string;
  /** The harness-native session id of the dispatch (polyforge#159; '' for pi). */
  harnessSession?: string;
  pid?: number;
  transcriptPath?: string;
  /** null = Go's zero time: the tracker's birth stands in. */
  startedAt: Date | null;
  thresholds: Thresholds;
  /** The dispatch resumes transcriptPath in place. */
  resumed?: boolean;
}

/** The driver parked on a human question; no dispatch timer runs while it lasts. */
export interface StepWaitingHuman {
  readonly kind: 'step_waiting_human';
  step: string;
  spawnN: number;
  questionId: string;
}

/** The driver holds a daemon-run verification in the heavy-run admission queue. */
export interface StepQueued {
  readonly kind: 'step_queued';
  step: string;
  reason: string;
}

/**
 * The dispatch's agent asked the owner and waits for the reply while its
 * process stays resident; waiting=true stops every rule, false resumes them.
 */
export interface StepOwnerWait {
  readonly kind: 'step_owner_wait';
  step: string;
  spawnN: number;
  waiting: boolean;
  askAt?: string;
}

/** Closes a dispatch. */
export interface StepEnded {
  readonly kind: 'step_ended';
  step: string;
  spawnN: number;
  outcome: Outcome;
  exitCode: number;
  lastError?: string;
}

/** The backoff the driver waits before its next dispatch of step; the stall clock starts at until. */
export interface StepRetryWait {
  readonly kind: 'step_retry_wait';
  step: string;
  cause: string;
  /** null = Go's zero time. */
  until: Date | null;
}

/** The commit-boundary notice: the driver persisted a new execution.json version. */
export interface ExecCommitted {
  readonly kind: 'exec_committed';
  version: number;
  step?: string;
}

/** One driver -> supervisor message. */
export type Fact =
  | StepStarted
  | StepWaitingHuman
  | StepOwnerWait
  | StepQueued
  | StepEnded
  | StepRetryWait
  | ExecCommitted;

/** Go: Fact.FactKind. */
export function factKind(f: Fact): string {
  return f.kind;
}

// ---------------------------------------------------------------------------
// Verdicts (supervisor -> driver).

/** The dispatch is judged dead. */
export interface StepDead {
  readonly kind: 'step_dead';
  step: string;
  spawnN: number;
  cause: Cause;
  evidence: string;
  /** The harness's own error text of the error-ended turn (model_error only). */
  turnError?: string;
}

/** The driver sat between steps (not waiting on a human) longer than the stall bound. */
export interface DriverStalled {
  readonly kind: 'driver_stalled';
  durationMs: number;
  /** The gap the driver is stuck in ("between_steps"). */
  phase: string;
}

/** One supervisor -> driver message. */
export type Verdict = StepDead | DriverStalled;

/** Go: Verdict.VerdictKind. */
export function verdictKind(v: Verdict): string {
  return v.kind;
}

// ---------------------------------------------------------------------------
// WakeUp: Go's `make(chan struct{}, 1)` used as a wake-up signal.

/**
 * A level wake-up: notify never blocks; at most one wake-up is pending.
 * `await w.wait(signal)` is Go's `<-ch` inside a select whose other case is
 * the signal: true = woken, false = the signal aborted first (the waiter is
 * withdrawn, nothing is consumed). A notify with waiters present wakes all of
 * them (an abandoned Promise.race loser can never swallow a wake-up).
 */
export class WakeUp {
  /** Go: `select { case ch <- struct{}{}: default: }`. */
  notify(): void {
    throw new Error('unimplemented: WakeUp.notify');
  }

  /** Go: `<-ch` (or `select { case <-ch: case <-ctx.Done(): }`). */
  wait(signal?: AbortSignal): Promise<boolean> {
    void signal;
    throw new Error('unimplemented: WakeUp.wait');
  }

  /** Go: `select { case <-ch: return true; default: return false }`. */
  tryWait(): boolean {
    throw new Error('unimplemented: WakeUp.tryWait');
  }
}

// ---------------------------------------------------------------------------
// Queue: the unbounded, never-blocking, never-dropping mailbox.

/**
 * An unbounded FIFO. push never blocks and never drops; the consumer is woken
 * through notified and takes everything with drain. T must not include
 * undefined (pop answers undefined for an empty queue).
 */
export class Queue<T> {
  /** Go: Push. */
  push(v: T): void {
    void v;
    throw new Error('unimplemented: Queue.push');
  }

  /** Go: `<-q.Notify()`; resolves true when items may be waiting, false when signal aborted first. */
  notified(signal?: AbortSignal): Promise<boolean> {
    void signal;
    throw new Error('unimplemented: Queue.notified');
  }

  /** Go: `select { case <-q.Notify(): true; default: false }`. */
  tryNotified(): boolean {
    throw new Error('unimplemented: Queue.tryNotified');
  }

  /** Go: Drain — every queued item, in order. */
  drain(): T[] {
    throw new Error('unimplemented: Queue.drain');
  }

  /** Go: Pop — the oldest queued item; undefined = Go's ok=false. */
  pop(): T | undefined {
    throw new Error('unimplemented: Queue.pop');
  }
}

// ---------------------------------------------------------------------------
// Link: one per work item.

/** The per-WI meeting point of the driver, the supervisor and the harness translator. Go: NewLink(wi) = new Link(wi). */
export class Link {
  readonly wi: string;
  /** driver -> supervisor. */
  readonly facts: Queue<Fact>;
  /** supervisor -> driver. */
  readonly verdicts: Queue<Verdict>;
  /** The clock (tests); null = the real clock. Read at every call, like Go's Link.Now. */
  now: (() => Date) | null = null;

  constructor(wi: string) {
    this.wi = wi;
    this.facts = new Queue<Fact>();
    this.verdicts = new Queue<Verdict>();
  }

  /** Go: Clock — the link's current time (the injectable clock). */
  clock(): Date {
    throw new Error('unimplemented: Link.clock');
  }

  /** Go: Fact — sends one driver fact (never blocks). */
  fact(f: Fact): void {
    void f;
    throw new Error('unimplemented: Link.fact');
  }

  /** Go: Verdict — sends one supervisor verdict (never blocks). */
  verdict(v: Verdict): void {
    void v;
    throw new Error('unimplemented: Link.verdict');
  }

  /**
   * Go: Tracker — the per-dispatch harness state of spawnN, created on first
   * use. A dispatch that already ended answers a detached tracker: late
   * records of a dead spawn never resurrect it.
   */
  tracker(spawnN: number): Tracker {
    void spawnN;
    throw new Error('unimplemented: Link.tracker');
  }

  /** Go: Reset — a new driver epoch: fence and trackers dropped, stale verdicts discarded, facts kept. */
  reset(): void {
    throw new Error('unimplemented: Link.reset');
  }

  /** Go: Release — drops the dispatch's tracker (step_ended) and fences off every older ordinal. */
  release(spawnN: number): void {
    void spawnN;
    throw new Error('unimplemented: Link.release');
  }
}

/** Hands out one Link per work item. Go: NewRegistry() = new Registry(). */
export class Registry {
  /** Seeds the clock of every link it creates (tests). */
  now: (() => Date) | null = null;

  /** Go: Link — the work item's link, created on first use. */
  link(wi: string): Link {
    void wi;
    throw new Error('unimplemented: Registry.link');
  }
}
