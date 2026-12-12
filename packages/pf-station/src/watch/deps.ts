// deps.ts — what the watch face is handed (polyforge#286 dev.29 E3). TS-only: Go reads these off its *Daemon (d.rt,
// d.hub, d.q, d.obs, d.leaseSnaps, d.faceClient()/d.faceAvailable(), d.locateTranscript, d.statusJobs, d.cfg,
// d.plan()); the station hands them in once, at registerWatch, per Cell where Go has one Daemon per Cell.
//
// WatchCell extends E2's JobsCell (one Cell's services, as Go's one Daemon): the station's assembly (E6) builds one
// object per Cell that serves both faces. WatchFns is the handful of package functions of other lanes the face calls
// (E2's daemon.go/overrides.go/paramsview.go helpers, the driver's blocked-reason readers, api.PathName):
// watchFunctions binds the real ones; a test may hand in others.

import type { AihubClient } from '@polyforge/hub';
import type * as capsule from '../../../execution/src/capsule/index.ts';
import type { api, cli, protocol } from '../../../contract/index.ts';
import { cleanupFailedBlocked, stepBlocked, stepBlockedParts, writeFailedBlocked } from '@polyforge/pf-engine/driver/interact';
import { contractBlocked } from '@polyforge/pf-engine/driver/prompt';
import type { LiveProgress } from '../../../session/src/observe/index.ts';
import { pathName } from '@polyforge/pf-engine/runtime/core';
import { laneGraph, laneProject, laneSnapshotOf, queuedLaneOf, queuedOverlayOf, resolveOverrideScene, statusOf } from '../../../workspace/index.ts';
import { loadExecution, readExecutionFile, resolveWI, type JobsHubContext, type JobsObserve } from '../jobs/index.ts';
import type { Hub } from '../../../../apps/station/src/routes/index.ts';

/** The observe lane's faces the watch face reads (D3d Observe satisfies it). */
export interface WatchObserve extends JobsObserve {
  /** Go Observe.Progress: the live progress of wi's current dispatch; null = not monitored here */
  progress(wi: string): Promise<LiveProgress | null>;
  /** Go Observe.Events: the durable per-WI events log */
  events(): {
    append(wi: string, kind: string, body?: unknown): Promise<void>;
    /** Go EventLog.SinceAfter: wi's entries with seq > after, oldest first ([] = none) */
    sinceAfter(wi: string, after: number): Promise<protocol.EventEntry[]>;
    /** Go EventLog.LastSeq: the highest seq ever appended for wi (0 = none) */
    lastSeq(wi: string): Promise<number>;
  };
}

/**
 * Go *leaseSnapCache (landingcache.go; E4): the last successful landing-lock projection per work item, served as
 * stale past api.LeaseStaleAfter when a later hub read fails.
 */
export interface LeaseSnaps {
  /** stores a copy of one fresh projection */
  put(wi: string, lock: api.LeaseProjection): void;
  /** a copy of the cached projection and its age in ms (the server observation gap plus the local elapsed time); null = none */
  get(wi: string): [lock: api.LeaseProjection, ageMs: number] | null;
  drop(wi: string): void;
}

/** Go MachineFace's three query calls (pf-core AihubClient satisfies it; the signed machine face, E5). */
export type WatchFace = Pick<AihubClient, 'inbox' | 'answerQuery' | 'progressQuery'>;

/** One Cell's services the watch face reads, beyond E2's JobsCell. */
export interface WatchHubContext extends JobsHubContext {
  /** Go d.obs (null = no observe lane): JobsObserve plus the progress and the event reads */
  obs: WatchObserve | null;
  /** Go d.statusJobs (E6): the Cell's jobs[] bookkeeping, as GET /status answers it */
  statusJobs(): Promise<cli.StatusJob[]>;
  /** Go d.leaseSnaps (E4) */
  leaseSnaps: LeaseSnaps;
  /** Go d.faceClient(): the Cell's signed machine face; null = none (no machine identity) */
  face(): WatchFace | null;
  /** Go d.faceAvailable(): the face is up (the heartbeat registered this machine) */
  faceAvailable(): boolean;
  /**
   * Go d.locateTranscript: the current (latest journal line's) dispatch's live transcript ("" = none) — E6 binds the
   * runtime's liveTranscript; null = not wired (the capsule copies only)
   */
  locateTranscript: ((capsuleDir: string, entries: capsule.SpawnJournalEntry[]) => Promise<string>) | null;
}

/** The package functions of other lanes the watch face calls (see the file header). */
export interface WatchFns {
  /** E2 (Go daemon.go resolveWI) */
  resolveWI: typeof resolveWI;
  /** E2 (Go watchsnap.go loadExecution) */
  loadExecution: typeof loadExecution;
  /** E2 (Go watchsnap.go readExecutionFile) */
  readExecutionFile: typeof readExecutionFile;
  /** E2 (Go overrides.go) */
  resolveOverrideScene: typeof resolveOverrideScene;
  laneGraph: typeof laneGraph;
  statusOf: typeof statusOf;
  laneSnapshotOf: typeof laneSnapshotOf;
  laneProject: typeof laneProject;
  /** E2 (Go paramsview.go) */
  queuedLaneOf: typeof queuedLaneOf;
  queuedOverlayOf: typeof queuedOverlayOf;
  /** D1d (Go api.PathName) */
  pathName(slug: string, id: string): string;
  /** D2d driver/interact (Go driver.StepBlocked & co.) */
  stepBlocked(reason: string): boolean;
  stepBlockedParts(reason: string): [why: string, evidence: string];
  writeFailedBlocked(reason: string): boolean;
  cleanupFailedBlocked(reason: string): boolean;
  /** D2b driver/prompt (Go driver.ContractBlocked) */
  contractBlocked(reason: string): boolean;
}

/** The real WatchFns. */
export const watchFunctions: WatchFns = Object.freeze({
  resolveWI,
  loadExecution,
  readExecutionFile,
  resolveOverrideScene,
  laneGraph,
  statusOf,
  laneSnapshotOf,
  laneProject,
  queuedLaneOf,
  queuedOverlayOf,
  pathName,
  stepBlocked,
  stepBlockedParts,
  writeFailedBlocked,
  cleanupFailedBlocked,
  contractBlocked,
});

/** registerWatch's dependencies. */
export interface WatchDeps {
  /** the watch face's services of a routed Cell */
  cell(c: Hub): WatchHubContext;
  /** default watchFunctions */
  fns?: WatchFns;
  /** the clock (the landing-lock stamps, the remote-snapshot cache, the retry backoff); default () => new Date() */
  now?: () => Date;
}

/** One request's view of the deps: the routed Cell's services, its remote-snapshot cache, the functions and the clock. */
export interface WatchCtx {
  cell: WatchHubContext;
  fns: WatchFns;
  now: () => Date;
}

/** The request's WatchCtx: the routed Cell's services (a Cell route always has one), the functions, the clock. */
export function contextOf(deps: Pick<WatchDeps, 'cell' | 'fns' | 'now'>, cell: Hub | null): WatchCtx {
  if (cell === null) throw new Error('the watch face serves Cell routes only');
  return { cell: deps.cell(cell), fns: deps.fns ?? watchFunctions, now: deps.now ?? (() => new Date()) };
}
