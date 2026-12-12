// transition.ts — Go: internal/polyforge/driver/transition.go (polyforge#286 dev.29 D2a). The SINGLE write entry
// point for every execution.json mutation (tmp + fsync + rename, plus a parent-directory fsync). Every state
// change rides transition(d, req):
//
//   1. serialize (d.mu)
//   2. fence (the spawn counter must match; step_start carries the NEW derivation's ordinal, every other kind
//      the current one)
//   3. validate + apply to the in-memory execution state
//   4. marshal + persist atomically
//   5. emit the events (news, never state)
//
// Every apply validates before it mutates, so a refused request leaves memory and file untouched. A failed
// persist leaves memory ahead of (or unknown against) the file: the driver then fails — every further transition
// is refused and Run returns the error — and the restart reloads execution.json, the one authority. Nothing is
// rolled back in memory. Event emission is best effort: once the rename lands the transition is committed.

import * as capsule from '../../../../execution/src/capsule/index.ts';
import * as gostd from '@polyforge/pf-core/gostd';
import * as secretpat from '@polyforge/kernel';
import { writeAsync, asError, WrappedError } from '@polyforge/kernel';
import { GoRawJSON } from '../../../../kernel/src/index.ts';
import { decode, go, marshal, marshalIndent } from '../../../../contract/index.ts';
import type { driver } from '../../seams/index.ts';
import type { ExecCommitted } from '../../../../session/src/supervise/index.ts';
import { StatusFixup } from '../../stepcall/handoff.ts';
import { setStep, stepOf, type DriverCore } from './core.ts';
import { parseOutput, rewindActivated, rewindTargetCause, stamp, verdictFor, capsuleIDFor } from './driver.ts';
import { pendingAdvance } from './candidates.ts';
import { applyEpicResumeLocked } from './epicguard.ts';
import { applyReplanLocked } from './specguard.ts';
import { reworkExhaustedReason, stepBlockedReason } from './handoff.ts';
import { applyGateFailIntentLocked, applyIntentLocked } from './intent.ts';
import { leaseInterval } from './landing.ts';
import { failRewindBudgetSpent, uncountedFail } from './uncountedrewind.ts';
import { OutcomeCompleted, OutcomeGateFailed, OutcomeIncomplete, OutcomeIntent, type StepResult } from './result.ts';
import {
  applyStepFailedLocked,
  disposition,
  emit,
  FailDaemonRestart,
  FailDriverRelaunch,
  ModelWaitEvent,
  modelWaitBody,
  type FailureDecision,
  type StepFailure,
} from './supervision.ts';

// The workflow_status vocabulary (the driver's write-side aliases of capsule's).
export const StatusRunning = capsule.WorkflowStatusRunning;
export const StatusCompleted = capsule.WorkflowStatusCompleted;
export const StatusFailedGate = capsule.WorkflowStatusFailedGate;
/** the NON-terminal waiting-on-owner state: current_step frozen; the owner resumes, rewinds or terminates */
export const StatusBlocked = capsule.WorkflowStatusBlocked;

// Attempt causes of archived non-accepted attempts (01 §6.3b).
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

/** Go: errors.Is(err, ErrStaleFence) — over the WrappedError chain. */
export function isStaleFence(err: unknown): boolean {
  return asError(err, StaleFenceError) !== null;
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
  | 'epic_resume'
  | 'replan';
export const TransStepStart: TransitionKind = 'step_start';
export const TransStepResult: TransitionKind = 'step_result';
export const TransTerminal: TransitionKind = 'terminal';
/** the first execution.json (the single-write rule makes it a transition) */
export const TransInit: TransitionKind = 'init';
/** the recovery path's write: ONE audit-only infra_failure attempt for the derivation that died */
export const TransInterrupted: TransitionKind = 'interrupted';
/** the §6.4 owner resume verdict for a blocked workflow (consumes no derivation ordinal) */
export const TransUnblock: TransitionKind = 'unblock';
/** the supervision write: ONE failed dispatch and its death-cause disposal */
export const TransStepFailed: TransitionKind = 'step_failed';
/** a claim's re-entry of an in_progress step whose dispatch never settled (re-stamps step_started_at) */
export const TransClaimReentry: TransitionKind = 'claim_reentry';
/** parks the workflow blocked on the driver's own authority before a dispatch */
export const TransBlocked: TransitionKind = 'blocked';
/** records a step the workflow skips as skipped instead of dispatching it */
export const TransStepSkipped: TransitionKind = 'step_skipped';
/** lands a landing-lock release as a rewind to the interval's enter step (charged to nothing) */
export const TransLeaseReentry: TransitionKind = 'lease_reentry';
/** writes or clears the persisted landing-lock re-entry intent */
export const TransLeaseMark: TransitionKind = 'lease_mark';
/** epicguard.go:44 — the plan pass's landing of the epic's resume marker */
export const TransEpicResume: TransitionKind = 'epic_resume';
/** sends the workflow back to its first step and blocks it there for a new plan (the work item goes to draft) */
export const TransReplan: TransitionKind = 'replan';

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
  return { archived: null, target: '', resume: false, failure: null, candidate: '', extra: [] };
}

/**
 * Go: (*Driver).transition — the SINGLE entry point for all execution.json mutations: the fence check runs before
 * anything else; a refused apply leaves the live copy as it was (dev.30 D2a: Go kept what an apply had changed
 * before it refused — an intent write's cleared dispatch and booked wall — and the next write persisted it); a
 * persist failure fails the driver (d.failed) instead of restoring memory; the spawn counter advances only WITH the
 * durable step_start write.
 */
export async function transition(d: DriverCore, req: TransitionRequest): Promise<void> {
  await d.mu.run(async () => {
    const spawnN = req.spawnN ?? 0;
    let want = d.spawnN;
    if (req.kind === TransStepStart) want++; // the start write carries the NEW derivation's ordinal
    if (spawnN !== want) {
      throw new StaleFenceError(`${req.kind} carries spawn ${spawnN}, current derivation is ${d.spawnN}`);
    }
    if (d.failed !== null) throw d.failed;

    const info = newAppliedInfo();
    const before = cloneExec(d.exec);
    try {
      applyLocked(d, req, info);
    } catch (e) {
      d.exec = before;
      throw e;
    }
    d.exec.version = Number(d.exec.version ?? 0) + 1;
    d.exec.updated_at = stamp(d);

    let persistErr: unknown = null;
    try {
      const blob = marshalExecution(d.exec);
      await writeAsync(d.execPath, Buffer.from(blob, 'utf8'), 0o644);
    } catch (e) {
      persistErr = e;
    }
    if (persistErr !== null) {
      d.failed = new WrappedError(
        'driver: execution.json persist failed; the driver stops and the restart recovers from disk: ',
        persistErr,
      );
      throw d.failed;
    }
    d.initialized = true;
    if (req.kind === TransStepStart) d.spawnN = spawnN;
    await emitLocked(d, req, info);
    if (d.cfg.link) {
      // the commit boundary: the supervisor pushes the capsule on this notice (it does not poll execution.json)
      const f: ExecCommitted = { kind: 'exec_committed', version: Number(d.exec.version), step: d.exec.current_step ?? '' };
      d.cfg.link.fact(f);
    }
  });
}

/** Go: applyLocked — dispatches req to its kind's apply (throws on a refusal). */
export function applyLocked(d: DriverCore, req: TransitionRequest, info: AppliedInfo): void {
  switch (req.kind) {
    case TransInit:
      return applyInitLocked(d);
    case TransStepStart:
      return applyStepStartLocked(d, req, info);
    case TransUnblock:
      return applyUnblockLocked(d);
    case TransStepResult:
      return applyStepResultLocked(d, req, info);
    case TransTerminal:
      return applyTerminalLocked(d, req);
    case TransInterrupted:
      return applyInterruptedLocked(d, req);
    case TransClaimReentry:
      return applyClaimReentryLocked(d);
    case TransStepFailed:
      return applyStepFailedLocked(d, req, info);
    case TransStepSkipped:
      return applyStepSkippedLocked(d, req);
    case TransEpicResume:
      return applyEpicResumeLocked(d, req, info);
    case TransReplan:
      return applyReplanLocked(d, req, info);
    case TransLeaseReentry:
      return applyLeaseReentryLocked(d, req, info);
    case TransLeaseMark:
      d.exec.lease_reentry = req.leaseReentry ?? '';
      return;
    case TransBlocked:
      if (isTerminalStatus(d.exec.workflow_status)) throw new Error(`driver: workflow is terminal (${d.exec.workflow_status ?? ''})`);
      d.exec.workflow_status = StatusBlocked;
      d.exec.blocked_reason = req.reason ?? '';
      // The block names the dispatch that could not be assembled, so the position, the panels and the unblock's
      // Supervision reset all act on that step — never on the previous completed one (C5).
      if ((req.stepID ?? '') !== '') d.exec.current_step = req.stepID;
      return;
    default:
      throw new Error(`driver: unknown transition kind ${gostd.goQuote(req.kind)}`);
  }
}

/**
 * Go: applyStepSkippedLocked — records a pending step the workflow skips as skipped under a running workflow: a
 * step the project switches off, or a rewind_only step no rewind has covered yet.
 */
function applyStepSkippedLocked(d: DriverCore, req: TransitionRequest): void {
  const id = req.stepID ?? '';
  if (!d.workflow.skipped(id) && !rewindOnlySkipLocked(d, id)) {
    throw new Error(`driver: step ${gostd.goQuote(id)} is not skipped by the workflow`);
  }
  if (d.exec.workflow_status !== StatusRunning) {
    throw new Error(`driver: a step is skipped under a running workflow, not ${d.exec.workflow_status ?? ''}`);
  }
  let st = stepOf(d.exec, id);
  if (st === null) {
    st = {};
    setStep(d.exec, id, st);
  }
  if (st.status !== capsule.StepPending && (st.status ?? '') !== '') {
    throw new Error(`driver: step ${gostd.goQuote(id)} is ${st.status}; only a pending step is skipped`);
  }
  st.status = capsule.StepSkipped;
}

/** Go: rewindOnlySkipLocked — a rewind_only step no rewind has covered yet (the first-round skip). */
export function rewindOnlySkipLocked(d: DriverCore, id: string): boolean {
  if (!d.workflow.rewindOnly(id)) return false;
  return !rewindActivated(stepOf(d.exec, id));
}

/** Go: applyInitLocked — the first execution.json: identity, running, the ensured step records, no position. */
function applyInitLocked(d: DriverCore): void {
  if (d.initialized) throw new Error(`driver: execution.json already initialized (version ${Number(d.exec.version ?? 0)})`);
  d.exec.capsule_id = capsuleIDFor(d.wi.id);
  d.exec.work_item_id = d.wi.id;
  d.exec.workflow_status = StatusRunning;
  d.exec.current_step = '';
}

/**
 * Go: applyStepStartLocked — flips one step to in_progress and moves the position onto it. A PENDING step is a
 * fresh entry (first dispatch or rewind re-entry: a new round and budget window); an IN_PROGRESS step is a resume
 * re-dispatch. From blocked only the current step may resume (the owner's unblock).
 */
function applyStepStartLocked(d: DriverCore, req: TransitionRequest, info: AppliedInfo): void {
  const id = req.stepID ?? '';
  if (d.workflow.indexOf(id) === null) throw new Error(`driver: step ${gostd.goQuote(id)} is not in the workflow`);
  if (isTerminalStatus(d.exec.workflow_status)) {
    throw new Error(`driver: workflow is terminal (${d.exec.workflow_status ?? ''}); step starts are frozen`);
  }
  if (d.exec.workflow_status === StatusBlocked && id !== (d.exec.current_step ?? '')) {
    throw new Error(
      `driver: workflow is blocked; only the current step ${gostd.goQuote(d.exec.current_step ?? '')} may resume (rewind or terminate otherwise)`,
    );
  }
  let st = stepOf(d.exec, id);
  if (st === null) {
    st = {};
    setStep(d.exec, id, st);
  }
  if (st.status === capsule.StepPending || (st.status ?? '') === '') {
    st.budget_consumed = {}; // the rewind archived the prior window
    st.round = Number(st.round ?? 0) + 1; // the round every dispatch until the next reset carries (PF_ROUND)
    st.status = capsule.StepInProgress;
    if (rewindResumes(d, id) && rewindResumeContext(st.attempts)) info.resume = true;
  } else if (st.status === capsule.StepInProgress) {
    info.resume = true;
  } else {
    throw new Error(`driver: step ${gostd.goQuote(id)} is ${st.status}; only pending or in_progress steps start`);
  }
  if (st.supervision) st.supervision.next_dispatch = '';
  const candidate = req.candidate ?? '';
  if ((st.candidate ?? '') !== '' && candidate !== '' && st.candidate !== candidate) {
    let cause = 'config_changed';
    const [n, c] = pendingAdvance(st.attempts, st.candidate!);
    if (n > 0) cause = c;
    info.extra.push({ kind: 'candidate_switched', body: { step: id, from: st.candidate, to: candidate, cause } });
  }
  st.candidate = candidate;
  st.dispatch = req.spawnN ?? 0;
  st.step_started_at = stamp(d); // refreshes on every re-entry
  if (req.startHeads && (!st.start_heads || Number(st.start_heads.round ?? 0) !== Number(st.round ?? 0))) {
    st.start_heads = { round: Number(st.round ?? 0), heads: Object.fromEntries(req.startHeads) };
  }
  d.exec.workflow_status = StatusRunning;
  d.exec.current_step = id;
}

/**
 * Go: applyUnblockLocked — the §6.4 owner resume verdict: only a blocked workflow accepts it, the position stays
 * frozen, no derivation ordinal is consumed; the step's failure ledger resets and a new streak era opens.
 */
function applyUnblockLocked(d: DriverCore): void {
  if (d.exec.workflow_status !== StatusBlocked) {
    throw new Error(
      `driver: resume is the owner's blocked-step verdict; workflow is ${gostd.goQuote(d.exec.workflow_status ?? '')}`,
    );
  }
  d.exec.workflow_status = StatusRunning;
  d.exec.blocked_reason = '';
  d.exec.cancel_requested = null;
  const st = stepOf(d.exec, d.exec.current_step ?? '');
  if (st !== null) {
    st.supervision ??= {};
    const sup = st.supervision;
    sup.resumed_at = stamp(d);
    sup.failure_count = 0;
    sup.long_task_timeouts = 0;
    sup.slow_model_timeouts = 0;
    sup.model_waits = 0;
    sup.model_wait_until = '';
    sup.next_dispatch = '';
  }
}

/**
 * Go: applyStepResultLocked — lands one accepted hand-off of the current step and applies its outcome: completed
 * (the only accept path), gate_failed (rewind, terminal, or the owner's waive in the same write), incomplete
 * (blocked, position frozen), intent (the owner's cancel, retry or rewind).
 */
function applyStepResultLocked(d: DriverCore, req: TransitionRequest, info: AppliedInfo): void {
  const res = req.result ?? null;
  if (res === null) throw new Error('driver: step_result without a result');
  // Go passes req by value: filling its step id here never reaches the caller's request (nor emitLocked's).
  const id = (req.stepID ?? '') === '' ? res.stepID : req.stepID!;
  if (id === '') throw new Error('driver: step_result without a step id');
  if (res.stepID !== '' && res.stepID !== id) {
    throw new Error(`driver: result names step ${gostd.goQuote(res.stepID)}, request says ${gostd.goQuote(id)}`);
  }
  if (res.spawnN !== (req.spawnN ?? 0)) {
    throw new StaleFenceError(`result spawn ${res.spawnN}, request spawn ${req.spawnN ?? 0}`);
  }
  if (res.wiID !== '' && res.wiID !== d.wi.id) {
    throw new Error(`driver: result names work item ${gostd.goQuote(res.wiID)}, this driver drives ${gostd.goQuote(d.wi.id)}`);
  }
  switch (res.outcome) {
    case OutcomeCompleted:
    case OutcomeGateFailed:
    case OutcomeIncomplete:
    case OutcomeIntent:
      break;
    default:
      throw new Error(`driver: unknown outcome ${gostd.goQuote(res.outcome)}`);
  }
  if (isTerminalStatus(d.exec.workflow_status)) {
    throw new Error(`driver: workflow is terminal (${d.exec.workflow_status ?? ''}); results are frozen`);
  }
  if (d.exec.workflow_status === StatusBlocked) {
    throw new Error('driver: workflow is blocked; a result now is stale (resume, rewind or terminate first)');
  }
  if (id !== (d.exec.current_step ?? '')) {
    throw new Error(
      `driver: result for step ${gostd.goQuote(id)} but the current step is ${gostd.goQuote(d.exec.current_step ?? '')}`,
    );
  }
  const st = stepOf(d.exec, id);
  if (st === null) throw new Error(`driver: result for unknown step ${gostd.goQuote(id)}`);
  if (st.status !== capsule.StepInProgress) {
    throw new Error(`driver: step ${gostd.goQuote(id)} is ${st.status ?? ''}; only an in_progress step accepts results`);
  }
  // Everything that can refuse the result is judged before the first mutation.
  let out: Record<string, unknown> = {};
  let verdict: GateVerdict | null = null;
  if (res.outcome === OutcomeGateFailed) {
    out = parseOutput(res.output);
    verdict = verdictFor(d, id, res);
    const fr = out['fail_reason'];
    verdict.failReason = typeof fr === 'string' ? fr : '';
  }

  st.dispatch = 0;
  if ((req.wallMs ?? 0) > 0) addWallLocked(d, st, req.wallMs!);

  switch (res.outcome) {
    case OutcomeCompleted:
      st.status = capsule.StepDone;
      st.attempts = [
        ...(st.attempts ?? []),
        { cause: 'accepted', attempt_seq: nextAttemptSeq(st), started_at: st.step_started_at ?? '', archived_at: stamp(d) },
      ];
      applyFixupFollowerLocked(d, id, res, info);
      return;
    case OutcomeGateFailed: {
      const handled = applyGateFailIntentLocked(d, id, st, out, res, req.ownerMessage ?? null, info);
      if (!handled) applyGateFailLocked(d, id, verdict!, out, info);
      return;
    }
    case OutcomeIncomplete:
      d.exec.workflow_status = StatusBlocked;
      d.exec.blocked_reason = stepBlockedReason(id, res.blocker);
      return;
    case OutcomeIntent:
      applyIntentLocked(d, id, st, res, req.ownerMessage ?? null, info);
      return;
  }
}

/**
 * applyFixupFollowerLocked settles the fixup_only step right after a step that passed, in the pass's own write: a
 * fixup hand-off leaves it pending (from an earlier round's done or skipped too) so the next selection runs it, any
 * other pass records it skipped. Deciding here, not at selection, keeps a restart between the two from guessing.
 */
function applyFixupFollowerLocked(d: DriverCore, id: string, res: StepResult, info: AppliedInfo): void {
  const f = d.workflow.fixupFollower(id);
  if (f === null) return;
  let fst = stepOf(d.exec, f.id);
  if (fst === null) {
    fst = {};
    setStep(d.exec, f.id, fst);
  }
  if ((res.handoff?.status ?? '') === StatusFixup) {
    fst.status = capsule.StepPending;
    return;
  }
  fst.status = capsule.StepSkipped;
  info.extra.push({ kind: 'step_skipped', body: { spawn_n: d.spawnN, step: f.id } });
}

/**
 * Go: applyGateFailLocked — one gate FAIL policy: a gate without on_fail ends the workflow failed_gate; a gate with
 * on_fail archives every step in [target, gate) and resets each to pending, moving the position back to target.
 * The gate itself stays in_progress (its round advances). The rewind is charged to max_rewinds unless it cites
 * the owner (--per-owner) or its reason falls in the lane-declared uncounted class.
 */
function applyGateFailLocked(d: DriverCore, gate: string, v: GateVerdict, out: Record<string, unknown>, info: AppliedInfo): void {
  const target = v.targetStep;
  if (target === '') {
    d.exec.workflow_status = StatusFailedGate;
    return;
  }
  const tIdx = d.workflow.indexOf(target) ?? -1;
  const gIdx = d.workflow.indexOf(gate) ?? -1;
  let klass = capsule.RewindCharged;
  if (v.perOwner) klass = capsule.RewindOwner;
  else if (uncountedFail(d.workflow, v.failReason)) klass = capsule.RewindUncounted;
  // A FAIL on a spent budget still rewinds, so the resume reworks from the target instead of judging the same
  // tree again; the park lands in this same write, so a crash can never leave the rewind without it.
  const spent = klass === capsule.RewindOwner ? '' : failRewindBudgetSpent(d.workflow, d.exec, v.failReason);
  applyRewindRangeLocked(d, tIdx, gIdx, target, gate, CauseGateFailRewind, klass, info);
  closeGateRoundLocked(d, gate, out, 'FAIL verdict rewound the workflow to ' + target);
  if (spent !== '') {
    d.exec.workflow_status = StatusBlocked;
    d.exec.blocked_reason = reworkExhaustedReason(gate, target, spent, v.failReason);
  }
}

/**
 * Go: closeGateRoundLocked — closes the human round a gate's FAIL verdict judged, on the gate itself: the
 * dispatch is archived (gate_fail_verdict, the verdict output and its budget window), its round advances, its
 * re-entry starts a new conversation in a fresh failure and budget window.
 */
export function closeGateRoundLocked(d: DriverCore, gate: string, out: Record<string, unknown>, detail: string): void {
  const gst = stepOf(d.exec, gate);
  if (gst === null) return;
  const consumed: capsule.Budget = { ...(gst.budget_consumed ?? {}) };
  gst.attempts = [
    ...(gst.attempts ?? []),
    {
      cause: CauseGateFailVerdict,
      attempt_seq: nextAttemptSeq(gst),
      started_at: gst.step_started_at ?? '',
      archived_at: stamp(d),
      result: marshalRaw(out),
      detail,
      consumed_budget: consumed,
    },
  ];
  gst.round = Number(gst.round ?? 0) + 1;
  gst.supervision ??= {};
  gst.supervision.next_dispatch = capsule.NextDispatchFresh;
  gst.supervision.failure_count = 0;
  gst.supervision.long_task_timeouts = 0;
  gst.supervision.slow_model_timeouts = 0;
  gst.budget_consumed = {};
}

/** Go: `raw, _ := json.Marshal(out)` as the RawMessage an attempt's result keeps. */
function marshalRaw(out: Record<string, unknown>): GoRawJSON {
  return new GoRawJSON(marshal(go.map(go.any), out));
}

/**
 * Go: rewindResumeContext — the step's latest non-infra_failure archived attempt is a rewind target archive: its
 * next dispatch is the rewind re-entry and resumes the previous round's conversation.
 */
export function rewindResumeContext(attempts: readonly capsule.Attempt[] | null | undefined): boolean {
  const list = attempts ?? [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]!.cause === CauseInfraFailure) continue;
    return rewindTargetCause(list[i]!.cause);
  }
  return false;
}

/** Go: rewindResumes — a rewind into stepID re-enters it as a resume: every step but a gate. */
export function rewindResumes(d: DriverCore, stepID: string): boolean {
  const spec = d.workflow.step(stepID);
  return spec !== null && spec.gate !== true;
}

/** Go: clipRunes — s cut to max runes (code points), marking the cut. */
export function clipRunes(s: string, max: number): string {
  const rs = [...s];
  if (rs.length > max) return rs.slice(0, max).join('') + "… (truncated; the full output is in the step's archived attempt)";
  return s;
}

/**
 * Go: applyRewindRangeLocked — archives every step in [from, to) and resets it to pending, then moves the position
 * to the target: the target (index from) archived with targetCause, every later step superseded_by_rewind.
 * klass is the record's accounting class (charged, owner, uncounted, landing).
 */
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
  for (let i = from; i < to; i++) {
    const sid = d.workflow.steps[i]!.id;
    const st = stepOf(d.exec, sid);
    if (st === null) {
      setStep(d.exec, sid, { status: capsule.StepPending });
      continue;
    }
    const consumed: capsule.Budget = { ...(st.budget_consumed ?? {}) };
    st.attempts = [
      ...(st.attempts ?? []),
      {
        cause: i === from ? targetCause : CauseSupersededByRewind,
        attempt_seq: nextAttemptSeq(st),
        started_at: st.step_started_at ?? '',
        archived_at: stamp(d),
        rewind_gate: rewindGate,
        consumed_budget: consumed,
      },
    ];
    st.status = capsule.StepPending;
    // the era reset: the pointer returns to the live list head; a rewound target that resumes keeps its candidate
    if (i !== from || !rewindResumes(d, sid)) st.candidate = '';
    st.supervision = null;
    (info.archived ??= []).push(sid);
  }
  const stats = (d.exec.rewind_stats ??= {});
  stats.count = Number(stats.count ?? 0) + 1;
  stats.rewinds = [...(stats.rewinds ?? []), { gate: rewindGate, to_step: target, class: klass }];
  d.exec.current_step = target;
  info.target = target;
}

/**
 * Go: applyLeaseReentryLocked — rewinds the landing interval from its enter step through the current one: a
 * released lock re-enters at the declared enter, its records charged to nothing.
 */
function applyLeaseReentryLocked(d: DriverCore, req: TransitionRequest, info: AppliedInfo): void {
  const iv = leaseInterval(d);
  if (iv === null) throw new Error('driver: the lane declares no lease_interval interval');
  const [enter, exit] = iv;
  const cur = d.workflow.indexOf(req.stepID ?? '');
  if (cur === null || cur < enter || cur > exit) {
    throw new Error(`driver: step ${gostd.goQuote(req.stepID ?? '')} is outside the landing-lock interval`);
  }
  applyRewindRangeLocked(d, enter, cur + 1, d.workflow.steps[enter]!.id, 'lock_interval', CauseGateFailRewind, capsule.RewindLockCycle, info);
  d.exec.lease_reentry = '';
}

/**
 * Go: applyTerminalLocked — a terminal workflow_status. completed is reserved for the all-done path (every step
 * done or skipped); failed_gate carries the gate policy's verdict.
 */
function applyTerminalLocked(d: DriverCore, req: TransitionRequest): void {
  const status = req.status ?? '';
  if (status !== StatusCompleted && status !== StatusFailedGate) {
    throw new Error(`driver: ${gostd.goQuote(status)} is not a terminal workflow_status`);
  }
  if (isTerminalStatus(d.exec.workflow_status)) {
    throw new Error(`driver: workflow is already terminal (${d.exec.workflow_status ?? ''})`);
  }
  if (status === StatusCompleted) {
    for (const spec of d.workflow.steps) {
      const st = stepOf(d.exec, spec.id);
      if (st === null || (st.status !== capsule.StepDone && st.status !== capsule.StepSkipped)) {
        throw new Error(
          `driver: completed requires every step done or skipped; ${gostd.goQuote(spec.id)} is ${stepStatusOf(st)}`,
        );
      }
    }
  }
  d.exec.workflow_status = status;
}

/** Go: addWallLocked — wall time (ms) into the step's cumulative runtime (T) and the workflow aggregate. */
export function addWallLocked(d: DriverCore, st: capsule.Step, ms: number): void {
  st.budget_consumed = { ...(st.budget_consumed ?? {}), wall_ms: Number(st.budget_consumed?.wall_ms ?? 0) + ms };
  d.exec.budget_consumed = { ...(d.exec.budget_consumed ?? {}), wall_ms: Number(d.exec.budget_consumed?.wall_ms ?? 0) + ms };
}

/**
 * Go: applyInterruptedLocked — archives the interrupted derivation as one audit-only infra_failure attempt on the
 * current in_progress step; a dispatch that ended legitimately archives nothing (the write still lands).
 */
function applyInterruptedLocked(d: DriverCore, req: TransitionRequest): void {
  const st = unsettledStepLocked(d);
  if (st === null) return;
  const cause = req.reason === FailDaemonRestart ? FailDaemonRestart : FailDriverRelaunch;
  const at = stamp(d);
  if (req.bookWall === true) {
    const ms = interruptedWallMs(st, at);
    if (ms > 0) addWallLocked(d, st, ms);
  }
  st.attempts = [
    ...(st.attempts ?? []),
    {
      cause: CauseInfraFailure,
      failure_cause: cause,
      attempt_seq: nextAttemptSeq(st),
      started_at: st.step_started_at ?? '',
      interrupted_at: at,
      detail: req.reason ?? '',
      candidate: st.candidate ?? '',
      tree_hash: req.treeHash ?? '',
    },
  ];
}

/** Go: applyClaimReentryLocked — re-stamps the current step's start when a claim finds its dispatch unsettled. */
function applyClaimReentryLocked(d: DriverCore): void {
  const st = unsettledStepLocked(d);
  if (st !== null) st.step_started_at = stamp(d);
}

/**
 * Go: unsettledStepLocked — the current step when the workflow runs, the step is in_progress and its dispatch
 * never settled (dispatch set); null otherwise.
 */
export function unsettledStepLocked(d: DriverCore): capsule.Step | null {
  if (d.exec.workflow_status !== StatusRunning) return null;
  const st = stepOf(d.exec, d.exec.current_step ?? '');
  if (st === null || st.status !== capsule.StepInProgress || Number(st.dispatch ?? 0) === 0) return null;
  return st;
}

/**
 * Go: interruptedWallMs — the wall time (ms) from the current dispatch's start, or from a later interruption
 * already archived for that same dispatch, to now; 0 when the start stamp does not parse.
 */
export function interruptedWallMs(st: capsule.Step, now: string): number {
  let from = gostd.parseRFC3339Nano(st.step_started_at ?? '');
  if (from === null) return 0;
  for (const a of st.attempts ?? []) {
    if (
      a.cause !== CauseInfraFailure ||
      (a.started_at ?? '') !== (st.step_started_at ?? '') ||
      (a.failure_cause !== FailDriverRelaunch && a.failure_cause !== FailDaemonRestart)
    ) {
      continue;
    }
    const at = gostd.parseRFC3339Nano(a.interrupted_at ?? '');
    if (at !== null && at > from) from = at;
  }
  const to = gostd.parseRFC3339Nano(now);
  if (to === null) return 0;
  return Number((to - from) / 1_000_000n); // Duration.Milliseconds truncates toward zero
}

/** Go: requireRunningStep — the step_failed precondition: a known, current, in_progress step of a running workflow. */
export function requireRunningStep(d: DriverCore, stepID: string): void {
  if (d.workflow.indexOf(stepID) === null) throw new Error(`driver: step ${gostd.goQuote(stepID)} is not in the workflow`);
  if (isTerminalStatus(d.exec.workflow_status)) throw new Error(`driver: workflow is terminal (${d.exec.workflow_status ?? ''})`);
  if (d.exec.workflow_status === StatusBlocked) {
    throw new Error('driver: workflow is blocked; a dispatch verdict needs a running workflow');
  }
  if (stepID !== (d.exec.current_step ?? '')) {
    throw new Error(
      `driver: step ${gostd.goQuote(stepID)} is not the current step (${gostd.goQuote(d.exec.current_step ?? '')})`,
    );
  }
  const st = stepOf(d.exec, stepID);
  if (st === null || st.status !== capsule.StepInProgress) {
    throw new Error(`driver: step ${gostd.goQuote(stepID)} is not in_progress`);
  }
}

/**
 * Go: emitLocked — one progress event for a committed transition, then its follow-ups. The bodies carry the fence
 * identity (spawn_n) so events line up with the spawn that produced them.
 */
export async function emitLocked(d: DriverCore, req: TransitionRequest, info: AppliedInfo): Promise<void> {
  if (d.log === null) return;
  let kind = '';
  let body: Record<string, unknown> = { spawn_n: d.spawnN };
  switch (req.kind) {
    case TransInit:
      kind = 'exec_init';
      body['steps'] = d.workflow.steps.length;
      break;
    case TransUnblock:
      kind = 'resumed';
      body['step'] = d.exec.current_step ?? '';
      body['resume'] = true;
      break;
    case TransStepStart:
      kind = 'step_started';
      body['step'] = req.stepID ?? '';
      body['model'] = req.model ?? '';
      if ((req.effort ?? '') !== '') body['effort'] = req.effort;
      body['resume'] = info.resume;
      if ((req.candidate ?? '') !== '') body['candidate'] = req.candidate;
      if (req.params && req.params.size > 0) body['params'] = req.params;
      break;
    case TransStepResult: {
      const res = req.result ?? null;
      if (res === null) return;
      body['step'] = req.stepID ?? '';
      switch (res.outcome) {
        case OutcomeCompleted:
          kind = 'step_done';
          if ((res.handoff?.status ?? '') === StatusFixup) body['status'] = StatusFixup;
          break;
        case OutcomeGateFailed:
          kind = 'gate_verdict';
          if (isTerminalStatus(d.exec.workflow_status)) {
            info.extra.push({ kind: 'terminal', body: { spawn_n: d.spawnN, status: d.exec.workflow_status, gate: req.stepID ?? '' } });
          } else if (res.intent !== null) {
            // the waive's own events ride info.extra (intent.ts)
          } else {
            const rewind: Record<string, unknown> = { spawn_n: d.spawnN, gate: req.stepID ?? '', target: info.target, archived: info.archived };
            const reason = eventReason(res.handoff);
            if (reason !== '') rewind['reason'] = reason;
            info.extra.push({ kind: 'rewind', body: rewind });
          }
          break;
        case OutcomeIncomplete:
          kind = 'incomplete';
          break;
        case OutcomeIntent:
          // the write's own intent event (applyIntentLocked), its follow-ups after it
          if (info.extra.length > 0) {
            kind = info.extra[0]!.kind;
            body = info.extra[0]!.body;
            info.extra = info.extra.slice(1);
          }
          break;
      }
      break;
    }
    case TransTerminal:
      kind = 'terminal';
      body['status'] = req.status ?? '';
      body['reason'] = req.reason ?? '';
      break;
    case TransInterrupted:
      kind = 'interrupted';
      body['step'] = d.exec.current_step ?? '';
      body['detail'] = req.reason ?? '';
      break;
    case TransReplan:
      for (const x of info.extra) await emit(d, x.kind, x.body);
      info.extra.length = 0;
      kind = 'blocked';
      body['step'] = d.exec.current_step ?? '';
      body['reason'] = req.reason ?? '';
      body['report'] = false;
      break;
    case TransBlocked:
      kind = 'blocked';
      body['step'] = req.stepID ?? '';
      body['reason'] = req.reason ?? '';
      body['report'] = false;
      break;
    case TransStepFailed:
      kind = 'step_failed';
      failureEventsLocked(req, info, body);
      break;
    case TransEpicResume:
      // the move's own records (applyEpicResumeLocked): owner_rewind, then epic_resume; a stale marker has none.
      // dev.30 D2a: Go returned here and dropped both.
      for (const x of info.extra) await emit(d, x.kind, x.body);
      return;
    case TransStepSkipped:
      kind = 'step_skipped';
      body['step'] = req.stepID ?? '';
      break;
  }
  if (kind === '') return;
  await emit(d, kind, body);
  for (const x of info.extra) await emit(d, x.kind, x.body);
}

/**
 * Go: failureEventsLocked — fills the step_failed body and queues the follow-up events (blocked,
 * candidate_switched, candidates_exhausted, model_wait) the owner-facing log carries.
 */
function failureEventsLocked(req: TransitionRequest, info: AppliedInfo, body: Record<string, unknown>): void {
  const dec = info.failure;
  const f = req.failure ?? null;
  if (dec === null || f === null) return;
  const step = req.stepID ?? '';
  body['step'] = step;
  body['cause'] = dec.cause;
  if (info.candidate !== '') body['candidate'] = info.candidate;
  body['detail'] = f.detail ?? '';
  if ((f.classifiedBy ?? '') !== '') body['classified_by'] = f.classifiedBy;
  if ((f.errorText ?? '') !== '') body['error_text'] = f.errorText;
  body['disposition'] = disposition(dec);
  body['failure_count'] = dec.count;
  body['next_dispatch'] = dec.fresh ? 'fresh' : 'resume';
  if (dec.relaxToolMs > 0) body['relaxed_tool_ms'] = dec.relaxToolMs;
  if (dec.relaxWallMs > 0) body['relaxed_wall_ms'] = dec.relaxWallMs;
  if (dec.backoffMs > 0) body['backoff_ms'] = Math.trunc(dec.backoffMs);
  if (dec.switch) {
    body['from_model'] = dec.from;
    body['to_model'] = dec.to;
    info.extra.push({ kind: 'candidate_switched', body: { step, from: dec.from, to: dec.to, cause: dec.cause } });
  }
  if (dec.exhausted) {
    body['candidates_exhausted'] = true;
    info.extra.push({
      kind: 'candidates_exhausted',
      body: { step, cause: dec.cause, note: 'the candidate chain is spent: no usable model is left and the step waits to retry its first candidate' },
    });
  }
  if (dec.noChain) body['no_candidate_chain'] = true;
  if (dec.wait) info.extra.push({ kind: ModelWaitEvent, body: modelWaitBody(step, dec.cause, f.detail ?? '', info.candidate, dec.retryCandidate, dec.waitCount, dec.waitUntil, dec.backoffMs) });
  if (dec.block) {
    info.extra.push({ kind: 'blocked', body: { step, cause: dec.cause, reason: dec.blockReason, report: dec.report } });
  }
}

/** Go: json.MarshalIndent(exec, "", "  ") — execution.json's bytes as the driver writes them. */
export function marshalExecution(exec: capsule.Execution): string {
  return marshalIndent(capsule.Execution, exec, '', '  ');
}

/**
 * Go: cloneExec — a deep copy for snapshot readers (a JSON round trip through the Go descriptor: RawMessage
 * payloads survive verbatim). The steps map is never null.
 */
export function cloneExec(e: capsule.Execution): capsule.Execution {
  let out: capsule.Execution;
  try {
    out = decode(capsule.Execution, marshal(capsule.Execution, e));
  } catch {
    return { steps: {} };
  }
  out.steps ??= {};
  return out;
}

/** Go: countTowardTotal — the ledger records max_rewinds counts: the charged ones alone. */
export function countTowardTotal(rewinds: readonly capsule.RewindRecord[] | null | undefined): number {
  return (rewinds ?? []).filter((r) => r.class === capsule.RewindCharged).length;
}

/** Go: isTerminalStatus — current_step frozen; every further transition refused. */
export function isTerminalStatus(s: string | undefined): boolean {
  return s === StatusCompleted || s === StatusFailedGate;
}

/** Go: stepStatusOf — a step's status ("absent" for a missing record; error messages only). */
export function stepStatusOf(st: capsule.Step | null | undefined): string {
  if (!st) return 'absent';
  return st.status ?? '';
}

/** Go: nextAttemptSeq — one past the highest recorded attempt_seq (never len+1: the ledger may hold gaps). */
export function nextAttemptSeq(st: capsule.Step): number {
  let seq = 0;
  for (const a of st.attempts ?? []) if (Number(a.attempt_seq ?? 0) > seq) seq = Number(a.attempt_seq);
  return seq + 1;
}

/**
 * Go: eventReason — the automatic rewind event's sanitized reason: the hand-off's one-line reason (secrets masked),
 * first line only, capped at 200 runes.
 */
export function eventReason(h: driver.StepcallHandoff | null): string {
  if (h === null) return '';
  let line = secretpat.mask(gostd.trimSpace(h.reason ?? ''));
  const i = line.indexOf('\n');
  if (i >= 0) line = gostd.trimSpace(line.slice(0, i));
  const r = [...line];
  if (r.length > 200) line = r.slice(0, 200).join('');
  return line;
}
