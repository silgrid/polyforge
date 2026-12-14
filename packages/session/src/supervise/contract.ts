// contract.ts — Go: internal/polyforge/supervise/contract.go (polyforge#286 dev.29 D3c).
//
// The vocabulary the supervisor's judging rules speak: the causes a dispatch
// is judged dead by, the per-dispatch metadata step_started carries, and the
// verdict (StepDead) the rules answer. The harness translator folds native
// records into one Tracker per dispatch, which the supervisor judges.
//
// TS shape: Go's Fact / Verdict interfaces are discriminated unions on `kind`
// (the FactKind / VerdictKind string); durations are milliseconds; a Go zero
// time.Time is undefined (an optional field).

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
export type Outcome = 'result' | 'exited_without_result';

/** The dispatch delivered a result envelope. */
export const OutcomeResult: Outcome = 'result';
/** The process is gone (or was killed on a verdict / cancellation) and no usable envelope landed. */
export const OutcomeExitedWithoutResult: Outcome = 'exited_without_result';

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
  /** Absent = Go's zero time: the tracker's birth stands in. */
  startedAt?: Date;
  thresholds: Thresholds;
  /** The dispatch resumes transcriptPath in place. */
  resumed?: boolean;
}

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
