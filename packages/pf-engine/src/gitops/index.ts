// @polyforge/pf-engine/gitops — Go: internal/polyforge/gitops (polyforge#286 dev.29 D3b).
// The frozen surface (F10, lanes/D29/D3b/interface.md); the module files' other exports are the package's own
// helpers and test seams.
export {
  type EventSink,
  type Opts,
  type PushTimings,
  type CommitPushResult,
  lock,
  optsEnv,
  cEnv,
  ErrEmptyHistory,
  isLocalGitlink,
  commitPush,
  head,
  push,
  TaskCarrierNamespace,
  taskRefName,
  eventDetail,
  fetchTaskRef,
  clone,
  hasCommit,
  adoptCommit,
  sweepAskpass,
  sweepCarrierTemps,
  clearIndexLocks,
  EventTaskRefDiverged,
  EventCarrierPushFailed,
  CarrierAlerts,
  isPermanentPushRejection,
  isTransientRemoteFailure,
  isCredentialRefused,
  isNonFastForward,
} from './gitops.ts';
export {
  TaskWIPNamespace,
  taskWIPRefName,
  EventTaskWIPNotApplied,
  EventTaskWIPSkipped,
  type SnapshotResult,
  pushTaskWIP,
  snapshotTaskRepos,
  fetchTaskWIP,
} from './wip.ts';
export { EventChainOversizeLeftOut, OversizeFile, RefusedBlob, OversizeRefusal, pushFailureFacts } from './oversize.ts';
export { pushStoreRefs } from './adoptstore.ts';
