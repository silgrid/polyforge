// types.ts — what the step face (POST /step/call) is handed (polyforge#286 dev.29 E1). TS-only: Go reads these off
// its *Daemon (d.rt, d.hub, d.leases, d.cfg.APIKey, d.locateTranscript, d.stepHubAllow/stepHubAttrs) and the driver
// package's exported readings; the station hands them in once, at registerStep, per Cell where Go has one Daemon
// per Cell.

import type { AihubClient } from '@polyforge/hub';
import type * as capsule from '../capsule/index.ts';
import type { token } from '@polyforge/pf-engine/seams';
import type { Workflow } from '@polyforge/pf-engine/driver/state';
import type { Hub } from '../../../../apps/station/src/routes/index.ts';
import type { HeavyLeases } from '../resources/index.ts';
import type { StepDeployAnswer, StepDeployRequest } from '../envs/index.ts';

/**
 * The work item and dispatch a step caller runs under (Go stepJob, stepmem.go:34): the dispatch from the caller's
 * token (claims.wi, claims.step, claims.spawnN), the rest from the Cell's live job.
 */
export interface StepJob {
  wi: string;
  slug: string;
  project: string;
  step: string;
  /** the dispatch's spawn ordinal (Go attempt = the spawn journal's spawn_n) */
  attempt: number;
  capsuleDir: string;
}

/** The live job the step face reads (the fields of runtime.JobInfo it uses; Go d.rt.Info). */
export interface StepJobInfo {
  workItem: string;
  slug: string;
  project: string;
  capsuleDir: string;
}

/** The AIHub client calls the step face makes (pf-core AihubClient satisfies it). */
export type StepHub = Pick<
  AihubClient,
  'doRaw' | 'do' | 'getMemoryContent' | 'writeAttrs' | 'getWorkItem' | 'listWorkItems' | 'createWorkItem' | 'addNote' | 'markNote' | 'workItemNotes' | 'stepAddFollowup' | 'followups' | 'createWorkItemStamped'
>;

/** One Cell's services, as Go's one Daemon holds them. */
export interface StepHubContext {
  /** Go d.rt.Info: the live job of a work item (null = none on this Cell) */
  info(wi: string): StepJobInfo | null;
  /** Go d.hub: the Cell's own AIHub client (a step holds no AIHub credential); null = none configured */
  hub: StepHub | null;
  /** Go d.leases.Check: renews the work item's landing lease of repo; rejects when it is not (still) held */
  checkLease(signal: AbortSignal, wi: string, repo: string): Promise<void>;
  /** Go d.cfg.APIKey: the Cell's AIHub key, which a step memory must not carry ("" = none) */
  apiKey(): string;
  /** Go d.locateTranscript: the current dispatch's live transcript ("" = none); null = not wired */
  locateTranscript?: ((capsuleDir: string, entries: capsule.SpawnJournalEntry[]) => Promise<string>) | null;
  /** the command-level heavy-run leases over the Host's queue (`pf step heavy`); absent or null = none bound */
  heavy?: HeavyLeases | null;
  /** a declared environment deployed for the calling work item (`pf step env deploy`); absent or null = none bound */
  envDeploy?: ((req: StepDeployRequest) => Promise<StepDeployAnswer>) | null;
  /** Go d.stepHubAllow (tests bind fixtures); absent = the lane's whitelist (laneHubAllow); null = none */
  stepHubAllow?: ((j: StepJob) => Promise<readonly string[] | null>) | null;
  /** Go d.stepHubAttrs; absent = the lane's hub.attrs (laneHubAttrs); null = none */
  stepHubAttrs?: ((j: StepJob) => Promise<readonly string[] | null>) | null;
}

/**
 * The driver's readings of a capsule the step face needs (Go: package driver's exports and the daemon's
 * capsuleLaneGraph). D2a (driver/state) and D2d (driver/interact) own them (defaultDriverReadings).
 */
export interface DriverReadings {
  /** Go capsuleLaneGraph (watchsnap.go:436): the capsule's lane snapshot's step graph, its skips applied; null = unreadable */
  laneGraph(capsuleDir: string): Promise<Workflow | null>;
  /** Go driver.OwnerMessagesOfRound: the owner's messages to step in the round st records */
  ownerMessagesOfRound(lines: readonly capsule.AskLine[], step: string, st: capsule.Step | null): capsule.AskLine[];
  /** Go driver.RoundAttempts: the attempts st archived in its current round */
  roundAttempts(st: capsule.Step | null): capsule.Attempt[];
}

/** The step face's dependencies with every driver reading resolved. */
export type ResolvedStepDeps = Omit<StepDeps, 'driver'> & { driver: DriverReadings };

/** registerStep's dependencies. */
export interface StepDeps {
  /** the step face's services of a routed Cell (the Cell the caller's token names) */
  cell(c: Hub): StepHubContext;
  /** the station's token registry: an accepted hand-off ends its dispatch's tokens */
  tokens: Pick<token.TokenIssuer, 'revokeDispatch'>;
  /** the driver's readings; absent ones are the production ones (D2a, D2d: driver.ts) */
  driver?: Partial<DriverReadings>;
  /** the clock (stamps, durations); default new Date() */
  now?: () => Date;
}
