// core.ts — the driver's shared field table and the execution.json state machine's surface (polyforge#286 dev.29
// D2a, freeze F13). Go: internal/polyforge/driver — driver.go:224 Driver (the field table), workflow.go:22
// Workflow, result.go:18 Outcome, intent.go, transition.go, and the cross-file helpers the state machine owns.
//
// The Go driver is one struct whose methods spread over 15 files and four TS lanes (D2a state, D2b prompt, D2c
// loop, D2d interact). TS keeps the struct as the plain field table `DriverCore` and turns every method into a
// function over it (`func (d *Driver) f(…)` → `f(d: DriverCore, …)`), so each lane writes its own files and
// imports the others' functions from their module (`@polyforge/pf-engine/driver/<lane dir>`).
//
// Mapping (K0 interface.md §1, §3, plus):
// - `d.mu` (held across the persist in transition) → `mu: SerialLock`: transition runs its apply, persist and
//   emit inside `d.mu.run`; a `…Locked` function is synchronous and runs inside a caller's section (or, as
//   Go's memory-only readers, with no await between its read and its use).
// - A refused apply throws (Go returns the error before persisting); transition rejects with it.
// - The RFC3339Nano stamps of execution.json stay strings; where they are compared, the instant is a bigint of
//   nanoseconds (pf-core capsule.parseRFC3339Nano), Go's zero time being GoZeroTimeNs — a Date keeps only
//   milliseconds and would reorder two stamps of one millisecond.
// - execution.json's integers (version, attempt_seq, round, dispatch, wall_ms) are numbers.
//
// This file is the F13 freeze: types, constants and signatures; function bodies are stubs until the
// implementation commits move each into its own file (one TS file per Go file). Consumers import from the module
// index, never from this file's path.

import type { GoRawJSON } from '@polyforge/pf-core/contract';
import type { capsule, workflow } from '@polyforge/pf-core';
import type { driver } from '../../seams/index.ts';
import type { Delivery } from '../../spawn/index.ts';
import { Queue, WakeUp, type FilledDefaults } from '../../supervise/index.ts';

// ---------------------------------------------------------------------------
// SerialLock: a Go mutex held across I/O.

/** A mutex held across awaits: run(fn) runs fn after every earlier run settled (FIFO), and answers its result. */
export interface SerialLock {
  run<T>(fn: () => Promise<T> | T): Promise<T>;
}

/** newSerialLock answers an unheld SerialLock. */
export function newSerialLock(): SerialLock {
  throw new Error('unimplemented: newSerialLock');
}

// ---------------------------------------------------------------------------
// workflow.go: the execution graph.

/** OnFail is the gate FAIL policy: the rewind target the gate's FAIL verdict rewinds to (workflow.go:172). */
export interface OnFail {
  target: string;
}

/**
 * StepSpec is one workflow step (workflow.go:43): identity and order, gate policy and the artifact surface the
 * spawn adapter assembles prompts from. Filled by the loader or a test: an absent field is Go's zero value.
 */
export interface StepSpec {
  id: string;
  gate?: boolean;
  onFail?: OnFail | null;
  /** budget.wall_minutes, T's base */
  wallMinutes?: number;
  /** budget.tool_minutes (0 = the station's global window) */
  toolMinutes?: number;
  waivable?: boolean;
  protectedStop?: boolean;
  skippable?: boolean;
  /** set by withSkipped: skippable and named by the work item's skip set */
  skipped?: boolean;
  rewindOnly?: boolean;
  skill?: string;
  resources?: workflow.Resources | null;
  vars?: ReadonlyMap<string, workflow.GoStr> | null;
  params?: ReadonlyMap<string, string> | null;
  hub?: string[] | null;
  hubAttrs?: string[] | null;
  wrapAttrs?: string[] | null;
  fastCheckProof?: workflow.FastCheckProof | null;
  factsProof?: workflow.FastCheckProof | null;
}

/** The fields of a Workflow (its constructor's argument; absent = Go's zero value). */
export interface WorkflowInit {
  name?: string;
  steps?: StepSpec[];
  maxRewinds?: number;
  uncountedRewinds?: workflow.UncountedRewinds | null;
  lockInterval?: workflow.LeaseInterval | null;
}

/**
 * Workflow is the execution graph (workflow.go:22): the step order IS the declaration order, plus the lane's
 * rewind budget. Go's nil *Workflow is `null` at the call site (`wf?.hubAllowed(id) ?? null`).
 */
export class Workflow {
  /** the lane's name (its directory's) */
  name: string;
  steps: StepSpec[];
  /** `max_rewinds`: ONE total budget across every gate→target edge (0 is valid: every FAIL asks the owner) */
  maxRewinds: number;
  /** `uncounted_rewinds`: the lane-declared class charged to no budget (null = none) */
  uncountedRewinds: workflow.UncountedRewinds | null;
  /** `landing_lock`: the lane's landing interval (null = none) */
  lockInterval: workflow.LeaseInterval | null;

  constructor(init: WorkflowInit = {}) {
    this.name = init.name ?? '';
    this.steps = init.steps ?? [];
    this.maxRewinds = init.maxRewinds ?? 0;
    this.uncountedRewinds = init.uncountedRewinds ?? null;
    this.lockInterval = init.lockInterval ?? null;
  }

  /** Go: HubAllowed — the `pf step hub` verbs step id may call (null for none or an unknown step). */
  hubAllowed(id: string): string[] | null {
    void id;
    throw new Error('unimplemented: Workflow.hubAllowed');
  }

  /** Go: HubAttrs — the attrs keys step id may write (null for none or an unknown step). */
  hubAttrs(id: string): string[] | null {
    void id;
    throw new Error('unimplemented: Workflow.hubAttrs');
  }

  /** Go: WrapAttrs — the wrap attrs step id's round must register before it hands off done. */
  wrapAttrs(id: string): string[] | null {
    void id;
    throw new Error('unimplemented: Workflow.wrapAttrs');
  }

  /** Go: ProtectedStop — whether step id declares `protected_stop: true`. */
  protectedStop(id: string): boolean {
    void id;
    throw new Error('unimplemented: Workflow.protectedStop');
  }

  /** Go: Waivable — a gate declaring `waivable: true`. */
  waivable(id: string): boolean {
    void id;
    throw new Error('unimplemented: Workflow.waivable');
  }

  /** Go: IsGate. */
  isGate(id: string): boolean {
    void id;
    throw new Error('unimplemented: Workflow.isGate');
  }

  /** Go: indexOf — the step's index, null when absent (Go's ok=false). */
  indexOf(stepID: string): number | null {
    void stepID;
    throw new Error('unimplemented: Workflow.indexOf');
  }

  /** Go: step — the step spec for id (null when absent); the live element, not a copy. */
  step(id: string): StepSpec | null {
    void id;
    throw new Error('unimplemented: Workflow.step');
  }

  /** Go: lastAgentStep — id is the last step not skipped. */
  lastAgentStep(id: string): boolean {
    void id;
    throw new Error('unimplemented: Workflow.lastAgentStep');
  }

  /** Go: skipped. */
  skipped(id: string): boolean {
    void id;
    throw new Error('unimplemented: Workflow.skipped');
  }

  /** Go: rewindOnly. */
  rewindOnly(id: string): boolean {
    void id;
    throw new Error('unimplemented: Workflow.rewindOnly');
  }

  /** Go: WithSkipped — a copy with the listed skippable steps marked skipped (this when none is marked). */
  withSkipped(ids: readonly string[] | null): Workflow {
    void ids;
    throw new Error('unimplemented: Workflow.withSkipped');
  }

  /** Go: FutureDispatchable (polyforge#270). */
  futureDispatchable(step: string, exec: capsule.Execution | null, skips: readonly string[] | null): boolean {
    void step, exec, skips;
    throw new Error('unimplemented: Workflow.futureDispatchable');
  }
}

/** Go: (*StepSpec).toolWindow (supervision.go:762) — the declared tool window in ms (0 = none). */
export function toolWindowMs(s: StepSpec | null): number {
  void s;
  throw new Error('unimplemented: toolWindowMs');
}

/** Go: ReadSkippedSteps — the claim-fixed skip set (null when absent or unreadable). */
export async function readSkippedSteps(capsuleDir: string): Promise<string[] | null> {
  void capsuleDir;
  throw new Error('unimplemented: readSkippedSteps');
}

/** Go: EffectiveSkips — the claim-fixed set UNION the overlay's skip switches (polyforge#25). */
export async function effectiveSkips(capsuleDir: string): Promise<string[] | null> {
  void capsuleDir;
  throw new Error('unimplemented: effectiveSkips');
}

/** Go: LoadWorkflow — the lane through the strict loader; a defective lane rejects with workflow.LoadError. */
export async function loadWorkflow(bundleDir: string): Promise<Workflow> {
  void bundleDir;
  throw new Error('unimplemented: loadWorkflow');
}

/** Go: LoadWorkflowGraph — the step graph even when a definition, skill or fragment is defective. */
export async function loadWorkflowGraph(bundleDir: string): Promise<Workflow> {
  void bundleDir;
  throw new Error('unimplemented: loadWorkflowGraph');
}

/** Go: workflowOf — a loaded lane mapped onto the execution graph. */
export function workflowOf(lane: workflow.Lane): Workflow {
  void lane;
  throw new Error('unimplemented: workflowOf');
}

// ---------------------------------------------------------------------------
// result.go, intent.go: the routed outcome of a hand-off.

/** Outcome is the routed outcome of a hand-off (result.go:18, intent.go:30). */
export type Outcome = 'completed' | 'gate_failed' | 'incomplete' | 'intent';
export const OutcomeCompleted: Outcome = 'completed';
export const OutcomeGateFailed: Outcome = 'gate_failed';
export const OutcomeIncomplete: Outcome = 'incomplete';
/** the routed outcome of a cancel or rewind hand-off citing the owner */
export const OutcomeIntent: Outcome = 'intent';

/** The step result the transitions route (K0 seams; Go: result.go:30). */
export type StepResult = driver.StepResult;
/** The owner's move a hand-off citing the owner carries (K0 seams; Go: intent.go:45). */
export type StepIntent = driver.StepIntent;

// The intent kinds (intent.go:33).
export const IntentCancel = 'cancel';
export const IntentWaive = 'waive';
export const IntentRetry = 'retry';
export const IntentRewind = 'rewind';

/** The attempt cause of a dispatch that handed off a rewind to itself on the owner's word. */
export const CauseIntentRetry = 'intent_retry';

// ---------------------------------------------------------------------------
// transition.go: the vocabulary.

// The workflow_status vocabulary (the driver's write-side aliases of capsule's).
export const StatusRunning = 'running';
export const StatusCompleted = 'completed';
export const StatusFailedGate = 'failed_gate';
/** the NON-terminal waiting-on-owner state */
export const StatusBlocked = 'blocked';

// Attempt causes of archived non-accepted attempts.
export const CauseGateFailRewind = 'gate_fail_rewind';
/** the audit-only attempt of a gate dispatch whose FAIL verdict rewound the workflow */
export const CauseGateFailVerdict = 'gate_fail_verdict';
export const CauseSupersededByRewind = 'superseded_by_rewind';
export const CauseInfraFailure = 'infra_failure';

/** Go: ErrStaleFence's text. */
export const ErrStaleFence = 'driver: stale spawn fence';

/**
 * A transition refused by the spawn fence: the request names a derivation that is no longer current (Go:
 * `fmt.Errorf("%w: …", ErrStaleFence, …)`; `errors.Is(err, ErrStaleFence)` is `isStaleFence(err)`).
 */
export class StaleFenceError extends Error {
  constructor(detail: string) {
    super(ErrStaleFence + ': ' + detail);
    this.name = 'StaleFenceError';
  }
}

/** Go: errors.Is(err, ErrStaleFence) — over the WrappedError and cause chain. */
export function isStaleFence(err: unknown): boolean {
  void err;
  throw new Error('unimplemented: isStaleFence');
}

/** TransitionKind is one execution-state mutation class. */
export type TransitionKind =
  | 'step_start'
  | 'step_result'
  | 'terminal'
  | 'init'
  | 'interrupted'
  | 'unblock'
  | 'step_failed'
  | 'claim_reentry'
  | 'blocked'
  | 'step_skipped'
  | 'lease_reentry'
  | 'lease_mark'
  | 'epic_resume';
export const TransStepStart: TransitionKind = 'step_start';
export const TransStepResult: TransitionKind = 'step_result';
export const TransTerminal: TransitionKind = 'terminal';
export const TransInit: TransitionKind = 'init';
export const TransInterrupted: TransitionKind = 'interrupted';
export const TransUnblock: TransitionKind = 'unblock';
export const TransStepFailed: TransitionKind = 'step_failed';
export const TransClaimReentry: TransitionKind = 'claim_reentry';
export const TransBlocked: TransitionKind = 'blocked';
export const TransStepSkipped: TransitionKind = 'step_skipped';
export const TransLeaseReentry: TransitionKind = 'lease_reentry';
export const TransLeaseMark: TransitionKind = 'lease_mark';
/** epicguard.go:44 — the plan pass's landing of the epic's resume marker */
export const TransEpicResume: TransitionKind = 'epic_resume';

/**
 * TransitionRequest is one submitted execution.json mutation (transition.go:143). spawnN is the fencing key: the
 * ordinal of the derivation the request belongs to (step_start carries the NEW one).
 */
export interface TransitionRequest {
  kind: TransitionKind;
  stepID?: string;
  /** step_result */
  result?: StepResult | null;
  /** step_start: the pinned candidate this dispatch runs under */
  model?: string;
  /** step_start: that candidate's thinking effort (polyforge#176) */
  effort?: string;
  /** step_start: the dispatch's full `<harness>:<model>[:effort]` candidate ("" = none in effect) */
  candidate?: string;
  /** terminal: the target workflow_status */
  status?: string;
  /** terminal/blocked/interrupted reason */
  reason?: string;
  /** step_start: the step's params at the dispatch's final values (recorded on the step_started event) */
  params?: ReadonlyMap<string, string> | null;
  /** step_failed: the failed dispatch (the decision fills its backoffMs, and may rewrite cause/detail) */
  failure?: StepFailure | null;
  /** step_result: the finished dispatch's wall time folded into the step's runtime */
  wallMs?: number;
  /** interrupted: book the interrupted dispatch's wall time toward T */
  bookWall?: boolean;
  /** interrupted: the capsule tree hash as of the archive ("" when hashing failed) */
  treeHash?: string;
  /** step_result: the owner message a hand-off citing the owner rests on */
  ownerMessage?: capsule.AskLine | null;
  /** epic_resume (and the intent rewind): the rewind the owner's word orders */
  ownerRewind?: capsule.OwnerRewindRequest | null;
  /** step_start: the task repos' HEADs as the dispatch starts (the round's start commits when it opens one) */
  startHeads?: ReadonlyMap<string, string> | null;
  /** lease_mark: the persisted re-entry step ("" clears) */
  leaseReentry?: string;
  spawnN?: number;
}

/** GateVerdict is one business gate FAIL judgment (transition.go:186). */
export interface GateVerdict {
  gateStepID: string;
  /** the on_fail rewind target ("" = no rewind edge: the workflow fails on the verdict) */
  targetStep: string;
  /** a FAIL handed off citing the owner's message: its rewind is the owner's, charged to no budget */
  perOwner: boolean;
  /** the FAIL's one-line hand-off reason (what `uncounted_rewinds` matches) */
  failReason: string;
}

/** AppliedEvent is a follow-up event of one transition (Go: appliedEvent). */
export interface AppliedEvent {
  kind: string;
  body: Record<string, unknown>;
}

/** AppliedInfo records what one apply actually did, for the event body (Go: appliedInfo). */
export interface AppliedInfo {
  /** the archived steps (null = Go's nil slice, which the events write as JSON null) */
  archived: string[] | null;
  target: string;
  resume: boolean;
  failure: FailureDecision | null;
  /** the failing dispatch's candidate, captured before the decision may advance Step.candidate */
  candidate: string;
  extra: AppliedEvent[];
}

/** newAppliedInfo answers Go's `&appliedInfo{}`. */
export function newAppliedInfo(): AppliedInfo {
  throw new Error('unimplemented: newAppliedInfo');
}

// ---------------------------------------------------------------------------
// supervision.go: the failure vocabulary and the death-cause table the step_failed write applies.

// Failure causes recorded on attempts (Attempt.failure_cause).
export const FailHarnessSilent = 'harness_silent';
export const FailModelError = 'model_error';
export const FailEndedWithoutResult = 'ended_without_result';
export const FailModelHung = 'model_hung';
export const FailToolHung = 'tool_hung';
export const FailStepTimeoutLongTask = 'step_timeout_long_task';
export const FailStepTimeoutSlowModel = 'step_timeout_slow_model';
export const FailRateLimited = 'rate_limited';
export const FailExitModel = 'exit_model_class';
export const FailUpstreamTransient = 'upstream_transient';
export const FailExitHost = 'exit_host_class';
export const FailExitOther = 'exit_other';
/** the audit-only interruption causes a driver relaunch or a station restart archives */
export const FailDriverRelaunch = 'driver_relaunch';
export const FailDaemonRestart = 'daemon_restart';

/** T = max(WallEstimateFactor x wall_minutes, the global step timeout). */
export const WallEstimateFactor = 3;
/** the third consecutive dispatch that ended without a hand-off blocks */
export const MaxEwrStreak = 3;
/** the second consecutive other-class exit blocks */
export const MaxOtherStreak = 2;
/** the second timeout since the last reset blocks */
export const MaxTimeouts = 2;
/** Config.maxStepFailures's default (0 = this) */
export const DefaultMaxStepFailures = MaxEwrStreak;
/** opens the blocked reason of a step whose model-class death found no candidate left */
export const NoUsableModelBlockPrefix = 'no usable model: ';
/** the transient backoff, ms: TransientBackoffBase doubling to TransientBackoffMax */
export const TransientBackoffBase = 1_000;
export const TransientBackoffMax = 3 * 60_000;
export const RateLimitBackoffBase = TransientBackoffBase;
export const RateLimitBackoffMax = TransientBackoffMax;

/** StepFailure is one failed dispatch handed to the step_failed transition (supervision.go:340). */
export interface StepFailure {
  cause?: string;
  detail?: string;
  exitCode?: number;
  /** which rule judged the failure's text: "builtin", "added", "fallback" or "" */
  classifiedBy?: string;
  /** the raw text the classification read */
  errorText?: string;
  /** the dispatch's wall time, added to the step's T */
  wallMs?: number;
  /** filled by the decision: the wait owed before the next dispatch, booked into T */
  backoffMs?: number;
  /** the capsule tree hash as of this death ("" when hashing failed) */
  treeHash?: string;
}

/** FailureDecision is the death-cause table's outcome for one failed dispatch (Go: failureDecision). */
export interface FailureDecision {
  cause: string;
  switch: boolean;
  /** switch wanted, candidate chain spent */
  exhausted: boolean;
  /** switch wanted, no candidate chain at all */
  noChain: boolean;
  from: string;
  to: string;
  block: boolean;
  blockReason: string;
  report: boolean;
  count: number;
  relaxToolMs: number;
  relaxWallMs: number;
  fresh: boolean;
  /** the wait the driver owes before the step's next dispatch, ms */
  backoffMs: number;
}

// ---------------------------------------------------------------------------
// handoff.go, relay.go: the field types DriverCore carries for D2d.

/** Go: cleanupParkFlavor (handoff.go:87) — the path a cleanup_failed park sits on. */
export type CleanupParkFlavor = 0 | 1 | 2 | 3;
/** no cleanup_failed park (the zero value) */
export const cleanupParkNone: CleanupParkFlavor = 0;
/** the dispatch handed off; the park keeps the hand-off for the resume to settle */
export const cleanupParkKeptHandoff: CleanupParkFlavor = 1;
/** the dispatch died or exited without a hand-off */
export const cleanupParkFailedDispatch: CleanupParkFlavor = 2;
/** the dispatch asked the owner; the ask stays open */
export const cleanupParkOpenAsk: CleanupParkFlavor = 3;

/** Go: relayTaken (relay.go:293) — how the harness took a relayed message. */
export interface RelayTaken {
  delivery: Delivery;
  dropped: boolean;
  err: Error | null;
}

/**
 * Go: relayRequest (relay.go:282) — one owner message handed to the live dispatch's wait loop. `taken` answers
 * once (Go: a chan of capacity 1); `confirmed` settles once the marker was observed and the delivered line is on
 * the record (Go: a chan closed).
 */
export interface RelayRequest {
  line: capsule.AskLine;
  taken: PromiseWithResolvers<RelayTaken>;
  confirmed: PromiseWithResolvers<void>;
}

// ---------------------------------------------------------------------------
// driver.go:224: the field table.

/** The WIInfo a running driver holds (Go's value struct: every field present, "" = unset). */
export type DriverWI = Required<driver.WIInfo>;

/**
 * DriverCore is the per-WI execution driver's state (Go: Driver, driver.go:224). One per work item; Run (D2c) is
 * the only loop. Every field is Go's, in Go's order; `mu` and `askWriteMu` are SerialLocks (held across I/O).
 */
export interface DriverCore {
  wi: DriverWI;
  workflow: Workflow;
  /** the loaded graph BEFORE the skip set is applied (never mutated) */
  lane: Workflow;
  /** the skip-set id list currently applied to workflow (recomputed by each plan pass) */
  skips: string[] | null;
  exec: capsule.Execution;
  execPath: string;
  /** the task repos the station materialized for the claim (capsule.json repos, read once) */
  claimRepos: string[] | null;
  /** serializes every transition (the single write entry) */
  mu: SerialLock;
  /** serializes asks.jsonl's read-check-append pairs of the relay and the automatic reply */
  askWriteMu: SerialLock;
  spawnN: number;
  /** execution.json exists on disk (loaded, or written by the init transition) */
  initialized: boolean;
  cfg: driver.Config;
  log: driver.EventLogger | null;
  /** the candidate map of the dispatch in flight (or about to start): composed at that dispatch */
  cands: Map<string, string[]> | null;
  /** the per-step param values of the dispatch in flight (null = the lane defaults) */
  params: Map<string, Map<string, string>> | null;
  /** a transition's persist failed: memory may be ahead of execution.json; every further transition answers it */
  failed: Error | null;
  /** the "state changed, re-plan" signal to a Run loop parked on an open question (coalescing) */
  wake: WakeUp;
  /** the wall time (ms) of finished dispatches not yet written into the step's cumulative runtime */
  unbooked: Map<string, number>;
  /** the question id step_waiting_human was last sent for */
  waitingAnnounced: string;
  /** the stamp of the ask the awaiting_owner event was last emitted for in this driver life */
  inputEventFor: string;
  /** the flavor of the cleanup_failed park the resume just unblocked (cleanupParkNone = none) */
  resumeCleanupPark: CleanupParkFlavor;
  /** the open ask of the current dispatch the driver last read from asks.jsonl (null = none) */
  parked: capsule.AskLine | null;
  /** owner messages to the live dispatch's wait loop (Go: an unbuffered chan; see interface.md on abandonment) */
  relay: Queue<RelayRequest>;
  liveStep: string;
  liveSpawn: number;
  messageResume: string;
  /** the landing-lock interval's held lease group (null = none) */
  leaseHold: driver.IntervalLease | null;
  leaseReentry: boolean;
  /** the interval's hold cycles this driver made (memory-only across a restart) */
  leaseHolds: number;
}

/** What newDriverCore needs; the rest of DriverCore starts at Go's zero value (as driver.go:381 New builds it). */
export interface DriverCoreInit {
  wi: driver.WIInfo;
  workflow: Workflow;
  /** default: workflow */
  lane?: Workflow;
  skips?: string[] | null;
  exec: capsule.Execution;
  execPath: string;
  spawnN?: number;
  initialized?: boolean;
  cfg: driver.Config;
  claimRepos?: string[] | null;
}

/**
 * newDriverCore builds the field table New (D2c) answers after its loads: log = cfg.log, fresh locks, wake and
 * relay, an empty unbooked map, everything else zero.
 */
export function newDriverCore(init: DriverCoreInit): DriverCore {
  void init, Queue, WakeUp;
  throw new Error('unimplemented: newDriverCore');
}

// ---------------------------------------------------------------------------
// The functions. Each is a Go method or function; `d` is the receiver. Owner lanes of the Go source files are in
// interface.md (D2a also owns the driver.go/supervision.go/handoff.go/landing.go/ask.go helpers listed there).

// transition.go

/** Go: (*Driver).transition — the SINGLE write entry: fence, apply, persist, emit, wake, commit fact. */
export async function transition(d: DriverCore, req: TransitionRequest): Promise<void> {
  void d, req;
  throw new Error('unimplemented: transition');
}

/** Go: applyLocked — dispatches req to its kind's apply (throws on a refusal). */
export function applyLocked(d: DriverCore, req: TransitionRequest, info: AppliedInfo): void {
  void d, req, info;
  throw new Error('unimplemented: applyLocked');
}

/** Go: rewindOnlySkipLocked — a rewind_only step no rewind has covered yet. */
export function rewindOnlySkipLocked(d: DriverCore, id: string): boolean {
  void d, id;
  throw new Error('unimplemented: rewindOnlySkipLocked');
}

/** Go: rewindResumeContext — the latest non-infra_failure archived attempt is a rewind target archive. */
export function rewindResumeContext(attempts: readonly capsule.Attempt[] | null | undefined): boolean {
  void attempts;
  throw new Error('unimplemented: rewindResumeContext');
}

/** Go: rewindResumes — a rewind into stepID re-enters it as a resume (every step but a gate). */
export function rewindResumes(d: DriverCore, stepID: string): boolean {
  void d, stepID;
  throw new Error('unimplemented: rewindResumes');
}

/** Go: clipRunes — s cut to max runes, the cut marked. */
export function clipRunes(s: string, max: number): string {
  void s, max;
  throw new Error('unimplemented: clipRunes');
}

/** Go: applyRewindRangeLocked — archives [from, to) and resets each to pending; the position moves to target. */
export function applyRewindRangeLocked(
  d: DriverCore,
  from: number,
  to: number,
  target: string,
  rewindGate: string,
  targetCause: string,
  klass: string,
  info: AppliedInfo,
): void {
  void d, from, to, target, rewindGate, targetCause, klass, info;
  throw new Error('unimplemented: applyRewindRangeLocked');
}

/** Go: addWallLocked — wall time into the step's cumulative runtime and the workflow aggregate. */
export function addWallLocked(d: DriverCore, st: capsule.Step, ms: number): void {
  void d, st, ms;
  throw new Error('unimplemented: addWallLocked');
}

/** Go: unsettledStepLocked — the current step when it runs in_progress on a dispatch that never settled. */
export function unsettledStepLocked(d: DriverCore): capsule.Step | null {
  void d;
  throw new Error('unimplemented: unsettledStepLocked');
}

/** Go: interruptedWallMs — the wall time from the dispatch's start (or a later archived interruption) to now. */
export function interruptedWallMs(st: capsule.Step, now: string): number {
  void st, now;
  throw new Error('unimplemented: interruptedWallMs');
}

/** Go: requireRunningStep — the step_failed precondition (throws when it fails). */
export function requireRunningStep(d: DriverCore, stepID: string): void {
  void d, stepID;
  throw new Error('unimplemented: requireRunningStep');
}

/** Go: emitLocked — the committed transition's events, in order. */
export async function emitLocked(d: DriverCore, req: TransitionRequest, info: AppliedInfo): Promise<void> {
  void d, req, info;
  throw new Error('unimplemented: emitLocked');
}

/** Go: cloneExec — a deep copy for snapshot readers (a JSON round trip through the Go descriptor). */
export function cloneExec(e: capsule.Execution): capsule.Execution {
  void e;
  throw new Error('unimplemented: cloneExec');
}

/** Go: countTowardTotal — the ledger records max_rewinds counts (the charged ones). */
export function countTowardTotal(rewinds: readonly capsule.RewindRecord[] | null | undefined): number {
  void rewinds;
  throw new Error('unimplemented: countTowardTotal');
}

/** Go: isTerminalStatus. */
export function isTerminalStatus(s: string | undefined): boolean {
  void s;
  throw new Error('unimplemented: isTerminalStatus');
}

/** Go: stepStatusOf — a step's status ("absent" for a missing record). */
export function stepStatusOf(st: capsule.Step | null | undefined): string {
  void st;
  throw new Error('unimplemented: stepStatusOf');
}

/** Go: nextAttemptSeq — one past the highest recorded attempt_seq. */
export function nextAttemptSeq(st: capsule.Step): number {
  void st;
  throw new Error('unimplemented: nextAttemptSeq');
}

/** Go: eventReason — the automatic rewind event's sanitized one-line reason (≤200 runes). */
export function eventReason(h: driver.StepcallHandoff | null): string {
  void h;
  throw new Error('unimplemented: eventReason');
}

/** Go: exec.Steps[id] — the step record (null when absent; own keys only). */
export function stepOf(exec: capsule.Execution, id: string): capsule.Step | null {
  void exec, id;
  throw new Error('unimplemented: stepOf');
}

/** Go: json.MarshalIndent(exec, "", "  ") — execution.json's bytes as the driver writes them. */
export function marshalExecution(exec: capsule.Execution): string {
  void exec;
  throw new Error('unimplemented: marshalExecution');
}

// intent.go, waive.go

/** Go: applyIntentLocked — a cancel, retry or rewind hand-off citing the owner. */
export function applyIntentLocked(
  d: DriverCore,
  stepID: string,
  st: capsule.Step,
  res: StepResult,
  msg: capsule.AskLine | null,
  info: AppliedInfo,
): void {
  void d, stepID, st, res, msg, info;
  throw new Error('unimplemented: applyIntentLocked');
}

/** Go: applyGateFailIntentLocked — the waive a gate's FAIL carries; false when it carries no intent. */
export function applyGateFailIntentLocked(
  d: DriverCore,
  gate: string,
  st: capsule.Step,
  out: Record<string, unknown>,
  res: StepResult,
  msg: capsule.AskLine | null,
  info: AppliedInfo,
): boolean {
  void d, gate, st, out, res, msg, info;
  throw new Error('unimplemented: applyGateFailIntentLocked');
}

/** marks the accepted attempt of a gate the owner's waiver accepted */
export const waivedAcceptDetail = "the owner waived the FAIL verdict's findings";

/** Go: applyWaiveLocked. */
export function applyWaiveLocked(
  d: DriverCore,
  gate: string,
  st: capsule.Step,
  out: Record<string, unknown>,
  replyAt: string,
  by: string,
  info: AppliedInfo,
): void {
  void d, gate, st, out, replyAt, by, info;
  throw new Error('unimplemented: applyWaiveLocked');
}

/** Go: stampAfter — a after b for two RFC3339Nano stamps (string order when one does not parse). */
export function stampAfter(a: string, b: string): boolean {
  void a, b;
  throw new Error('unimplemented: stampAfter');
}

// ownerrewind.go, uncountedrewind.go

export const EvOwnerRewind = 'owner_rewind';

/** Go: OwnerRewindTargets — every agent step before the current one (null for none). */
export function ownerRewindTargets(wf: Workflow | null, ex: capsule.Execution | null): string[] | null {
  void wf, ex;
  throw new Error('unimplemented: ownerRewindTargets');
}

/** Go: OwnerRewindCount. */
export function ownerRewindCount(rewinds: readonly capsule.RewindRecord[] | null | undefined): number {
  void rewinds;
  throw new Error('unimplemented: ownerRewindCount');
}

/** Go: MaxRewinds (0 for a null workflow). */
export function maxRewinds(wf: Workflow | null): number {
  void wf;
  throw new Error('unimplemented: maxRewinds');
}

/** Go: AgentRewindCount — the rewinds that count toward max_rewinds. */
export function agentRewindCount(rewinds: readonly capsule.RewindRecord[] | null | undefined): number {
  void rewinds;
  throw new Error('unimplemented: agentRewindCount');
}

/** Go: checkOwnerRewindLocked (throws why req may not rewind now). */
export function checkOwnerRewindLocked(d: DriverCore, req: capsule.OwnerRewindRequest): void {
  void d, req;
  throw new Error('unimplemented: checkOwnerRewindLocked');
}

/** Go: applyOwnerRewindLocked. */
export function applyOwnerRewindLocked(d: DriverCore, req: TransitionRequest, info: AppliedInfo): void {
  void d, req, info;
  throw new Error('unimplemented: applyOwnerRewindLocked');
}

/** Go: uncountedFail. */
export function uncountedFail(wf: Workflow | null, reason: string): boolean {
  void wf, reason;
  throw new Error('unimplemented: uncountedFail');
}

/** Go: UncountedRewindCount. */
export function uncountedRewindCount(rewinds: readonly capsule.RewindRecord[] | null | undefined): number {
  void rewinds;
  throw new Error('unimplemented: uncountedRewindCount');
}

/** Go: MaxUncountedRewinds. */
export function maxUncountedRewinds(wf: Workflow | null): number {
  void wf;
  throw new Error('unimplemented: maxUncountedRewinds');
}

/** Go: FailRewindBudgetSpent — why this gate FAIL may not rewind now ("" when it may). */
export function failRewindBudgetSpent(wf: Workflow | null, ex: capsule.Execution | null, reason: string): string {
  void wf, ex, reason;
  throw new Error('unimplemented: failRewindBudgetSpent');
}

/** Go: RewindBudgetSpent (handoff.go:587) — why max_rewinds is spent ("" when it is not). */
export function rewindBudgetSpent(wf: Workflow | null, ex: capsule.Execution | null): string {
  void wf, ex;
  throw new Error('unimplemented: rewindBudgetSpent');
}

// epicguard.go

export const EvEpicResume = 'epic_resume';

/** Go: epicChildrenPath. */
export function epicChildrenPath(capsuleDir: string): string {
  void capsuleDir;
  throw new Error('unimplemented: epicChildrenPath');
}

/** Go: epicResumePath. */
export function epicResumePath(capsuleDir: string): string {
  void capsuleDir;
  throw new Error('unimplemented: epicResumePath');
}

/** Go: readEpicChildren — the snapshot, null when absent; rejects when present but unreadable. */
export async function readEpicChildren(capsuleDir: string): Promise<capsule.EpicChildren | null> {
  void capsuleDir;
  throw new Error('unimplemented: readEpicChildren');
}

/** Go: epicChildrenBlocked — why the dispatch of stepID may not run over the epic's children ("" = it may). */
export async function epicChildrenBlocked(d: DriverCore, stepID: string): Promise<string> {
  void d, stepID;
  throw new Error('unimplemented: epicChildrenBlocked');
}

/** Go: epicChildName — the child's slug, else its id. */
export function epicChildName(c: capsule.EpicChild): string {
  void c;
  throw new Error('unimplemented: epicChildName');
}

/** Go: epicResumePending — the resume marker (null = none); rejects when present but torn or naming no step. */
export async function epicResumePending(d: DriverCore): Promise<capsule.EpicResume | null> {
  void d;
  throw new Error('unimplemented: epicResumePending');
}

/** Go: applyEpicResumeLocked. */
export function applyEpicResumeLocked(d: DriverCore, req: TransitionRequest, info: AppliedInfo): void {
  void d, req, info;
  throw new Error('unimplemented: applyEpicResumeLocked');
}

// candidates.go

/** Go's zero time.Time in nanoseconds since the Unix epoch (0001-01-01T00:00:00Z). */
export const GoZeroTimeNs = -62135596800n * 1_000_000_000n;

/** Go: IsModelClass. */
export function isModelClass(cause: string | undefined): boolean {
  void cause;
  throw new Error('unimplemented: isModelClass');
}

/** Go: neutralCause. */
export function neutralCause(c: string | undefined): boolean {
  void c;
  throw new Error('unimplemented: neutralCause');
}

/** Go: streakEra — the owner's last continue (ns; GoZeroTimeNs = none). */
export function streakEra(st: capsule.Step): bigint {
  void st;
  throw new Error('unimplemented: streakEra');
}

/** Go: beforeEra — the attempt started before the era (era in ns). */
export function beforeEra(a: capsule.Attempt, era: bigint): boolean {
  void a, era;
  throw new Error('unimplemented: beforeEra');
}

/** Go: pendingAdvance — the one advancement the newest non-neutral attempt still owes: [0|1, its cause]. */
export function pendingAdvance(attempts: readonly capsule.Attempt[] | null | undefined, anchor: string): [n: number, cause: string] {
  void attempts, anchor;
  throw new Error('unimplemented: pendingAdvance');
}

/** Go: CandidatePointer — the 0-based index of the step's effective model (-1 for an empty list). */
export function candidatePointer(anchor: string, attempts: readonly capsule.Attempt[] | null | undefined, candidates: readonly string[] | null): number {
  void anchor, attempts, candidates;
  throw new Error('unimplemented: candidatePointer');
}

// treehash.go, gitfacts.go

/** Go: treeHashFn — the test seam (production: capsuleTreeHash). */
export const treeHashSeams: { fn: (capsuleRoot: string) => Promise<string> } = {
  fn: (capsuleRoot) => capsuleTreeHash(capsuleRoot),
};

/** Go: capsuleTreeHash — hex SHA-256 over the task worktrees and artifacts/; rejects = "no hash". */
export async function capsuleTreeHash(capsuleRoot: string): Promise<string> {
  void capsuleRoot;
  throw new Error('unimplemented: capsuleTreeHash');
}

/** Go: nulSplit — a NUL-terminated listing's sorted, deduplicated paths. */
export function nulSplit(s: string): string[] {
  void s;
  throw new Error('unimplemented: nulSplit');
}

/** Go: taskRepoNames (taskrepo.Names). */
export async function taskRepoNames(reposDir: string): Promise<string[]> {
  void reposDir;
  throw new Error('unimplemented: taskRepoNames');
}

/** Go: repoGit (taskrepo.Git). */
export async function repoGit(dir: string, ...args: string[]): Promise<string> {
  void dir, args;
  throw new Error('unimplemented: repoGit');
}

// driver.go (the state machine's helpers; D2a owns them)

/** Go: (*Driver).now — cfg.now, else the real clock. */
export function now(d: DriverCore): Date {
  void d;
  throw new Error('unimplemented: now');
}

/** Go: (*Driver).stamp — now as RFC3339Nano UTC. */
export function stamp(d: DriverCore): string {
  void d;
  throw new Error('unimplemented: stamp');
}

/** Go: wakeLoopLocked — nudges a parked Run loop (coalescing). */
export function wakeLoopLocked(d: DriverCore): void {
  void d;
  throw new Error('unimplemented: wakeLoopLocked');
}

/** Go: rewindTargetCause. */
export function rewindTargetCause(cause: string | undefined): boolean {
  void cause;
  throw new Error('unimplemented: rewindTargetCause');
}

/** Go: rewindArchive. */
export function rewindArchive(cause: string | undefined): boolean {
  void cause;
  throw new Error('unimplemented: rewindArchive');
}

/** Go: rewindActivated — the step's own attempts carry a rewind archive. */
export function rewindActivated(st: capsule.Step | null): boolean {
  void st;
  throw new Error('unimplemented: rewindActivated');
}

/** Go: parseOutput — a routed result's output as a JSON object ({} when absent); throws when not an object. */
export function parseOutput(raw: GoRawJSON | null): Record<string, unknown> {
  void raw;
  throw new Error('unimplemented: parseOutput');
}

/** Go: verdictFor — the gate FAIL policy the transition applies. */
export function verdictFor(d: DriverCore, stepID: string, res: StepResult): GateVerdict {
  void d, stepID, res;
  throw new Error('unimplemented: verdictFor');
}

/** Go: capsuleIDFor. */
export function capsuleIDFor(wi: string): string {
  void wi;
  throw new Error('unimplemented: capsuleIDFor');
}

/** Go: skeletonExecution — a fresh execution: running, every step pending. */
export function skeletonExecution(wi: driver.WIInfo, wf: Workflow): capsule.Execution {
  void wi, wf;
  throw new Error('unimplemented: skeletonExecution');
}

/**
 * Go: loadExecution — execution.json, or the skeleton when the file is missing ([exec, existed]); rejects on a
 * torn file or a recorded step the workflow no longer has.
 */
export async function loadExecution(path: string, wi: driver.WIInfo, wf: Workflow): Promise<[exec: capsule.Execution, existed: boolean]> {
  void path, wi, wf;
  throw new Error('unimplemented: loadExecution');
}

/** Go: effectiveCandidates — the step's candidate list of the current dispatch (null = none in effect). */
export function effectiveCandidates(d: DriverCore, stepID: string): string[] | null {
  void d, stepID;
  throw new Error('unimplemented: effectiveCandidates');
}

// supervision.go (the death-cause table; D2a owns it)

/** Go: (*Driver).emit — one driver event, best effort (a failing log is a stderr line; never rejects). */
export async function emit(d: DriverCore, kind: string, body: Record<string, unknown>): Promise<void> {
  void d, kind, body;
  throw new Error('unimplemented: emit');
}

/** Go: transientCause. */
export function transientCause(cause: string | undefined): boolean {
  void cause;
  throw new Error('unimplemented: transientCause');
}

/** Go: timeoutCause. */
export function timeoutCause(cause: string | undefined): boolean {
  void cause;
  throw new Error('unimplemented: timeoutCause');
}

/** Go: auditOnly. */
export function auditOnly(a: capsule.Attempt): boolean {
  void a;
  throw new Error('unimplemented: auditOnly');
}

/** Go: otherCause. */
export function otherCause(cause: string | undefined): boolean {
  void cause;
  throw new Error('unimplemented: otherCause');
}

/** Go: classStreak — the trailing consecutive deaths in(cause) within one streak era (era in ns). */
export function classStreak(attempts: readonly capsule.Attempt[] | null | undefined, era: bigint, inClass: (cause: string) => boolean): number {
  void attempts, era, inClass;
  throw new Error('unimplemented: classStreak');
}

/** Go: transientBackoff — the wait (ms) before the (streak+1)-th consecutive transient re-dispatch. */
export function transientBackoff(streak: number): number {
  void streak;
  throw new Error('unimplemented: transientBackoff');
}

/** Go: transientStreak. */
export function transientStreak(attempts: readonly capsule.Attempt[] | null | undefined): number {
  void attempts;
  throw new Error('unimplemented: transientStreak');
}

/** Go: decidedBackoff — the wait (ms) a death of cause owes, given the attempts before it. */
export function decidedBackoff(prior: readonly capsule.Attempt[] | null | undefined, cause: string | undefined): number {
  void prior, cause;
  throw new Error('unimplemented: decidedBackoff');
}

/** Go: RetryOwed — [the still-owed part of a decided backoff in ms (0 = none), the death cause that owes it]. */
export function retryOwed(exec: capsule.Execution | null, now: Date): [waitMs: number, cause: string] {
  void exec, now;
  throw new Error('unimplemented: retryOwed');
}

/** Go: rateLimitBackoff. */
export function rateLimitBackoff(streak: number): number {
  void streak;
  throw new Error('unimplemented: rateLimitBackoff');
}

/** Go: (*Driver).stepBases — [tool, wall] bases of one step, ms. */
export function stepBases(d: DriverCore, stepID: string): [toolMs: number, wallMs: number] {
  void d, stepID;
  throw new Error('unimplemented: stepBases');
}

/** Go: (*Driver).limits — the current global supervision defaults, filled. */
export function limits(d: DriverCore): FilledDefaults {
  void d;
  throw new Error('unimplemented: limits');
}

/** Go: stepTimeoutFloor — the step's own part of T, ms. */
export function stepTimeoutFloor(spec: StepSpec | null): number {
  void spec;
  throw new Error('unimplemented: stepTimeoutFloor');
}

/** Go: (*Driver).maxStepFailures. */
export function maxStepFailures(d: DriverCore): number {
  void d;
  throw new Error('unimplemented: maxStepFailures');
}

/** Go: failureDecision.disposition. */
export function disposition(dec: FailureDecision): string {
  void dec;
  throw new Error('unimplemented: disposition');
}

/** Go: decideFailureLocked — the death-cause table over the step's current state. */
export function decideFailureLocked(d: DriverCore, stepID: string, st: capsule.Step, f: StepFailure): FailureDecision {
  void d, stepID, st, f;
  throw new Error('unimplemented: decideFailureLocked');
}

/** Go: doubledMs — a relaxed bound after one more relaxation, ms. */
export function doubledMs(baseMs: number, relaxedMs: number): number {
  void baseMs, relaxedMs;
  throw new Error('unimplemented: doubledMs');
}

/** Go: applyStepFailedLocked — one failed dispatch and its death-cause disposal. */
export function applyStepFailedLocked(d: DriverCore, req: TransitionRequest, info: AppliedInfo): void {
  void d, req, info;
  throw new Error('unimplemented: applyStepFailedLocked');
}

// handoff.go, landing.go, ask.go (the state machine's helpers; D2a owns them)

/** opens the blocked reason of a step's own `blocked` hand-off */
export const stepBlockedPrefix = 'step blocked: ';
/** separates a step park's reason from its evidence */
export const stepBlockedEvidence = ' — evidence: ';

/** Go: StepBlockedReason — the blocked reason of a step's incomplete hand-off. */
export function stepBlockedReason(step: string, blocker: Record<string, unknown> | null): string {
  void step, blocker;
  throw new Error('unimplemented: stepBlockedReason');
}

/** Go: (*Driver).leaseInterval — the lane's landing interval as step indexes (null = none). */
export function leaseInterval(d: DriverCore): [enter: number, exit: number] | null {
  void d;
  throw new Error('unimplemented: leaseInterval');
}

/** Go: parkedAskLocked — st (the current step) is parked on the open ask the last refresh read. */
export function parkedAskLocked(d: DriverCore, st: capsule.Step): boolean {
  void d, st;
  throw new Error('unimplemented: parkedAskLocked');
}
