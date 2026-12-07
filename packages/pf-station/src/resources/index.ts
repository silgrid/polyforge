// @polyforge/pf-station/resources — the station's resource face (polyforge#286 dev.29 E4): the auto switch and the
// admission, the submit queue (persisted, replayed), the Host's two-level job slots, the heavy-run admission, the
// landing-lease manager and its watch cache, and the forge binding. Go: internal/polyforge/daemon/{modes,landing,
// landingcache,hostslots,verifyqueue,forge}.go and the submit waiters of daemon.go.
//
// Reach (project rule: every new entry states whether a step agent reaches it): this module serves no route. The
// queue and the switch are reached by the user-face routes of E2 (claim) and E6 (/ops/config, /status); a step agent
// reaches the lease manager only through `pf step lock-check` (E1's /step/call → Leases.check), which never exposes a
// token; the drivers call the three ports (IntervalLeases, VerifyAdmission, Forge) in-process. Nothing here hands a
// step or task agent an AIHub credential.

export {
  ErrShuttingDown,
  shuttingDownText,
  OriginAuto,
  HeartbeatModeAuto,
  HeartbeatModeManual,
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
  daemonStateFile,
  submitQueueFile,
  type QueueEvents,
  type ModesCell,
  statePath,
  loadDaemonState,
  persistDaemonState,
  persistModeQuietly,
  queuePath,
  persistQueue,
  loadPersistedQueue,
  dropReplay,
  replaySubmitQueue,
  autoOffPurge,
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
