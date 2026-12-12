// Reach (project rule: every new entry states whether a step agent reaches it): this module serves no route. The
// queue is reached by the user-face routes of E2 (claim), E6 (/ops/config, /status) and /ops/pull; a step agent
// reaches the lease manager only through `pf step lock-check` (E1's /step/call → Leases.check), which never exposes a
// token; the drivers call the three ports (IntervalLeases, VerifyAdmission, Forge) in-process. Nothing here hands a
// step or task agent an AIHub credential.

export {
  ErrShuttingDown,
  shuttingDownText,
  OriginAuto,
  HeartbeatModeAuto,
  HeartbeatModeManual,
  PullFreshMs,
  ModeCtl,
  newModeCtl,
  priorityRank,
  rankOf,
  type QEntry,
  type QEntryInit,
  deferralBaseMs,
  deferralMaxMs,
  deferralBackoff,
  type JobQueueOptions,
  JobQueue,
  submitQueueFile,
  type QueueEvents,
  type ModesCell,
  queuePath,
  persistQueue,
  loadPersistedQueue,
  dropReplay,
  replaySubmitQueue,
} from './modes.ts';
export { SubmitWaiter, SubmitWaits, jobsQueueOf } from './submitwait.ts';
export { type SlotCell, HostSlots, nextTurn } from './hostslots.ts';
export { type VerifyQueueOptions, type VerifyTicket, type VerifyWaiting, SETTLE_MS, VerifyQueue, readLoadAvg, cellAdmission } from './verifyqueue.ts';
export { DefaultHeavyTTLms, HeavyLeaseGone, HeavyLeases, type HeavyAnswer, type HeavyDispatch, type HeavyLeasesOptions } from './heavylease.ts';
export {
  leaseKind,
  leaseJournalFile,
  leaseRenewEveryMs,
  leasePollEveryMs,
  coreStatusGranted,
  coreStatusHeld,
  coreStatusQueued,
  type LeaseHub,
  type LeaseManagerOptions,
  type LeaseHold,
  type Leases,
  LeaseManager,
  newLeaseManager,
  newLeaseManagerIf,
  intervalLeasesOf,
  leaseRepos,
  isLeaseGone,
  targetBranchOf,
  defaultBranch,
  leaseCycleID,
  leaseRequestID,
} from './landing.ts';
export { LeaseSnapCache } from './landingcache.ts';
export { type ForgeBinding, cellForge, claimRepoName, claimRepoNames, repoOriginURL, originIdentity, leaseHubOf } from './forge.ts';
