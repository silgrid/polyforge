// @polyforge/pf-engine/runtime/spawn — Go: internal/polyforge/runtime/{spawn,claudespawn,stepagentdir,subagents,
// pitranscript,toolwindow}.go and the call side of picompat.go (polyforge#286 dev.29 D1c, TS-SPLIT F22): the step
// spawner factory (pi and claude), the detached derivation primitive the task runner shares, the per-dispatch
// token, the step agent directory and the live-transcript locators.

export {
  piIsolationFlags,
  type HarnessCmd,
  type SpawnerOptions,
  PiSpawner,
  type Derivation,
  startHarness,
  injectionFailed,
  messageCommandID,
  StepProc,
} from './spawn.ts';

export {
  ClaudeStepTools,
  claudeIsolationSettings,
  claudeSettingsArgs,
  claudeIsolationArgs,
  claudeToolArgs,
  ClaudeNoInbox,
  claudeIsolationEnv,
  claudeStepEnv,
  withEnv,
  readClaudeSettingsEnv,
  envBashDefaultTimeout,
  envBashMaxTimeout,
  claudeBashDefaultTimeoutMs,
  claudeBashToolMarginMs,
  claudeBashTimeouts,
  claudeBashTimeoutEnv,
  claudeInitMessageID,
  ClaudeSpawner,
  HarnessSpawner,
  defaultSpawner,
} from './claudespawn.ts';

export {
  StepAgentDirName,
  StepAgentSessionsDirName,
  type StepAgentConfig,
  stepAgentDir,
  stepAgentSessionsDir,
  claudeConfigDir,
  operatorAgentDirDefault,
  StepAgentDirError,
  refreshStepAgentMinimalSet,
  pruneStepAgentDir,
  installEmbeddedTree,
  copyStepAgentFile,
  validateEmbeddedStepAgentDir,
  syncStepAgentDir,
  refreshStepAgentDir,
  EnvNodeCompileCache,
  NodeCompileCacheDirName,
  nodeCompileCacheDir,
} from './stepagentdir.ts';

export {
  locateSlackMs,
  piSessionDirName,
  piSessionDir,
  locateLiveTranscript,
  locateTranscript,
  liveTranscript,
  trustedResumeTranscript,
  syncLiveTranscript,
  trustedTranscriptDest,
} from './pitranscript.ts';

export { syncSubagentTranscripts, copyIfChanged } from './subagents.ts';

export { toolWindowEnv } from './toolwindow.ts';

export {
  type PiDispatchReason,
  PiReasonVersion,
  PiReasonFlag,
  PiReasonAPI,
  PiReasonToolRegistration,
  PiReasonTimeout,
  PiReasonResources,
  PiReasonInvalidParam,
  type PiDispatchFacts,
  PiDispatchError,
  piCheckRefusal,
} from './picompat.ts';
