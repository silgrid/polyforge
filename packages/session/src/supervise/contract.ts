export type Cause = string;

export const CauseHarnessSilent = 'harness_silent';
export const CauseModelError = 'model_error';
export const CauseEndedWithoutResult = 'ended_without_result';
export const CauseModelHung = 'model_hung';
export const CauseToolHung = 'tool_hung';
export const CauseStepTimeoutLongTask = 'step_timeout_long_task';
export const CauseStepTimeoutSlowModel = 'step_timeout_slow_model';
export const CauseRateLimited = 'rate_limited';

export type Outcome = 'result' | 'exited_without_result';

export const OutcomeResult: Outcome = 'result';
export const OutcomeExitedWithoutResult: Outcome = 'exited_without_result';

export interface Thresholds {
  silenceMs?: number;
  toolMs?: number;
  stepTimeoutMs?: number;
  stepTimeoutFloorMs?: number;
  priorRuntimeMs?: number;
  slowModelMedianLatencyMs?: number;
  slowModelP90LatencyMs?: number;
}

export interface StepStarted {
  readonly kind: 'step_started';
  step: string;
  spawnN: number;
  model?: string;
  effort?: string;
  harness: string;
  harnessSession?: string;
  pid?: number;
  transcriptPath?: string;
  startedAt?: Date;
  thresholds: Thresholds;
  resumed?: boolean;
}

export interface StepDead {
  readonly kind: 'step_dead';
  step: string;
  spawnN: number;
  cause: Cause;
  evidence: string;
  turnError?: string;
}
