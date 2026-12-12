// packages/session/src/task — Go: internal/polyforge/task (polyforge#286 dev.29 E8, TS-SPLIT F21): the one-shot task
// agent — the record and its budgets (task.ts), the task-reports store (store.ts), the manager (manager.ts) and the
// streamed harness runner (dispatch.ts). The stream parsers (usage, context) are packages/session/src/parse's (HX1).

export {
  type State,
  StateRunning,
  StateCompleted,
  StateCapped,
  StateFailed,
  StateInterrupted,
  terminal,
  DefaultLimit,
  DefaultMaxDurationMs,
  DefaultMaxTokens,
  MaxDurationMs,
  MaxTokens,
  ReportCapBytes,
  RetentionMaxEntries,
  RetentionAgeMs,
  validateDuration,
  validateTokens,
  IDPrefix,
  newID,
  validID,
  Spec,
  ReporterMachine,
  Attempt,
  Task,
  cloneTask,
  PromptSummaryRunes,
  promptSummary,
  ReportTailRunes,
  reportTail,
} from './task.ts';

export { ReportsDirName, Store } from './store.ts';

export {
  ErrLimit,
  ErrNotFound,
  ErrNotRunning,
  ErrClosed,
  ErrorCancelled,
  ErrorTransientCapped,
  Slots,
  type Config,
  type SpawnSpec,
  Summary,
  Manager,
} from './manager.ts';

export {
  type RunSpec,
  type RunExitFacts,
  RunFailure,
  StuckError,
  type RunResult,
  type RunOutcome,
  type Runner,
  TaskClaudeTools,
  TaskPiTools,
  resolveBin,
  type ExecRunnerOptions,
  ExecRunner,
} from './dispatch.ts';
