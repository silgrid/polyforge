// seams/runtime.ts — the runtime's cross-package faces (polyforge#286 dev.29 K0 F3), types only, in Go declaration
// order. Go: internal/polyforge/runtime — runtime.go:46 Aihub, :286 AgentStartInput, :330 AgentStartFunc, :775
// StartOpts, :1914 DriverAnswerFace; spawn_alias.go:11-12 (Spawner, AgentHandle = common/spawn);
// info.go:20 JobInfo; adopt.go:69 AdoptInfo; stepoverrides.go:169 OverrideChange, :189 OverrideOutcome; and the 27
// exported methods of `*Runtime` as RuntimeFacade (26: SummarizeLane is cut with summarize, cut-list D4).
//
// The station's engine assembly (E6) holds a RuntimeFacade; the runtime lanes (D1a–D1f) implement it as functions
// over RuntimeCore (@polyforge/pf-engine/runtime/state). Mapping as in seams/driver.ts; a method that reads files
// or the hub is async, one that only reads the in-memory tables is not.

import type { api, protocol } from '../../../contract/index.ts';
import type * as capsule from '../../../execution/src/capsule/index.ts';
import type { WorkspaceConfig } from '../../../workspace/src/index.ts';
import type { Opts as GitOpts } from '../../../execution/src/gitops/index.ts';
import type { JobState } from '../runtime/state/index.ts';
import type { Handle, Spawner as SpawnSpawner } from '../../../session/src/spawn/index.ts';

// ---------------------------------------------------------------------------
// runtime.go

/**
 * Aihub is the server face the runtime needs (the v1.5 session model). The shared client
 * (@polyforge/hub AihubClient) satisfies it.
 */
export interface Aihub {
  sessionClaim(req: api.SessionClaimRequest): Promise<api.SessionClaimResponse>;
  sessionAttach(wi: string, req: api.SessionAttachRequest): Promise<api.SessionClaimResponse>;
  sessionVerify(wi: string, sessionID: string): Promise<api.SessionVerifyResponse>;
  sessionEnd(wi: string, req: api.SessionEndRequest): Promise<void>;
  getWorkItem(idOrSlug: string): Promise<api.WorkItem>;
  /**
   * Lists the work items whose parent is parentID, newest first (polyforge#117: the epic lane's claim snapshots an
   * epic's children and the running re-check reads them back through it).
   */
  listChildren(parentID: string): Promise<api.WorkItem[] | null>;
  /**
   * Writes one top-level attrs key of a work item on the station's machine key. The claim's only use is clearing
   * the reserved step_params key once the merge's publish succeeded (polyforge#79).
   */
  writeAttrs(id: string, req: api.AttrsWriteRequest): Promise<api.WorkItem>;
  /** The work item's run notes; the seal of a wrapped run gives the ones still open their default mark. */
  workItemNotes(id: string): Promise<api.RunNotesList>;
  /** The wrap's mark on one run note, on the station's machine key (only_open leaves a marked note as it is). */
  markNote(id: string, noteID: string, req: api.RunNoteMark): Promise<api.RunNote>;
  /** The work item's event history (a claim reads whether a person sent it back to draft since its last close). */
  getWorkItemEvents?(idOrSlug: string): Promise<{ id?: number | bigint; type?: string; payload?: unknown }[] | null>;
  /** A session end's run summary, on the station's machine key while it still holds the session. */
  writeRunSummary(id: string, summary: unknown): Promise<api.RunSummaryRecord>;
}

/** AgentStartInput carries the fields the execution engine's starter needs (the bridge cannot see the runtime's job). */
export interface AgentStartInput {
  wi?: string;
  project?: string;
  capsuleDir?: string;
  bundleName?: string;
  /** The owning session's PUBLIC fingerprint (B3); it names the dispatches' transcripts. */
  sessionHandle?: string;
  spawnN?: number;
  /**
   * The dispatch-time candidate composition (polyforge#33): the driver calls it at every dispatch, so a yaml or
   * bundle edit governs the next dispatch. Every candidate is `<harness>:<model>` (polyforge#175).
   */
  compose?: (() => Promise<Map<string, string[]> | null>) | null;
  /** The hub read of the epic's children as they stand (polyforge#117); null on a capsule that is not an epic's. */
  epicChildren?: (() => Promise<capsule.EpicChild[] | null>) | null;
  /** The hub read of the work item's goal and content, re-checked at every step boundary (null = none). */
  ticketSpec?: (() => Promise<{ goal: string; content: string }>) | null;
  /** The claim follows a person's new direction (a parked work item sent back to draft): the lane starts over. */
  replanned?: boolean;
  /** The hub's wrapping mark the driver sends before the lane's wrap step dispatches (the session kept). */
  enterWrapping?: (() => Promise<void>) | null;
  /** The dispatch-time param composition (polyforge#78), read fresh at every dispatch like compose. */
  params?: (() => Promise<Map<string, Map<string, string>> | null>) | null;
  /** The recovery lane's cause when THIS derivation is a recovery re-derivation ("" on a fresh claim). */
  interruptedCause?: string;
  /** The runtime's process spawner. */
  spawner?: Spawner | null;
  /** The driver's step-end hook: the task-repo WIP push of the step that just ended. */
  stepEnded?: ((signal: AbortSignal) => Promise<void>) | null;
}

/**
 * AgentStartFunc starts the execution engine for a claimed work item and answers a supervision handle. The station
 * binds the driver bridge here unconditionally; null is refused loudly at dispatch — there is no fallback engine
 * (polyforge#106).
 */
export type AgentStartFunc = (signal: AbortSignal, input: AgentStartInput) => Promise<AgentHandle>;

/**
 * StartOpts is what the station's start carries beyond the id: the origin the job records (null: none) and the
 * manual `pf submit --models` list composed as the top precedence level (null: the one recorded for a re-claim).
 */
export interface StartOpts {
  origin?: protocol.Origin | null;
  models?: string[] | null;
  /**
   * The owner message that wakes a parked work item (workflow contract 4): appended to the claimed scene's
   * asks.jsonl once the scene is ready and before the engine starts; never written when the start joins another
   * claim's run (the caller relays it there). null = none.
   */
  ownerMessage?: capsule.AskLine | null;
  /**
   * Called once aihub has answered the claim and the job sits in the table as CLAIMING, before the capsule clone.
   * It runs on the work item's actor and must not block.
   */
  onClaimed?: (() => void) | null;
}

/** What a start came to: 'claimed' (its own claim), or 'joined' (a wake met a run another claim of this station started). */
export type StartOutcome = 'claimed' | 'joined';

/**
 * DriverAnswerFace is the owner's way to speak to a driver-driven work item's step: the owner-message relay into
 * the step's conversation (workflow contract v2 §5.2).
 */
export interface DriverAnswerFace {
  ownerMessage(signal: AbortSignal, text: string, by: string): Promise<protocol.OwnerMessageAck>;
}

// ---------------------------------------------------------------------------
// spawn_alias.go: the runtime's names for the shared spawn contract.

export type Spawner = SpawnSpawner;
export type AgentHandle = Handle;

// ---------------------------------------------------------------------------
// info.go

/**
 * JobInfo is a point-in-time snapshot of one locally managed job. agent is the live supervised handle (null when
 * the job holds none); everything else mirrors the persisted jobRecord fields.
 */
export interface JobInfo {
  workItem: string;
  project: string;
  /** "<project>#<seq>" display name; "" on a pre-slug record */
  slug: string;
  /** the PUBLIC session handle (B3) */
  sessionFingerprint: string;
  state: JobState;
  stopReason: string;
  capsuleDir: string;
  git: GitOpts;
  /** the SECRET — in-process consumers only, never a log surface */
  sessionID: string;
  spawnN: number;
  transcript: string;
  bundleName: string;
  agent: AgentHandle | null;
  agentPID: number;
  agentStartedAt: string;
  origin: protocol.Origin | null;
  /** A SETTLED operator pause (in memory, not a jobRecord field): the Host pause counts only it as idle. */
  pauseSettled: boolean;
}

// ---------------------------------------------------------------------------
// adopt.go

/**
 * AdoptInfo is what a staged chain carries (POST /jobs/{wi}/adopt's answer). A wire type: the fields keep Go's
 * JSON names; its Go type descriptor (field order, none omitempty) belongs to the adopt port (D1f).
 */
export interface AdoptInfo {
  work_item_id: string;
  source_work_item: string;
  lane: string;
  bound_lane: string;
  head: string;
  current_step: string;
  workflow_status: string;
  steps_done: string[] | null;
  task_refs: string[] | null;
  wip_refs: string[] | null;
}

// ---------------------------------------------------------------------------
// stepoverrides.go

/** OverrideChange is one overlay write as the station's route validated it: exactly one action. */
export interface OverrideChange {
  step?: string;
  operator?: string;
  /** non-null = set the chain */
  models?: string[] | null;
  clearModels?: boolean;
  /** non-null = set the switch (true/false) */
  skip?: boolean | null;
  /** non-null sets one declared step param; clearParam names one to clear */
  param?: protocol.OverrideParam | null;
  clearParam?: string;
  /** The sealed scene the route resolved for a work item held by no job: a clear reads the chain its overlay carries. */
  sealedDir?: string;
}

/** OverrideOutcome is what the actor turn did. */
export interface OverrideOutcome {
  /** the posture the write landed in: running, paused or blocked */
  posture: string;
  /** false when a clear found nothing (the idempotent success: nothing written, no event) */
  changed: boolean;
  /** the chain commit reached the server */
  published: boolean;
  /** explains an unpublished change (and anything else the caller should surface) */
  note: string;
  entry: capsule.StepOverride | null;
}

// ---------------------------------------------------------------------------
// The `*Runtime` methods the station calls, in Go file order (info.go, adopt.go, actor.go, runtime.go,
// recover.go, restart.go, stepoverrides.go).

export interface RuntimeFacade {
  /** The snapshot of one job; null when the work item has no locally managed job here. */
  info(wi: string): JobInfo | null;
  /** Every job's snapshot. */
  list(): JobInfo[];
  /** Rewrites runtime-state.json on demand (the graceful shutdown's final durability step). */
  persist(): Promise<void>;
  /**
   * The one-shot task lane's candidate list of a project, read LIVE from its workspace yaml and the Host's
   * [step_tiers] catalog, and which level answered; a refused yaml is its typed error (DAEMON-414).
   */
  taskModels(project: string): Promise<[models: string[], from: string]>;
  /** Stages a v0.2 capsule chain for item (POST /jobs/{wi}/adopt). */
  stageAdopt(signal: AbortSignal, item: api.WorkItem, bundle: string): Promise<AdoptInfo>;
  /**
   * Closes the actors' entry and settles once every operation accepted before that has run to its end (its
   * persist included); rejects when signal aborts first. Concurrent and repeated calls are safe.
   */
  drain(signal: AbortSignal): Promise<void>;
  /** No work item has an operation queued or running. */
  idle(): boolean;
  /** wi (any id form) has an operation queued or running. */
  busy(wi: string): boolean;
  /** The runtime's loop; settles when signal aborts. */
  run(signal: AbortSignal): Promise<void>;
  /** Cancels the actors (Drain without the wait). */
  close(): void;
  /** Records that alias (a slug or any other non-canonical id form) names the canonical work item. */
  noteAlias(alias: string, canonical: string): void;
  /** Any id form this runtime knows → the canonical id; "" when unknown here (the caller then asks aihub). */
  resolve(id: string): string;
  /** Any WI spelling (id or slug) → the canonical id, wi itself when unknown. */
  canonicalID(wi: string): string;
  /**
   * Claims wi and runs it to a live agent, settling once the claim settled. A wake (opts.ownerMessage) waits for the
   * turns queued before it and answers 'joined', claiming nothing, when one of them was a claim of this station.
   */
  start(signal: AbortSignal, wi: string, opts: StartOpts): Promise<StartOutcome>;
  /** Settles once every turn queued on wi's queue before it has settled. */
  settled(signal: AbortSignal, wi: string): Promise<void>;
  /** The project's workspace yaml (null = the workspace carries none); an unmapped project or a refused yaml is a typed error. */
  loadWorkspace(project: string): Promise<WorkspaceConfig | null>;
  /**
   * The pre-claim lane read: rejects (DAEMON-414) a lane this host cannot carry or the loader refuses — the work
   * item's pin's (dev.31 REG-HOST), else the one the project's lane set resolves.
   */
  checkBundle(wi: string, project: string, bundle: string, pin?: api.LanePin | null): Promise<void>;
  /** Keyed by bundleKey (`<project> <lane>`, then the pin when given), every lane whose claim checkBundle would refuse. */
  refusedBundles(pairs: [project: string, lane: string, pin?: api.LanePin | null][]): Promise<Map<string, Error>>;
  /** Seals wi with a terminal reason, or performs the operator pause close (reason paused). */
  stop(signal: AbortSignal, wi: string, reason: string): Promise<void>;
  /** The bridge handle of a driver-driven work item; null when the job's agent is not one. */
  driverAnswerHandle(wi: string): DriverAnswerFace | null;
  /** Snapshots wi's task-repo uncommitted work to refs/pf-wip once its step process is gone; never rejects. */
  saveTaskWIP(signal: AbortSignal, wi: string): Promise<void>;
  /** The startup reconciliation of the persisted records. */
  restart(signal: AbortSignal, resumeRecovery?: Promise<void>): Promise<void>;
  /**
   * The live-holder half of `pf answer`: ResumeAttached / ResumeAlreadyLive / ResumeClosed / ResumeParked, or a
   * typed refusal (DAEMON-404/409/503/410).
   */
  resumePaused(signal: AbortSignal, wi: string): Promise<string>;
  /**
   * After a key rotation the AIHub forced (dev.31 ROTDRAIN): verifies every held record once and releases the ones the
   * AIHub answers CORE-404 for (the work item is gone: its store was replaced); settles with their number.
   */
  reverifyHeld(signal: AbortSignal): Promise<number>;
  /** Applies one overlay change to wi as one actor turn. */
  applyStepOverride(signal: AbortSignal, wi: string, ch: OverrideChange): Promise<OverrideOutcome>;
  /** The station-local pending overlay entries of wi (null when none). */
  pendingStepOverrides(wi: string): Promise<Map<string, capsule.StepOverride> | null>;
  /** The work item's frozen manual candidate list (`pf submit --models`), null when none. */
  manualModels(wi: string): Promise<string[] | null>;
  /** The Host's live [step_tiers] table (its `default` row is the host default chain), null when none is configured. */
  stepTiersCatalog(): Map<string, string[]> | null;
}
