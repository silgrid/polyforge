// landing.ts — the station's landing-lock manager (polyforge#245; polyforge#286 dev.29 E4). Go:
// internal/polyforge/daemon/landing.go. It owns the station's leases of the generic lease base: the lane-declared
// `lease_interval` (develop and epic) holds them across steps, and a single-dispatch merge lock (micro's merge, a
// lane's revert step) holds them for one dispatch. The plaintext grant tokens live here only — never in the capsule,
// an event, a log or a step process; the private request journal (pf-core LeaseJournal, 0600) carries the request
// ids a restart needs to release by request id (decided Q6/Q9).
//
// Reach: station code only. A step reaches the manager through `pf step lock-check` (the station's /step/call, E1,
// which calls check): it renews and refuses without ever exposing a token. The aihub lease routes are signed machine
// routes; the station's client is the one caller.

import type { AihubClient } from '@polyforge/pf-core/aihub';
import type { driver } from '@polyforge/pf-engine/seams';

/** Go leaseKind / leaseJournalFile: the generic lease base's landing kind and the journal under the data dir. */
export const leaseKind = 'landing';
export const leaseJournalFile = 'landing-leases.json';

/** Go leaseTTL / leaseRenewEvery / leasePollEvery: the decided Q1 timings (the server's and the protocol's). */
export const leaseTTLMs = 300_000;
export const leaseRenewEveryMs = 30_000;
export const leasePollEveryMs = 5_000;

/** Go coreStatus*: the wire statuses of api.LeaseGrant. */
export const coreStatusGranted = 'granted';
export const coreStatusHeld = 'held';
export const coreStatusQueued = 'queued';

/** Go leaseHub: the client face the manager needs (pf-core AihubClient satisfies it; tests bind a fake). */
export type LeaseHub = Pick<AihubClient, 'acquireLease' | 'renewLease' | 'releaseLease' | 'lookupLease'>;

/** The manager's knobs: the protocol's timings (tests shorten them) and the clock. */
export interface LeaseManagerOptions {
  pollMs?: number;
  renewEveryMs?: number;
  ttlMs?: number;
  now?: () => Date;
}

/** Go leaseHoldGroup: one held lease group, with the events' non-secret face (cycle id and keys). */
export type LeaseHold = driver.IntervalLease & driver.LeaseCycleInfo;

/**
 * The manager's face the station binds (Go: the *leaseManager, whose nil receiver refuses): the driver's
 * IntervalLeases, the forge's single-dispatch hold, the lock-check's check and the release by work item.
 */
export interface Leases extends driver.IntervalLeases {
  hold(signal: AbortSignal, wi: string, capsuleDir: string, repos: string[], queued: ((q: driver.LeaseQueue) => void) | null): Promise<LeaseHold>;
  /** Go HoldRepo: one repository's lease for one dispatch; answers its release (idempotent) */
  holdRepo(signal: AbortSignal, wi: string, capsuleDir: string, repo: string): Promise<() => void>;
  /** Go Check: renews one held repository's lease; resolves only when the ticket still holds it (`pf step lock-check`) */
  check(signal: AbortSignal, wi: string, repo: string): Promise<void>;
  /** Go Release: gives wi's whole group back (idempotent) */
  release(wi: string): void;
}

/** Go leaseManager. */
export class LeaseManager implements Leases {
  constructor(hub: LeaseHub, journalPath: string, opts?: LeaseManagerOptions) {
    void hub, journalPath, opts;
  }
  /**
   * Go Hold: acquires (waiting in the server's FIFO queue) the landing lease of every repo at the ticket's target
   * branch, in sorted order; queued hears the queue position while it waits. Held until release; a renewal failure
   * marks it lost (err()).
   */
  hold(signal: AbortSignal, wi: string, capsuleDir: string, repos: string[], queued: ((q: driver.LeaseQueue) => void) | null): Promise<LeaseHold> {
    void signal, wi, capsuleDir, repos, queued;
    throw new Error('unimplemented: LeaseManager.hold');
  }
  holdRepo(signal: AbortSignal, wi: string, capsuleDir: string, repo: string): Promise<() => void> {
    void signal, wi, capsuleDir, repo;
    throw new Error('unimplemented: LeaseManager.holdRepo');
  }
  check(signal: AbortSignal, wi: string, repo: string): Promise<void> {
    void signal, wi, repo;
    throw new Error('unimplemented: LeaseManager.check');
  }
  release(wi: string): void {
    void wi;
    throw new Error('unimplemented: LeaseManager.release');
  }
  /**
   * Settles once every release started so far reached the server (TS: Go's release blocks on its HTTP calls; the
   * driver's release() is synchronous here, so the station's shutdown and the tests await this instead).
   */
  drained(): Promise<void> {
    throw new Error('unimplemented: LeaseManager.drained');
  }
}

/** Go newLeaseManager: the manager over one private journal path. */
export function newLeaseManager(hub: LeaseHub, journalPath: string, opts?: LeaseManagerOptions): LeaseManager {
  return new LeaseManager(hub, journalPath, opts);
}

/** Go newLeaseManagerIf: a manager only for a lease-capable hub (null hub = none bound). */
export function newLeaseManagerIf(hub: LeaseHub | null, journalPath: string): LeaseManager | null {
  void hub, journalPath;
  throw new Error('unimplemented: newLeaseManagerIf');
}

/**
 * The IntervalLeases port factory (Go: Config.IntervalLeases = d.leases, a possibly nil *leaseManager): the
 * manager, or — with none bound — a face whose every call refuses with Go's nil-receiver wording.
 */
export function intervalLeasesOf(m: LeaseManager | null): Leases {
  void m;
  throw new Error('unimplemented: intervalLeasesOf');
}

/** Go leaseRepos: sorted, deduplicated, empty names dropped. */
export function leaseRepos(repos: readonly string[]): string[] {
  void repos;
  throw new Error('unimplemented: leaseRepos');
}

/** Go isLeaseGone: the server's "this request holds nothing" answer (LEASE_NOT_QUEUED, CORE-404, LEASE_LOST). */
export function isLeaseGone(err: unknown): boolean {
  void err;
  throw new Error('unimplemented: isLeaseGone');
}

/**
 * Go targetBranchOf: the ticket's landing target branch — its fixed target (runtime-state/target-branch.json), else
 * the default branch of its first task repo (origin/HEAD); rejects when neither answers (Q2: never guess).
 */
export async function targetBranchOf(capsuleDir: string): Promise<string> {
  void capsuleDir;
  throw new Error('unimplemented: targetBranchOf');
}

/** Go defaultBranch: the clone's refs/remotes/origin/HEAD, "origin/" dropped. */
export async function defaultBranch(dir: string): Promise<string> {
  void dir;
  throw new Error('unimplemented: defaultBranch');
}

/** Go leaseCycleID / leaseRequestID: non-secret identifiers (lc_ + 16 hex, lr_ + 32 hex). */
export function leaseCycleID(): string {
  throw new Error('unimplemented: leaseCycleID');
}
export function leaseRequestID(): string {
  throw new Error('unimplemented: leaseRequestID');
}
