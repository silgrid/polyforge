// @polyforge/pf-engine/supervise — Go: internal/polyforge/supervise (polyforge#286 dev.29 D3c): the
// driver <-> supervisor contract (facts, verdicts, the per-WI Link), the harness translator seam (Sink,
// Translator, ExitInfo), the global bounds (Defaults), the per-dispatch Tracker, the judging rules and the
// wait-call counter. The harness translators (Go claude.go, pi.go) live in the harness package (HX1).
// Durations are milliseconds; a Go zero time.Time is undefined (an optional field).

export {
  type Cause,
  CauseHarnessSilent,
  CauseModelError,
  CauseEndedWithoutResult,
  CauseModelHung,
  CauseToolHung,
  CauseStepTimeoutLongTask,
  CauseStepTimeoutSlowModel,
  CauseRateLimited,
  type Outcome,
  OutcomeResult,
  OutcomeExitedWithoutResult,
  OutcomeAwaitingOwner,
  type Thresholds,
  type StepStarted,
  type StepWaitingHuman,
  type StepQueued,
  type StepOwnerWait,
  type StepEnded,
  type StepRetryWait,
  type ExecCommitted,
  type Fact,
  factKind,
  type StepDead,
  type DriverStalled,
  type Verdict,
  verdictKind,
  WakeUp,
  Queue,
  Link,
  Registry,
} from './contract.ts';

export {
  type Granularity,
  GranularityToken,
  GranularityMessage,
  type OutputKind,
  OutputThinking,
  OutputText,
  OutputToolCall,
  type ExitInfo,
  type Sink,
  type Translator,
  defaultSilence,
} from './translator.ts';

export {
  type Defaults,
  type FilledDefaults,
  DefaultAskWarmWindow,
  DefaultAskAutoReplyTimeout,
  DefaultSlowModelMedianLatency,
  DefaultSlowModelP90Latency,
  MinSlowModelCalls,
  fillDefaults,
  silenceFor,
} from './defaults.ts';

export { DefaultModelErrorGrace, judge, judgeTask } from './rules.ts';

export { PiSubagentTool, type ToolRun, type Snapshot, Tracker, clockStart, stalestTool } from './tracker.ts';

export { WaitCallFloor, WaitFormSleep, WaitFormWait, type WaitCall } from './wait.ts';

export {
  type Failover,
  type FailoverClass,
  CauseUpstreamTransient,
  TransientBackoffBase,
  TransientBackoffMax,
  TransientSwitchStreak,
  failover,
  transientBackoff,
  transientCause,
} from './failover.ts';
