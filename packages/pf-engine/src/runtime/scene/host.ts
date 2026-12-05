// host.ts — what the scene functions need of the rest of the runtime (polyforge#286 dev.29 D1f, F17). Not a Go
// file: Go's scene code calls these as `*Runtime` methods that other lanes port (runtime.go, actor.go → D1d; the
// claim-time writes → D1a). The runtime core (D1d) builds one SceneHost per Runtime and passes it in, so this
// package imports neither lane.

import type { api } from '@polyforge/pf-core/contract';
import type { Lane, LaneSet } from '@polyforge/pf-core/workflow';
import type { JobCore } from '../state/index.ts';

/** Where one claim reads its lane (runtime.ts resolveLane). */
export interface ResolvedLane {
  dir: string;
  source: string;
  /** the pin it answers: the work item's, or the backfill its first claim writes (null: none resolves) */
  pin: api.LanePin | null;
  backfill: boolean;
  /** a workspace pin's bound content hash when the lane differs from it now */
  boundHash?: string;
}

export interface SceneHost {
  /** Runtime.laneSet (runtime.go:1266): the built-in lanes, project's installed public workflows and its workspace's user lanes. */
  laneSet(project: string): LaneSet;
  /**
   * Runtime.readLane (runtime.go:1314): the lane bundle of project's lane set through the one loader; null when the
   * set lacks it or no workflows dir is configured; rejects with the loader's wrapped refusal.
   */
  readLane(project: string, bundle: string): Promise<Lane | null>;
  /** Runtime.CheckBundle (runtime.go:1225): rejects (DAEMON-414) a lane (of the pin, when given) the claim must refuse. */
  checkBundle(wi: string, project: string, bundle: string, pin?: api.LanePin | null): Promise<void>;
  /** Runtime.bundleNotInstalled (runtime.go:1277): the WFC-123 refusal of bundle (of the pin); null when no workflows dir. */
  bundleNotInstalled(project: string, bundle: string, pin?: api.LanePin | null): Error | null;
  /**
   * runtime.ts resolveLane (dev.31 REG-HOST): the directory and source the work item's lane is read from — its pin's
   * (a public version from the lane cache or AIHub), or the lane set's; null when not carried.
   */
  resolveLane(project: string, bundle: string, pin: api.LanePin | null): Promise<ResolvedLane | null>;
  /** The project's installs read from AIHub now (best effort), before a claim with no pin resolves its lane. */
  refreshInstalls(project: string): Promise<void>;
  /** The looser access keys of a public version (hash) this host has not confirmed (OD-AM15). */
  unconfirmed(lane: Lane, hash: string): Promise<string[]>;
  /** A claim's lane differs from `why` (the capsule's snapshot, or the bound content): log, event, hand-off section. Never rejects. */
  laneChanged(j: JobCore, source: string, before: string, after: string, why: string): Promise<void>;
  /** claimRefused (runtime.go:946): the hub's own typed refusal (a 4xx envelope). */
  claimRefused(err: unknown): boolean;
  /**
   * Runtime.call (actor.go:78): runs fn as one turn of wi's actor and settles with its outcome (Go's error
   * answer is the rejection).
   */
  call(signal: AbortSignal | null, wi: string, fn: () => Promise<void>): Promise<void>;

  // The claim-time writes materialize runs between its own (scene.go:181), in Go's order. D1a ports them
  // (targetbranch, recall, memorypolicy, skipsteps, stepmodes, stepoverrides, claimedparams); the host binds each
  // to this Runtime and to the runtime.go functions they take.
  /** Runtime.fixTargetBranch (targetbranch.go:60): the work item's fixed target branch ("" = none). */
  fixTargetBranch(j: JobCore): Promise<string>;
  /** Runtime.writeRecalledMemories (recall.go:94): best-effort, never rejects. */
  writeRecalledMemories(j: JobCore): Promise<void>;
  /** Runtime.writeMemoryPolicy (memorypolicy.go:21): best-effort, never rejects. */
  writeMemoryPolicy(j: JobCore): Promise<void>;
  /** Runtime.writeSkippedSteps (skipsteps.go:32). */
  writeSkippedSteps(j: JobCore): Promise<void>;
  /** Runtime.writeStepModes (stepmodes.go:42). */
  writeStepModes(j: JobCore): Promise<void>;
  /** Runtime.writePendingStepOverrides (stepoverrides.go:656). */
  writePendingStepOverrides(signal: AbortSignal | null, j: JobCore): Promise<void>;
  /** Runtime.writeClaimedStepParams (claimedparams.go:54). */
  writeClaimedStepParams(signal: AbortSignal | null, j: JobCore): Promise<void>;
}
