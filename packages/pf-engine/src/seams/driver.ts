// seams/driver.ts — the driver's cross-package faces (polyforge#286 dev.29 K0 F3), types only, in Go declaration
// order. Go: internal/polyforge/driver — driver.go:46 WIInfo, :61 EventLogger, :66 Config, :211
// InterruptedDispatch, :1390 StepSpawner, :1395 StepSpawn, :1486 StepRun; handoff.go:408 StepOrderLine;
// result.go:18 Outcome, :30 StepResult; intent.go:45 StepIntent; resources.go:43 VerifyAdmission, :48
// AdmissionRequest, :60 AdmissionTicket, :72 Forge; landing.go:25 IntervalLeases, :35 LeaseQueue, :47 LeaseKey,
// :55 IntervalLease, :78 leaseCycleInfo; supervision.go:283 RunMeta, :294 MetaRun, :517 TextRules.
//
// The driver and the runtime never import each other (Go has the same split); the station's engine assembly
// (E6) joins them through these types. Mapping (K0 interface.md §1, §3): context.Context → a leading `signal`,
// time.Duration → milliseconds named `…Ms`, time.Time → Date, error → a rejected Promise, a Go map of typed
// values → Map, a JSON object (map[string]any) → Record<string, unknown>, a nil-able slot → `| null`; a struct the
// caller fills has optional fields (undefined = Go's zero value), one the callee answers has required fields.

import type { GoRawJSON } from '@polyforge/pf-core/contract';
import type { capsule } from '@polyforge/pf-core';
import type { Defaults, Granularity, Link } from '../supervise/index.ts';
import type { Outcome as StateOutcome, Workflow as StateWorkflow } from '../driver/state/index.ts';
import type { Handoff as LedgerHandoff, UsageSummary } from '../stepcall/index.ts';
import type { Handle as LoopHandle, StartConfig as LoopStartConfig } from '../driver/loop/index.ts';

// ---------------------------------------------------------------------------
// Types other lanes own, declared only as far as these seams need them; each is replaced by an import of the
// owner's export once that lane's freeze is merged (K0 interface.md §3 records it).

/** driver.Workflow (workflow.go:22) — D2a `@polyforge/pf-engine/driver/state` (F13). */
export type Workflow = StateWorkflow;
/** stepcall.Handoff (stepcall/ledger.go:107) — D3a `@polyforge/pf-engine/stepcall` (F9, merged). */
export type StepcallHandoff = LedgerHandoff;
/** pendingwrites.Sink (pendingwrites/pendingwrites.go:42) — D3a `@polyforge/pf-engine/pendingwrites` (F9). */
export type PendingWritesSink = object;

// ---------------------------------------------------------------------------
// driver.go

/** WIInfo identifies the work item one Driver drives. */
export interface WIInfo {
  id?: string;
  capsuleDir?: string;
  bundleName?: string;
  /** The owning session's PUBLIC fingerprint (B3, never the secret): it names each dispatch's transcript. */
  sessionHandle?: string;
}

/**
 * EventLogger is the driver's event emission face — the shape of observe's EventLog.append, so the station binds
 * its durable events log directly. Events are news, never state (the observe contract): a failing logger is
 * reported on stderr and never fails a committed transition.
 */
export interface EventLogger {
  append(wi: string, kind: string, body: unknown): Promise<void>;
}

/** Config is the station-supplied driver configuration. */
export interface Config {
  wi?: WIInfo;
  /** The materialized workflow bundle root (workflow.yaml lives there). Default: <capsuleDir>/workflows/<bundleName>. */
  bundleDir?: string;
  /** The execution.json path. Default: <capsuleDir>/runtime-state/execution.json (capsule ExecutionJSON). */
  execPath?: string;
  /** Supplies the execution graph directly (tests, or a station that already parsed it); null → loaded from bundleDir. */
  workflow?: Workflow | null;
  /**
   * Answers the epic's children as aihub holds them now (null = the work item is not an epic, or its lane runs no
   * re-check): the driver calls it before EVERY dispatch (the merge's included) and compares the answer with the
   * claim's immutable snapshot (capsule ChildrenJSON) — a child that failed or was canceled, or one the snapshot
   * does not carry, parks the workflow blocked on the driver's own authority, no question asked (polyforge#117).
   */
  epicChildren?: (() => Promise<capsule.EpicChild[] | null>) | null;
  /**
   * Answers the per-step candidate lists (polyforge#33): the driver calls it at EVERY dispatch (outside its
   * serialized section), so a yaml, bundle or Host [step_tiers] edit governs the next dispatch. A failure blocks
   * the workflow (the owner fixes the config and resumes). null means no list: the harness default model runs
   * (tests). Every candidate is `<harness>:<model>` (polyforge#175).
   */
  compose?: (() => Promise<Map<string, string[]> | null>) | null;
  /**
   * Answers the per-step param values (polyforge#78): each declared param of a step at its final value — the
   * ticket overlay over the project's yaml over the lane default. Called at EVERY dispatch beside compose with the
   * same failure decision. null means the lane defaults (tests).
   */
  params?: (() => Promise<Map<string, Map<string, string>> | null>) | null;
  /**
   * When set, archives ONE infra_failure attempt on the current in_progress step before the loop re-dispatches
   * (the recovery path's write, performed by the single execution.json writer). null on a fresh start.
   */
  interrupted?: InterruptedDispatch | null;
  /** Derives the step processes. Required. */
  spawner: StepSpawner;
  /**
   * Runs after each dispatch's process is gone, before its result or failure is written (production: the step-end
   * escapee sweep, then the task-repo WIP push). A rejection means the cleanup could not prove the step's
   * processes gone: the work item parks, it never fails the step. null = nothing to run.
   */
  stepEnded?: ((signal: AbortSignal) => Promise<void>) | null;
  /**
   * Seeds the per-WI monotonic derivation counter (B2): runtime-state.json's spawn_n, or the capsule spawn-journal
   * max across a fresh clone. The counter advances with every durable step_start and is the transition fence key.
   */
  spawnN?: number;
  /** Receives progress events; null disables emission. Production binds the station's per-WI event log. */
  log?: EventLogger | null;
  /**
   * Sums one dispatch's token usage from its session transcripts, read at every dispatch end for the local
   * dispatch_ended event (polyforge#286 dev.31 FLEET). Production: the station's hand-off usage reading, the one the
   * hand-off header stamps. null = no reading (the event's usage says unknown).
   */
  dispatchUsage?: ((stepID: string, spawnN: number) => Promise<UsageSummary>) | null;
  /** The per-WI driver <-> supervisor channel; null = unsupervised (no facts out, no verdicts in). */
  link?: Link | null;
  /** The global supervision defaults (X, Y, T); step overrides in workflow.yaml apply on top. */
  limits?: Defaults;
  /** When set, answers the CURRENT global defaults at every judgement (a live reload). null keeps limits. */
  limitsFunc?: (() => Defaults) | null;
  /** When set, answers the CURRENT Host-configured additional classification rules (polyforge#51). */
  textRulesFunc?: (() => TextRules) | null;
  /** The per-step failure counter bound (default 3). */
  maxStepFailures?: number;
  /** Overrides the clock (tests). */
  now?: (() => Date) | null;
  /**
   * When set, answers whether the workflow's lane is one this build can verify: a lane it refuses keeps every
   * stop human (polyforge#239). null = the lane is trusted (tests and an embedded driver).
   */
  laneVerifiable?: ((lane: string) => boolean) | null;
  /** Test hook inside the automatic reply's serialized section, after its re-read and before its append. */
  autoAnswerBeforeCommit?: (() => void) | null;
  /** Test hook at every automatic-reply check. */
  autoAnswerChecked?: (() => void) | null;
  /** Overrides the driver's waits (the D7 rate-limit backoff); null = a real timer cut short by the signal. */
  sleep?: ((signal: AbortSignal, ms: number) => Promise<void>) | null;
  /** The station's heavy-run admission queue (a step declaring `admission: heavy`); null = admitted at once. */
  admission?: VerifyAdmission | null;
  /**
   * The station's binding to the task repos' forge: the command environment git and gh run with and the per-repo
   * merge lock; null = none, and a step declaring the merge lock blocks naming it.
   */
  forge?: Forge | null;
  /**
   * The station's landing-lease manager: a lane declaring a `lease_interval` interval holds it across the
   * interval's dispatches; null = none, and such a lane blocks naming it.
   */
  intervalLeases?: IntervalLeases | null;
  /**
   * Tells the hub the work item wraps up (the session end `wrapping`, the session kept) before the lane's wrap step
   * dispatches; null = none (tests, an embedded driver), and the wrap step runs with the work item running.
   */
  enterWrapping?: (() => Promise<void>) | null;
  /**
   * Tells the runtime whether this work item's step waits on the owner (`pf ask`): true while an ask of the
   * current dispatch is open — the slot accounting then counts no running slot for the job. null = no accounting.
   */
  ownerWait?: ((waiting: boolean) => void) | null;
  /** How often a running dispatch's asks.jsonl is re-read (0 = DefaultAskPoll, 1 s; the owner ruling bounds it at 2 s). */
  askPollMs?: number;
  /**
   * Makes the hub writes a step round registered pending (`pf step hub`) when it hands off done. null = none: a
   * round with a pending write parks write_failed (tests).
   */
  hubWrites?: PendingWritesSink | null;
  /** Answers the live agent language the station's opening and event sections of artifacts/handoff.md are stamped in. */
  language?: (() => string) | null;
}

/**
 * InterruptedDispatch records one derivation that ended without a result: the recovery cause. The driver archives
 * it as an audit-only infra_failure attempt (never model-class, so never a candidate advance) when the recovery
 * lane re-derives.
 */
export interface InterruptedDispatch {
  detail?: string;
  /**
   * Books the interrupted dispatch's wall time toward the step's T in the same archive write: set for a relaunch
   * the system ordered after a hang, stall or death, never for a station restart or an operator resume.
   */
  bookWall?: boolean;
}

/** StepSpawner derives one step process per spawnStep call. The driver serializes: at most one live step run per Driver. */
export interface StepSpawner {
  spawnStep(signal: AbortSignal, sp: StepSpawn): Promise<StepRun>;
}

/** StepSpawn is the driver's order for one step-process derivation. */
export interface StepSpawn {
  stepID?: string;
  /** the parent work item */
  wiID?: string;
  /**
   * The lane's step order as it stands for this dispatch (skips applied): the dispatch's header restates it so a
   * mid-run override skip reaches the steps dispatched after it (polyforge#47 AC1). null = none in effect.
   */
  stepOrder?: StepOrderLine[] | null;
  /** This derivation's ordinal — the step process's fence identity; its hand-off is recorded under it. */
  spawnN?: number;
  /** The resolved candidate ("" = the harness adapter's default; no candidate list is in effect). */
  model?: string;
  /** The resolved candidate's thinking effort (polyforge#176; "" = the harness's own default). */
  effort?: string;
  /** The full resolved candidate string ("" = none in effect): the identity the step's attempts are stamped with. */
  candidate?: string;
  /** The step's effective harness (polyforge#159; never "" from the driver — pi when nothing chose otherwise). */
  harness?: string;
  /** The step round the dispatch belongs to (capsule Step.round after its step_start; PF_ROUND). */
  round?: number;
  /** The step's declared tool window (0 = none: the station's global window): the supervisor's Y and PF_TOOL_WINDOW_MS. */
  toolWindowMs?: number;
  /**
   * Marks a re-dispatch of an in_progress step (answer continuation, crash recovery, recovery-lane re-derivation)
   * or of a pending rewind target — a resume of the previous dispatch's conversation.
   */
  resume?: boolean;
  /**
   * Marks the resume as a rewind re-entry: the adapter then also refuses to resume a previous dispatch that handed
   * nothing off — the third degradation condition beside another harness and a gone session.
   */
  rewindResume?: boolean;
  /**
   * Orders a new conversation for a retry (2nd+ failure, or a candidate switch): no resume of the old transcript;
   * the previous transcript, when readable, rides the prompt as a read-only reference.
   */
  fresh?: boolean;
  /** Tells the retry that the previous dispatch's turn ENDED without `pf step handoff` (cause ended_without_result). */
  priorEndedWithoutResult?: boolean;
  /**
   * The candidate this fresh dispatch left after its transient deaths in a row (G9FIX): the prompt names the switch.
   * "" / absent = this dispatch follows no transient switch (a model-class switch keeps its prompt unchanged).
   */
  transientSwitchFrom?: string;
  /** The capsule tree hash the step's latest archived attempt recorded; "" = none. The fast path requires it equal to the current tree. */
  recordedTreeHash?: string;
  /** The step has an archived attempt: this dispatch is a death-triggered re-dispatch (derived, never persisted). */
  retryTriggered?: boolean;
  /** The archive stamp (InterruptedAt, else ArchivedAt) of the step's latest archived attempt; the fast path requires the same claim. */
  recordedAttemptAt?: string;
  /**
   * The step's owner messages no dispatch delivered: this dispatch's first message carries them, and the dispatch
   * marks them delivered once its first turn starts. null = none.
   */
  ownerMessages?: capsule.AskLine[] | null;
  /**
   * The step's previous dispatch ended awaiting the owner with its process gone, so a resume of its conversation
   * sends the owner messages alone; a resume that degrades to a new conversation sends the full prompt with them.
   */
  messageResume?: boolean;
  /**
   * The step's params at their final values for this dispatch (polyforge#78): the definition's {{name}}
   * placeholders, the PF_PARAM_<NAME> environment and the journal line take them. null = the step declares none.
   */
  params?: ReadonlyMap<string, string> | null;
}

/** StepRun is one spawned step execution awaiting its hand-off. */
export interface StepRun {
  /**
   * Settles once the step process's hand-off is on the call ledger. A rejection means no business result
   * (infrastructure failure or cancellation): the recovery lane owns what follows.
   */
  wait(signal: AbortSignal): Promise<StepResult>;
  /** Tears the step process down, bounded. */
  terminate(boundMs: number): Promise<void>;
}

// ---------------------------------------------------------------------------
// handoff.go

/**
 * StepOrderLine is one line of a lane's step order as the hand-off document's opening and a dispatch's header
 * restate it: the step's identity and the notes that render beside it.
 */
export interface StepOrderLine {
  id: string;
  gate: boolean;
  onFail: string;
  waivable: boolean;
  skipped: boolean;
  last: boolean;
}

// ---------------------------------------------------------------------------
// result.go, intent.go

/** The routed shape of an accepted hand-off (D2a `driver/state`: OutcomeCompleted, OutcomeGateFailed, OutcomeIncomplete, OutcomeIntent). */
export type Outcome = StateOutcome;

/**
 * StepResult is one dispatch's accepted hand-off as the transitions route it: the identity and fence of the
 * dispatch, the hand-off as the call ledger records it and the routed shape.
 */
export interface StepResult {
  wiID: string;
  stepID: string;
  /** fencing: only the current spawn's results count */
  spawnN: number;
  outcome: Outcome;
  /** A gate fail's verdict ({verdict: fail, fail_reason}), the text a rewind target is told; "{}" for every other outcome. */
  output: GoRawJSON | null;
  /** (incomplete only) the obstacle that parks the workflow: {reason, evidence, required_action} */
  blocker: Record<string, unknown> | null;
  /** The owner's move a hand-off citing the owner carries (cancel, waive, retry or rewind). */
  intent: StepIntent | null;
  submittedAt: Date | null;
  /** The dispatch's accepted `pf step handoff` as the call ledger records it, and handoffCall that call's seq. */
  handoff: StepcallHandoff | null;
  handoffCall: number;
}

/** StepIntent is the owner's move a hand-off citing the owner carries. */
export interface StepIntent {
  kind: string;
  replyAt: string;
  to: string;
  reason: string;
}

// ---------------------------------------------------------------------------
// resources.go

/**
 * VerifyAdmission is the station's heavy-run admission queue: a dispatch of a step declaring `admission: heavy`
 * asks it before it runs. enter answers at once; the ticket's ready() settles when the run may start.
 */
export interface VerifyAdmission {
  enter(req: AdmissionRequest): AdmissionTicket;
}

/** AdmissionRequest is one admission ask. */
export interface AdmissionRequest {
  wi?: string;
  step?: string;
  /** the work item's priority (its work-item.json value; the first ordering key) */
  priority?: string;
  /** When the run first queued (a restart passes the recorded stamp, keeping its place); the second ordering key. */
  since?: Date | null;
}

/** AdmissionTicket is one place in the admission queue. */
export interface AdmissionTicket {
  /** Settles once the run is admitted (Go: a channel closed). */
  ready(): Promise<void>;
  /** The 1-based queue position and the gate holding the run ([0, ""] once admitted). */
  state(): [position: number, reason: string];
  /** Gives the admitted slot back, or leaves the queue. */
  release(): void;
}

/** Forge is the station's binding to the task repos' forge. */
export interface Forge {
  /** The environment git and gh run with: the station's own, the machine's gh account. */
  commandEnv(): string[];
  /**
   * Takes the per-repo merge lock of repo (its normalized origin URL) and answers its release, waiting in arrival
   * order until it is free or the signal aborts.
   */
  lockRepo(signal: AbortSignal, repo: string): Promise<() => void>;
}

// ---------------------------------------------------------------------------
// landing.go

/** IntervalLeases is the station's landing-lease manager. */
export interface IntervalLeases {
  /**
   * Takes the lease of every repository at the ticket's target branch, waiting in the server's FIFO queue; queued
   * reports one repository's queue position while it waits.
   */
  hold(signal: AbortSignal, wi: string, capsuleDir: string, repos: string[], queued: (q: LeaseQueue) => void): Promise<IntervalLease>;
}

/** LeaseQueue is one repository's queue observation during hold. It is non-secret. */
export interface LeaseQueue {
  repo: string;
  branch: string;
  position: number;
  since: Date | null;
  /** the manager's non-secret cycle id; "" on a fake that does not expose one */
  cycle: string;
}

/** LeaseKey is one held lock key of a group, with the queue facts the events carry. */
export interface LeaseKey {
  repo: string;
  branch: string;
  position: number;
  since: Date | null;
  queuedMs: number;
}

/** IntervalLease is one held lease group. */
export interface IntervalLease {
  /** A lost lease (a renewal failed), else null: the driver releases the group and re-enters at its enter step. */
  err(): Error | null;
  /** Renews the group and answers its state. */
  check(signal: AbortSignal): Promise<void>;
  /** Gives the group back (idempotent). */
  release(): void;
}

/**
 * LeaseCycleInfo is the optional face of an IntervalLease the events read: a non-secret cycle id and the held
 * keys (Go: the unexported leaseCycleInfo, which the station's lease group implements). A fake need not.
 */
export interface LeaseCycleInfo {
  cycle(): string;
  keys(): LeaseKey[];
}

// ---------------------------------------------------------------------------
// supervision.go

/** RunMeta is the optional description of a spawned step run. */
export interface RunMeta {
  pid: number;
  startedAt: Date | null;
  transcriptPath: string;
  harness: string;
  /** the harness-native session id (claude's uuid; "" for pi) */
  harnessSession: string;
  granularity: Granularity;
  resumed: boolean;
}

/** MetaRun is implemented by StepRuns that can describe themselves. */
export interface MetaRun {
  meta(): RunMeta;
}

/**
 * TextRules are the Host-configured additional classification rules (polyforge#51, [daemon]
 * transient_error_patterns / model_error_patterns): transient patterns classify a matching failure
 * upstream_transient, model patterns exit_model_class.
 */
export interface TextRules {
  transient: RegExp[] | null;
  model: RegExp[] | null;
}

// ---------------------------------------------------------------------------
// start.go (D2c F19, `@polyforge/pf-engine/driver/loop`): the face the station's engine assembly starts a driver
// through — `start(signal, cfg): Promise<Handle>` lives in that module; these aliases name its types here.

/** StartConfig carries what one driver derivation needs from the runtime (driver/loop StartConfig). */
export type StartConfig = LoopStartConfig;
/** Handle is a running driver: runtime.AgentHandle + observe.Handle + runtime.DriverAnswerFace (driver/loop Handle). */
export type Handle = LoopHandle;
