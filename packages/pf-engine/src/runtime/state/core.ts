// core.ts — the runtime's shared field tables (polyforge#286 dev.29 D1a,
// TS-SPLIT F7). Go: internal/polyforge/runtime/runtime.go:66 Config, :233
// Runtime, :334 job, :450 claimClose; state.go:21 JobState, :110 stateFile,
// :115 jobRecord; materialize.go:257 laneStage; recover.go:788 closePark;
// actor.go:32 mailbox; recall.go:48 RecalledMemory.
//
// Go's `*Runtime` and `*job` methods are spread over 22 files and several
// lanes (D1a–D1f). The TS port turns each into a function taking the core
// it ran on: `func (j *job) record()` is `record(j: JobCore)`, `func (r
// *Runtime) persist()` is `persist(r: RuntimeCore)`. These two interfaces
// are the one field table every runtime lane shares; changing a field goes
// through lanes/D29/D1a/interface.md first.
//
// Mapping rules (plan §3 F1): Go's sync.Mutex fields that only guard
// in-memory reads and writes are dropped (one event loop, no await under
// them); the I/O leaf locks that span a read-modify-write across awaits
// (claimMu, pendingMu, manualMu, persistMu) are SerialLocks. A
// context.Context is an AbortSignal, a time.Duration a number of
// milliseconds named `…Ms`, a time.Time a Date (null = Go's zero time), a
// nil pointer / func / slice / map is null. The persisted records keep Go's
// JSON field names and carry a Go type descriptor (gojson), so the bytes a
// TS write lands are Go's.

import { join } from 'node:path';
import { go, protocol, type GoType, type api } from '@polyforge/pf-core/contract';
import type { CancelIntent } from '@polyforge/pf-core/capsule';
import type { LiveState, Plan } from '@polyforge/pf-core/config';
import { Queue } from '@polyforge/pf-engine/supervise';
import type { Opts as GitOpts } from '@polyforge/pf-engine/gitops';
import type { runtime as seams } from '@polyforge/pf-engine/seams';
import type { PublicLanes } from '../scene/publiclanes.ts';
import type { StepEnv } from '@polyforge/pf-engine/runtime/proc';

type AgentHandle = seams.AgentHandle;
type Spawner = seams.Spawner;
type Aihub = seams.Aihub;
type AgentStartFunc = seams.AgentStartFunc;

// ---------------------------------------------------------------------------
// The per-WI state machine (state.go:21-60).

/** One per-WI Runtime state. */
export type JobState = string;
export const StateRunning: JobState = 'running';
export const StateRecovering: JobState = 'recovering';
export const StateSealing: JobState = 'sealing';
export const StateDone: JobState = 'done';
/** the operator-pause retention state (v1.5 review Finding 2) */
export const StatePaused: JobState = 'paused';
/** blocked, but the hub has not heard (v2-converge §6 bug 5) */
export const StateEndPending: JobState = 'end_pending';
/** the in-memory placeholder of a claim still materializing; never persisted */
export const StateClaiming: JobState = 'claiming';

// ---------------------------------------------------------------------------
// Small structs the tables hold.

/** runtime.RecalledMemory (recall.go:48): one claim-time snapshot hit. */
export interface RecalledMemory {
  id: string;
  type: string;
  title?: string;
  excerpt?: string;
}
export const RecalledMemory: GoType<RecalledMemory> = go.struct('runtime.RecalledMemory', () => [
  go.field('id', go.string),
  go.field('type', go.string),
  go.field('title', go.string, 'omitempty'),
  go.field('excerpt', go.string, 'omitempty'),
]);

/** runtime.laneStage (materialize.go:257): the lane read in at the pre-claim check. */
export interface laneStage {
  bundle: string;
  source: string;
  /** slash path under a workflows dir → the file's bytes */
  files: Map<string, Uint8Array>;
  /**
   * the pin the lane was staged for (dev.31 REG-HOST): the work item's, or — when it carries none — the one the
   * project's lane set resolves now, which the first claim writes (backfill); null when nothing resolves a pin
   */
  pin?: api.LanePin | null;
  /** the pin is the backfill the claim request carries (the work item had none) */
  backfill?: boolean;
  /** the looser access keys of a public version this host has not confirmed (the claim ends blocked naming them) */
  unconfirmed?: string[];
  /** why the pinned public version cannot be read here (AIHub's 404 to this Cell's credential): the claim ends blocked with it */
  unreadable?: string;
  /** a workspace pin's bound content hash when the lane differs from it now (recorded as a lane_changed event) */
  boundHash?: string;
}

/** runtime.closePark (recover.go:788): a close parked on a live Run. */
export interface closePark {
  h: AgentHandle;
  /** close, pause, blocked, release */
  kind: string;
}

/** runtime.claimClose (runtime.go:450): an operator close asked for while the claim materializes. */
export interface claimClose {
  reason: string;
  settled: boolean;
  err: Error | null;
}

/** runtime.mailbox (actor.go:32): one work item's queued operations. */
export interface mailbox {
  q: Array<() => void | Promise<void>>;
}

/**
 * The I/O leaf lock of a read-modify-write that spans awaits (Go's
 * claimMu, pendingMu, manualMu, persistMu): run(fn) starts fn after every
 * earlier run of the same lock settled; a throw releases the lock.
 */
export interface SerialLock {
  run<T>(fn: () => Promise<T> | T): Promise<T>;
}

// ---------------------------------------------------------------------------
// runtime.Config (runtime.go:66): the daemon-supplied configuration. A bare
// `{}` is Go's zero Config; fill (runtime.go:212) applies the defaults.

export interface Config {
  agentStarter?: AgentStartFunc | null;
  machineID?: string;
  daemonSocket?: string;
  mapping?: Plan | null;
  live?: LiveState | null;
  stepTiers?: (() => Map<string, string[]> | null) | null;
  /** runtime-state.json, claiming.json, manual-models.json, pending-step-overrides.json and the external git dirs live here */
  dataDir?: string;
  gitRemoteBase?: string;
  workflowsDir?: string;
  piBin?: string;
  claudeBin?: string;
  toolWindowMs?: number;
  stepEnv?: (() => StepEnv) | null;
  /**
   * The environment a step process starts from, before the allow-list (proc/stepenv.ts stepEnv): the one the station
   * hands its engine (its PATH carries mise's shims); unset, this process's own.
   */
  baseEnv?: (() => Readonly<Record<string, string | undefined>>) | null;
  /**
   * The owner's Pi variables (设置 › Harness › 环境变量, polyforge#326), read at each pi step's spawn and added under the
   * names the station sets (proc/stepenv.ts ownerEnv); unset, none. A claude step reads its own ~/.claude/settings.json.
   */
  piEnv?: (() => Readonly<Record<string, string>>) | null;
  harnessRoot?: string;
  operatorAgentDir?: string;
  operatorAgentDirExplicit?: boolean;
  /** consecutive recovery failures before bounded fail (default 2) */
  maxRecoveries?: number;
  endRetryBaseMs?: number;
  endRetryMaxMs?: number;
  endRetryWindowMs?: number;
  sessionRevalidateEveryMs?: number;
  /** a promise it answers resolves once the event is written (tapDurable awaits it; tap does not) */
  eventTap?: ((wi: string, kind: string, body: Record<string, unknown>) => unknown) | null;
  cancelRequested?: ((wi: string, intent: CancelIntent) => void) | null;
  releaseMonitor?: ((wi: string) => void | Promise<void>) | null;
  executionDisabled?: (() => string) | null;
  envSecrets?: string[] | null;
  recallTopK?: number;
  memoryRecall?: ((query: string, project: string, topK: number) => Promise<RecalledMemory[]>) | null;
  /** the Cell's view of the AIHub workflow registry (dev.31 REG-HOST): installs and pinned versions; null = none */
  publicLanes?: PublicLanes | null;
  /**
   * the station's mark of a key rotation the AIHub forced that is still being checked (dev.31 ROTDRAIN): while it
   * reads true, a reconciliation meeting the typed missing-work-item answer (CORE-404) releases the record
   * (releaseGone) instead of parking it; null or false = the ordinary W72 park
   */
  rotationReverify?: (() => boolean) | null;
}

// ---------------------------------------------------------------------------
// runtime.Runtime (runtime.go:233) → RuntimeCore. Dropped: mu (the jobs,
// boxes, aliases and persistGen it guards are touched with no await in
// between).

export interface RuntimeCore {
  cfg: Config;
  hub: Aihub;
  spawner: Spawner | null;
  toOB: Queue<protocol.RTMsg>;
  fromOB: Queue<protocol.OBMsg>;
  /** Go ctx: the actors' context; aborted by the shutdown (Close, Drain, Run's end) */
  signal: AbortSignal;
  /** Go cancel: aborts signal */
  cancel: () => void;
  /** Go actors (sync.WaitGroup): the work items' running actor loops; Drain awaits them */
  actors: Set<Promise<void>>;
  /** by canonical work-item id */
  jobs: Map<string, JobCore>;
  /** the work items' mailboxes, by canonical id */
  boxes: Map<string, mailbox>;
  /** non-canonical id form → canonical work-item id (in memory only) */
  aliases: Map<string, string>;
  /** guards manual-models.json */
  manualMu: SerialLock;
  /** guards pending-step-overrides.json */
  pendingMu: SerialLock;
  /** guards claiming.json */
  claimMu: SerialLock;
  /** <dataDir>/runtime-state.json */
  statePath: string;
  /** numbers persist's snapshots in the order they were taken */
  persistGen: number;
  /** serializes persist's writes */
  persistMu: SerialLock;
  /** the generation of the snapshot already on disk */
  persistDone: number;
  /** the outcome of the write that landed persistDone */
  persistErr: Error | null;
}

// ---------------------------------------------------------------------------
// runtime.job (runtime.go:334) → JobCore. Dropped: mu (see RuntimeCore).

export interface JobCore {
  wi: string;
  project: string;
  /** "<project>#<seq>", display only */
  slug: string;
  /** the v1.5 SECRET: only runtime-state.json (0600) and the one-shot askpass ever see it */
  sessionID: string;
  /** the PUBLIC handle hex(sha256(secret))[:16] */
  sessionFingerprint: string;
  state: JobState;
  /** sealed-in reason while SEALING */
  stopReason: string;
  /** the close's seal push already reached the hub */
  sealedPush: boolean;
  capsuleDir: string;
  /** Username = wi, Secret = sessionID */
  git: GitOpts;
  transcript: string;
  bundleName: string;
  /** the lane the pre-claim check judged; null on a journal replay */
  lane: laneStage | null;
  /** how the job was submitted (null = unknown) */
  origin: protocol.Origin | null;
  /** the claim answer's work-item snapshot (in memory only) */
  item: api.WorkItem | null;
  /** the claim-served task-repo inventory (in memory only) */
  repos: api.ProjectRepo[] | null;
  /** the quarantined capsule of the blocked seal this claim continues ("" otherwise) */
  sealedScene: string;
  /** the work item's fixed target branch ("" = none) */
  targetBranch: string;

  agent: AgentHandle | null;
  agentPID: number;
  agentStartedAt: string;

  spawnN: number;
  /** consecutive recovery failures; reset on an accepted step result (C7) */
  recoverFails: number;
  /** the accepted-result count the last relaunch started from */
  acceptedAtRelaunch: number;
  /** the live relaunch was a recovery's, not the original claim's */
  lastRelaunchRecovery: boolean;
  /** mirrors the hub's operator-pause flag */
  cleanPause: boolean;
  /** the current operator pause's close finished (in memory only) */
  pauseSettled: boolean;
  /** the pending close's note and capsule head */
  endNote: string;
  endHead: string;
  /** the end_pending chain push met a permanent rejection */
  endPushGaveUp: boolean;
  /** this SEALING series already raised its push_failed event */
  sealPushFailNoted: boolean;
  /** cancels a CLAIMING job's clone/materialize; null once the claim settles */
  claimCancel: (() => void) | null;
  /** the operator close requested while claiming */
  claimClose: claimClose | null;
  /** the backoff of the actor's next retry */
  retryInMs: number;
  /** the retries of the current chain */
  retryN: number;
  /** the chain's start (null = Go's zero time) */
  retrySince: Date | null;
  /** a retry is on a timer */
  retryPending: boolean;
  /** the last chain hit its bound */
  retryExhausted: boolean;
  /** the close parked on a driver Run that outlived its teardown */
  closePark: closePark | null;
  /** the hub confirmed, since this process holds the job, that its session holds the work item */
  verified: boolean;
}

// ---------------------------------------------------------------------------
// runtime-state.json (state.go:110-180): the Runtime's persisted
// bookkeeping. Field order, omitempty and the 0600 mode are Go's.

/** stateFilePerm: every daemon-local runtime file is 0600. */
export const stateFilePerm = 0o600;

/** One persisted job (reference.md §3.5). session_id is the SECRET. */
export interface jobRecord {
  work_item_id: string;
  project: string;
  slug?: string;
  session_id: string;
  session_fingerprint: string;
  state: string;
  stop_reason?: string;
  sealed_push?: boolean;
  capsule_dir: string;
  git_dir: string;
  remote_url: string;
  clean_pause: boolean;
  spawn_n: number;
  recover_fails: number;
  accepted_at_relaunch?: number;
  recovery_relaunch?: boolean;
  transcript: string;
  bundle_name: string;
  agent_pid: number;
  agent_started_at: string;
  origin?: protocol.Origin | null;
  end_note?: string;
  end_head?: string;
  end_push_gave_up?: boolean;
}

/** The on-disk shape of runtime-state.json. */
export interface stateFile {
  version: number;
  /** Go []*jobRecord: a null element is a nil record (Go dereferences it and panics) */
  jobs: (jobRecord | null)[] | null;
}

export const jobRecord: GoType<jobRecord> = go.struct('runtime.jobRecord', () => [
  go.field('work_item_id', go.string),
  go.field('project', go.string),
  go.field('slug', go.string, 'omitempty'),
  go.field('session_id', go.string),
  go.field('session_fingerprint', go.string),
  go.field('state', go.string),
  go.field('stop_reason', go.string, 'omitempty'),
  go.field('sealed_push', go.bool, 'omitempty'),
  go.field('capsule_dir', go.string),
  go.field('git_dir', go.string),
  go.field('remote_url', go.string),
  go.field('clean_pause', go.bool),
  go.field('spawn_n', go.int),
  go.field('recover_fails', go.int),
  go.field('accepted_at_relaunch', go.int, 'omitempty'),
  go.field('recovery_relaunch', go.bool, 'omitempty'),
  go.field('transcript', go.string),
  go.field('bundle_name', go.string),
  go.field('agent_pid', go.int),
  go.field('agent_started_at', go.string),
  go.field('origin', go.ptr(protocol.Origin), 'omitempty'),
  go.field('end_note', go.string, 'omitempty'),
  go.field('end_head', go.string, 'omitempty'),
  go.field('end_push_gave_up', go.bool, 'omitempty'),
]);
export const stateFile: GoType<stateFile> = go.struct('runtime.stateFile', () => [
  go.field('version', go.int),
  go.field('jobs', go.slice(go.ptr(jobRecord))),
]);

/** newSerialLock answers an unheld SerialLock. */
export function newSerialLock(): SerialLock {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run<T>(fn: () => Promise<T> | T): Promise<T> {
      const run = tail.then(fn, fn);
      tail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}

/**
 * runtime.New's table (runtime.go:474) without Config.fill (D1d's New
 * fills cfg first): empty job, mailbox and alias tables, unheld locks,
 * statePath <dataDir>/runtime-state.json and a fresh actors' signal.
 */
export function newRuntimeCore(
  cfg: Config,
  hub: Aihub,
  spawner: Spawner | null = null,
  toOB: Queue<protocol.RTMsg> = new Queue<protocol.RTMsg>(),
  fromOB: Queue<protocol.OBMsg> = new Queue<protocol.OBMsg>(),
): RuntimeCore {
  const ctl = new AbortController();
  return {
    cfg,
    hub,
    spawner,
    toOB,
    fromOB,
    signal: ctl.signal,
    cancel: () => ctl.abort(),
    actors: new Set(),
    jobs: new Map(),
    boxes: new Map(),
    aliases: new Map(),
    manualMu: newSerialLock(),
    pendingMu: newSerialLock(),
    claimMu: newSerialLock(),
    statePath: join(cfg.dataDir ?? '', 'runtime-state.json'),
    persistGen: 0,
    persistMu: newSerialLock(),
    persistDone: 0,
    persistErr: null,
  };
}
