// What the judging rules speak: the causes a dispatch is judged dead by, what step_started carries, the verdict.
// Durations are milliseconds.

/** Open: a persisted record may carry any value. */
export type Cause = string;

export const CauseHarnessSilent = 'harness_silent'; // rule 0
export const CauseModelError = 'model_error'; // rule 1 (error-ended turn)
export const CauseEndedWithoutResult = 'ended_without_result'; // rule 1 (ok-ended turn)
export const CauseModelHung = 'model_hung'; // rule 2
export const CauseToolHung = 'tool_hung'; // rule 3
export const CauseStepTimeoutLongTask = 'step_timeout_long_task'; // rule 4a
export const CauseStepTimeoutSlowModel = 'step_timeout_slow_model'; // rule 4b
/** The provider's transient throttle, judged by the driver's exit classification. */
export const CauseRateLimited = 'rate_limited';

export type Outcome = 'result' | 'exited_without_result';

export const OutcomeResult: Outcome = 'result';
/** The process is gone (or was killed on a verdict or a cancellation) and no usable result landed. */
export const OutcomeExitedWithoutResult: Outcome = 'exited_without_result';

/**
 * Relaxed values are already folded in. Absent or 0 disables the rule (silence, tool, step timeout) or takes the default
 * (the slow-model bounds).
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
  /** Rule 4's single-call bounds. */
  slowModelMedianLatencyMs?: number;
  slowModelP90LatencyMs?: number;
}

export interface StepStarted {
  readonly kind: 'step_started';
  step: string;
  spawnN: number;
  model?: string;
  /** The candidate's thinking effort ('' = the harness default). */
  effort?: string;
  harness: string;
  /** The harness-native session id of the dispatch ('' for pi). */
  harnessSession?: string;
  pid?: number;
  transcriptPath?: string;
  /** Absent: the tracker's birth stands in. */
  startedAt?: Date;
  thresholds: Thresholds;
  /** The dispatch resumes transcriptPath in place. */
  resumed?: boolean;
}

export interface StepDead {
  readonly kind: 'step_dead';
  step: string;
  spawnN: number;
  cause: Cause;
  evidence: string;
  /** The harness's own error text of the error-ended turn (model_error only). */
  turnError?: string;
}
