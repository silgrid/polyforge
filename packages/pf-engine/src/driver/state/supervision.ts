// supervision.ts — Go: internal/polyforge/driver/supervision.go, the part the execution.json state machine owns
// (polyforge#286 dev.29 D2a; interface.md §2): the failure vocabulary, the death-cause table the step_failed write
// applies atomically (decideFailureLocked, applyStepFailedLocked), the backoff the ledger owes (retryOwed), the
// step bases T and Y are raised from, and event emission. The dispatch wait, the exit classification and the
// facts the driver sends the supervisor are D2c's (driver/loop).
//
// The process supervision rules (workflow contract 4, design #483 §7): every dispatch that ended without a
// hand-off is one of five classes, and each class has one disposal:
//   - ended without a hand-off: the same session resumes with the reminder; MaxEwrStreak in a row block;
//   - model class: the next candidate; none left waits a rung of ModelWaitLadderMs, then retries the list head
//     in a fresh session (model_wait);
//   - transient (rate_limited, upstream_transient): the same model after the transient backoff, never counted —
//     until the TransientSwitchStreak-th in a row on that model, which switches to the next candidate in a fresh
//     session; the last candidate keeps backing off (supervise/failover.ts, owner ruling 2026-12-05);
//   - timeout (step_timeout_long_task, tool_hung): the bound doubled and the same session resumed once; the
//     second timeout since the last reset blocks;
//   - any other exit: the same session resumed once; MaxOtherStreak in a row block.
// The streaks are read from the archived attempts within the streak era, so a crash-recovered driver decides
// exactly as its predecessor would have.

import * as capsule from '../../../../execution/src/capsule/index.ts';
import * as gostd from '@polyforge/pf-core/gostd';
import {
  CauseEndedWithoutResult,
  CauseHarnessSilent,
  CauseModelError,
  CauseModelHung,
  CauseRateLimited,
  CauseStepTimeoutLongTask,
  CauseStepTimeoutSlowModel,
  CauseToolHung,
  fillDefaults,
  type FilledDefaults,
  CauseUpstreamTransient,
  failover,
  transientBackoff,
  transientCause,
  TransientBackoffBase,
  TransientBackoffMax,
} from '../../../../session/src/supervise/index.ts';
import { beforeEra, candidatePointer, isModelClass, streakEra } from './candidates.ts';
import { stepOf, type DriverCore } from './core.ts';
import { effectiveCandidates, stamp } from './driver.ts';
import {
  addWallLocked,
  CauseInfraFailure,
  nextAttemptSeq,
  requireRunningStep,
  StatusBlocked,
  StatusRunning,
  type AppliedInfo,
  type TransitionRequest,
} from './transition.ts';
import { toolWindowMs, type StepSpec } from './workflow.ts';
import { errorText } from '@polyforge/kernel';

// Failure causes recorded on attempts (Attempt.failure_cause): the supervisor verdict causes plus the driver's
// own exit sub-classes.
export const FailHarnessSilent = CauseHarnessSilent;
export const FailModelError = CauseModelError;
export const FailEndedWithoutResult = CauseEndedWithoutResult;
export const FailModelHung = CauseModelHung;
export const FailToolHung = CauseToolHung;
export const FailStepTimeoutLongTask = CauseStepTimeoutLongTask;
export const FailStepTimeoutSlowModel = CauseStepTimeoutSlowModel;
/** the provider throttled the dispatch (D7) — transient: the same model after the backoff, the third in a row switches */
export const FailRateLimited = CauseRateLimited;
/** the process exited without a result and its last signal or exit text names a model problem */
export const FailExitModel = 'exit_model_class';
/** the upstream's return was corrupted or the transport dropped mid-flight: transient, never counted */
export const FailUpstreamTransient = CauseUpstreamTransient;
/** the driver's own I/O failed or the harness reported a host error */
export const FailExitHost = 'exit_host_class';
/** any other exit without a result (crash, operator kill, envelope never written) */
export const FailExitOther = 'exit_other';
/** the audit-only interruption causes a driver relaunch or a station restart archives: never counted */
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
/** opens the blocked reason of a step whose model-class death found no candidate left: a capsule an older pf parked so
 * still carries it (no message wakes it); this driver waits instead (ModelWaitLadderMs) */
export const NoUsableModelBlockPrefix = 'no usable model: ';
/** the waits before retrying the list head when no candidate is usable, ms; the last rung repeats without a bound */
export const ModelWaitLadderMs: readonly number[] = [5, 10, 20, 40, 60].map((m) => m * 60_000);
/** the transient backoff (supervise/failover.ts, the one ladder a step and a task wait by), ms */
export { TransientBackoffBase, TransientBackoffMax, transientBackoff, transientCause };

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
  /** no candidate was usable: wait backoffMs, then retry the head of the live list */
  wait: boolean;
  /** the list head as of the decision ("" without a list) */
  retryCandidate: string;
  /** set by the write: the step's model waits so far and when this one ends */
  waitCount: number;
  waitUntil: string;
}

/** Go: timeoutCause — the timeout class: the bound doubled, one resume. */
export function timeoutCause(cause: string | undefined): boolean {
  return cause === FailStepTimeoutLongTask || cause === FailToolHung;
}

/** Go: auditOnly — the interruption entries a relaunch or a restart archives, skipped by every streak. */
export function auditOnly(a: capsule.Attempt): boolean {
  return a.cause === CauseInfraFailure && (a.failure_cause === FailDriverRelaunch || a.failure_cause === FailDaemonRestart);
}

/** Go: otherCause — every counted cause that is none of the named classes. */
export function otherCause(cause: string | undefined): boolean {
  return cause !== FailEndedWithoutResult && !isModelClass(cause) && !transientCause(cause) && !timeoutCause(cause);
}

/**
 * Go: classStreak — the step's trailing consecutive deaths whose cause inClass reports, within one streak era
 * (attempts started before era end it): the audit-only entries and — unless inClass counts them — the transient
 * deaths are skipped; any other outcome ends it.
 */
export function classStreak(attempts: readonly capsule.Attempt[] | null | undefined, era: bigint, inClass: (cause: string) => boolean): number {
  const list = attempts ?? [];
  let n = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const a = list[i]!;
    if (auditOnly(a)) continue;
    if (a.cause !== CauseInfraFailure || beforeEra(a, era)) break;
    if (inClass(a.failure_cause ?? '')) {
      n++;
      continue;
    }
    if (transientCause(a.failure_cause)) continue;
    break;
  }
  return n;
}

/**
 * Go: transientStreak — the trailing consecutive transient deaths on candidate (audit-only entries skipped; no
 * era): a death on another candidate, or of another class, ends it (G9FIX: the streak, the switch and the backoff
 * ladder are per candidate).
 */
export function transientStreak(attempts: readonly capsule.Attempt[] | null | undefined, candidate: string): number {
  const list = attempts ?? [];
  let n = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const a = list[i]!;
    if (auditOnly(a)) continue;
    if (a.cause !== CauseInfraFailure || !transientCause(a.failure_cause) || (a.candidate ?? '') !== candidate) break;
    n++;
  }
  return n;
}

/**
 * Go: decidedBackoff — the wait (ms) a death of cause on candidate owes before the step's next dispatch, given the
 * attempts BEFORE that death: the transient backoff of candidate's own streak for a transient cause, none for
 * anything else (a transient death that switched owes none either: decideFailureLocked zeroes it, and retryOwed
 * reads a switched candidate as owing nothing).
 */
export function decidedBackoff(prior: readonly capsule.Attempt[] | null | undefined, cause: string | undefined, candidate: string): number {
  return transientCause(cause) ? transientBackoff(transientStreak(prior, candidate)) : 0;
}

/**
 * Go: RetryOwed — the part of a decided backoff still owed before the current step's next dispatch (ms; 0 =
 * nothing), and the death cause that owes it, derived from execution.json alone. The wait counts from the
 * failure's interrupted_at; a blocked workflow, a dispatch since, a switched candidate or an earlier streak era
 * owe nothing.
 */
export function retryOwed(exec: capsule.Execution | null, now: Date): [waitMs: number, cause: string] {
  const [st, a] = owedCandidates(exec);
  if (st === null || a === null) return [0, ''];
  const era = streakEra(st);
  const mw = modelWaitOwed(st, a, era, now);
  if (mw > 0) return [mw, a.failure_cause ?? ''];
  const list = st.attempts ?? [];
  const j = list.lastIndexOf(a);
  if (
    a.cause !== CauseInfraFailure ||
    (a.started_at ?? '') !== (st.step_started_at ?? '') ||
    (a.candidate ?? '') !== (st.candidate ?? '') ||
    beforeEra(a, era)
  ) {
    return [0, ''];
  }
  const backoff = decidedBackoff(list.slice(0, j), a.failure_cause, a.candidate ?? '');
  if (backoff <= 0) return [0, ''];
  const at = gostd.parseRFC3339Nano(a.interrupted_at ?? '');
  if (at === null) return [0, ''];
  const backoffNs = BigInt(backoff) * 1_000_000n;
  const waitNs = at + backoffNs - BigInt(now.getTime()) * 1_000_000n;
  if (waitNs <= 0n) return [0, ''];
  const owed = waitNs < backoffNs ? waitNs : backoffNs;
  return [Number(owed) / 1_000_000, a.failure_cause ?? ''];
}

/** the current running step and its newest attempt that is not audit-only, when either can owe a wait */
function owedCandidates(exec: capsule.Execution | null): [capsule.Step | null, capsule.Attempt | null] {
  if (exec === null || exec.workflow_status !== StatusRunning) return [null, null];
  const st = stepOf(exec, exec.current_step ?? '');
  if (st === null || st.status !== capsule.StepInProgress) return [null, null];
  const list = st.attempts ?? [];
  let j = list.length - 1;
  while (j >= 0 && auditOnly(list[j]!)) j--;
  return j < 0 ? [st, null] : [st, list[j]!];
}

/** modelWaitOwedOf — the part of retryOwed a model wait owes (ms; 0 = the owed wait, if any, is another kind). */
export function modelWaitOwedOf(exec: capsule.Execution | null, now: Date): number {
  const [st, a] = owedCandidates(exec);
  return st === null || a === null ? 0 : modelWaitOwed(st, a, streakEra(st), now);
}

/**
 * modelWaitOwed — what is left of the model wait the newest death a began (ms; 0 = none): only while no dispatch
 * started since and no owner continue followed, never more than the wait's own rung (a clock behind the death).
 */
function modelWaitOwed(st: capsule.Step, a: capsule.Attempt, era: bigint, now: Date): number {
  const sup = st.supervision ?? {};
  const waits = Number(sup.model_waits ?? 0);
  const until = gostd.parseRFC3339Nano(sup.model_wait_until ?? '');
  if (waits <= 0 || until === null) return 0;
  if (a.cause !== CauseInfraFailure || (a.started_at ?? '') !== (st.step_started_at ?? '') || beforeEra(a, era)) return 0;
  const left = Number((until - BigInt(now.getTime()) * 1_000_000n) / 1_000_000n);
  if (left <= 0) return 0;
  return Math.min(left, modelWaitMs(waits - 1));
}

/**
 * Go: (*Driver).stepBases — the tool and total-time bases of one step (ms): the global defaults, the wall base
 * raised around the step's budget estimate (never below the default), the step's own tool window replacing the
 * global one.
 */
export function stepBases(d: DriverCore, stepID: string): [toolMs: number, wallMs: number] {
  const def = limits(d);
  let tool = def.toolMs;
  let wall = def.stepTimeoutMs;
  const spec = d.workflow.step(stepID);
  if (spec !== null) {
    if ((spec.wallMinutes ?? 0) > 0) wall = Math.max(wall, spec.wallMinutes! * 60_000 * WallEstimateFactor);
    const w = toolWindowMs(spec);
    if (w > 0) tool = w;
  }
  return [tool, wall];
}

/** Go: (*Driver).limits — the current global supervision defaults (a live reload's limitsFunc when bound), filled. */
export function limits(d: DriverCore): FilledDefaults {
  if (d.cfg.limitsFunc) return fillDefaults(d.cfg.limitsFunc());
  return fillDefaults(d.cfg.limits ?? {});
}

/** Go: stepTimeoutFloor — a step's own part of T (ms): 3 x its budget.wall_minutes estimate. */
export function stepTimeoutFloor(spec: StepSpec | null): number {
  if (spec === null || (spec.wallMinutes ?? 0) <= 0) return 0;
  return spec.wallMinutes! * 60_000 * WallEstimateFactor;
}

/** Go: (*Driver).maxStepFailures — Config.maxStepFailures, else DefaultMaxStepFailures. */
export function maxStepFailures(d: DriverCore): number {
  const n = d.cfg.maxStepFailures ?? 0;
  return n > 0 ? n : DefaultMaxStepFailures;
}

/** Go: failureDecision.disposition — blocked, model_wait, switch_model or retry_same_model. */
export function disposition(dec: FailureDecision): string {
  if (dec.block) return 'blocked';
  if (dec.wait) return 'model_wait';
  if (dec.switch) return 'switch_model';
  return 'retry_same_model';
}

/**
 * Go: decideFailureLocked — the contract 4 supervision rules applied to the step's current state (the classes
 * at the top of this file). A slow-model timeout is model class and relaxes T x2 as well. A decision that
 * switches or blocks owes no wait.
 */
export function decideFailureLocked(d: DriverCore, stepID: string, st: capsule.Step, f: StepFailure): FailureDecision {
  const cause = f.cause ?? '';
  const detail = f.detail ?? '';
  const dec: FailureDecision = {
    cause,
    switch: false,
    exhausted: false,
    noChain: false,
    from: '',
    to: '',
    block: false,
    blockReason: '',
    report: false,
    count: 0,
    relaxToolMs: 0,
    relaxWallMs: 0,
    fresh: false,
    backoffMs: 0,
    wait: false,
    retryCandidate: '',
    waitCount: 0,
    waitUntil: '',
  };
  const sup: capsule.StepSupervision = st.supervision ?? {};
  const era = streakEra(st);
  const [tool, wall] = stepBases(d, stepID);
  switch (cause) {
    case FailToolHung:
      dec.relaxToolMs = doubledMs(tool, Number(sup.relaxed_tool_ms ?? 0));
      break;
    case FailStepTimeoutSlowModel:
    case FailStepTimeoutLongTask:
      dec.relaxWallMs = doubledMs(wall, Number(sup.relaxed_wall_ms ?? 0));
      break;
  }
  const q = gostd.goQuote;
  if (transientCause(cause)) {
    dec.count = Number(sup.failure_count ?? 0);
    const cands = effectiveCandidates(d, stepID) ?? [];
    const ptr = candidatePointer(st.candidate ?? '', st.attempts, cands);
    // the candidate the dying dispatch ran: the pointer's (the anchor plus what a model-class death still owes)
    const ran = cands.length > 0 ? cands[ptr]! : (st.candidate ?? '');
    const f = failover('transient', transientStreak(st.attempts, ran), cands.length > 0 && ptr < cands.length - 1);
    if (f.kind === 'next') {
      dec.switch = true;
      dec.fresh = true;
      dec.from = cands[ptr]!;
      dec.to = cands[ptr + 1]!;
    } else {
      dec.backoffMs = decidedBackoff(st.attempts, cause, ran);
    }
  } else if (isModelClass(cause)) {
    const cands = effectiveCandidates(d, stepID) ?? [];
    // model selection reads no streak era: a switch a chain-end or no-chain death still owes survives the
    // owner's continue
    const ptr = candidatePointer(st.candidate ?? '', st.attempts, cands);
    if (cands.length > 0 && ptr < cands.length - 1) {
      dec.switch = true;
      dec.fresh = true;
      dec.from = cands[ptr]!;
      dec.to = cands[ptr + 1]!;
    } else {
      dec.wait = true;
      dec.fresh = true;
      dec.noChain = cands.length === 0;
      dec.exhausted = !dec.noChain;
      dec.count = Number(sup.failure_count ?? 0) + 1;
      dec.retryCandidate = cands[0] ?? '';
      dec.backoffMs = modelWaitMs(Number(sup.model_waits ?? 0));
    }
  } else if (cause === FailEndedWithoutResult) {
    dec.count = classStreak(st.attempts, era, (c) => c === FailEndedWithoutResult) + 1;
    if (dec.count >= maxStepFailures(d)) {
      dec.block = true;
      dec.blockReason = `step ${stepID} ended without \`pf step handoff\` ${dec.count} times in a row on model ${q(st.candidate ?? '')}: ${detail}`;
    }
  } else if (timeoutCause(cause)) {
    dec.count = Number(sup.long_task_timeouts ?? 0) + 1;
    if (dec.count >= MaxTimeouts) {
      dec.block = true;
      dec.blockReason = `step ${stepID} timed out again (${cause}) after its bound was already doubled once: ${detail}`;
    }
  } else {
    dec.count = classStreak(st.attempts, era, otherCause) + 1;
    if (dec.count >= MaxOtherStreak) {
      dec.block = true;
      dec.report = true;
      dec.blockReason = `step ${stepID} exited again without a hand-off (${cause}) after one resume: ${detail}`;
    }
  }
  if (dec.block || dec.switch) dec.backoffMs = 0;
  return dec;
}

/** modelWaitMs — the rung of the (waits+1)-th model wait of a step. */
export function modelWaitMs(waits: number): number {
  return ModelWaitLadderMs[Math.min(Math.max(waits, 0), ModelWaitLadderMs.length - 1)]!;
}

/**
 * Go: doubledMs — a relaxed bound after one more relaxation: the current bound (the persisted relaxed value, or
 * the base when it was never relaxed) doubled, in ms.
 */
export function doubledMs(baseMs: number, relaxedMs: number): number {
  return 2 * Math.max(baseMs, relaxedMs);
}

/**
 * Go: applyStepFailedLocked — one failed dispatch: the attempt (with its cause sub-class), the failure counter,
 * the relaxed thresholds, the next dispatch's shape, the dispatch's wall time plus the backoff it owes (both
 * count into the step's T) and — when the decision blocks — the blocked workflow status. The request's failure
 * record is the caller's: the decision writes its backoffMs (and a second slow-model timeout its cause/detail).
 */
export function applyStepFailedLocked(d: DriverCore, req: TransitionRequest, info: AppliedInfo): void {
  const f = req.failure ?? null;
  if (f === null) throw new Error('driver: step_failed without a failure record');
  const id = req.stepID ?? '';
  requireRunningStep(d, id);
  const st = stepOf(d.exec, id)!;
  info.candidate = st.candidate ?? '';
  // S3: a step rotates the candidate on a timeout at most once per timeout ledger; a later slow-model blame is
  // archived as the long task it is.
  if (f.cause === FailStepTimeoutSlowModel && st.supervision && Number(st.supervision.slow_model_timeouts ?? 0) >= 1) {
    f.cause = FailStepTimeoutLongTask;
    f.detail =
      (f.detail ?? '') +
      ' (archived as step_timeout_long_task: this step already rotated the candidate on a slow-model timeout since its timeout ledger was last reset)';
  }
  const dec = decideFailureLocked(d, id, st, f);
  const at = stamp(d);
  st.dispatch = 0;
  st.attempts = [
    ...(st.attempts ?? []),
    {
      cause: CauseInfraFailure,
      failure_cause: f.cause ?? '',
      attempt_seq: nextAttemptSeq(st),
      started_at: st.step_started_at ?? '',
      interrupted_at: at,
      detail: f.detail ?? '',
      candidate: st.candidate ?? '',
      tree_hash: f.treeHash ?? '',
    },
  ];
  if (dec.switch) st.candidate = dec.to;
  st.supervision ??= {};
  const sup = st.supervision;
  if (dec.wait) {
    // an empty anchor makes the next dispatch read the head of the list as it is then (an owner edit counts)
    st.candidate = '';
    sup.model_waits = Number(sup.model_waits ?? 0) + 1;
    sup.model_wait_until = gostd.formatRFC3339NanoUTC((gostd.parseRFC3339Nano(at) ?? 0n) + BigInt(Math.trunc(dec.backoffMs)) * 1_000_000n);
    dec.waitCount = sup.model_waits;
    dec.waitUntil = sup.model_wait_until;
  }
  sup.failure_count = dec.count;
  if (timeoutCause(f.cause)) sup.long_task_timeouts = Number(sup.long_task_timeouts ?? 0) + 1;
  if (f.cause === FailStepTimeoutSlowModel) sup.slow_model_timeouts = Number(sup.slow_model_timeouts ?? 0) + 1;
  sup.relaxed_tool_ms = Math.max(Number(sup.relaxed_tool_ms ?? 0), dec.relaxToolMs);
  sup.relaxed_wall_ms = Math.max(Number(sup.relaxed_wall_ms ?? 0), dec.relaxWallMs);
  sup.next_dispatch = dec.fresh ? capsule.NextDispatchFresh : '';
  // a model wait can last hours: booked into T it would time out the retry it waits for
  const wall = (f.wallMs ?? 0) + (dec.wait ? 0 : Math.trunc(dec.backoffMs));
  if (wall > 0) addWallLocked(d, st, wall);
  f.backoffMs = dec.backoffMs;
  if (dec.block) {
    d.exec.workflow_status = StatusBlocked;
    d.exec.blocked_reason = dec.blockReason;
  }
  info.failure = dec;
}

/** the event a step's model wait writes (begun, or served on after a restart): who reminds a person reads it */
export const ModelWaitEvent = 'model_wait';

/** modelWaitBody — model_wait's body: why the step waits, the model that died, what it retries and when. */
export function modelWaitBody(
  step: string,
  cause: string,
  reason: string,
  candidate: string,
  retryCandidate: string,
  count: number,
  until: string,
  waitMs: number,
  resumed = false,
): Record<string, unknown> {
  const body: Record<string, unknown> = { step, cause, reason, candidate, retry_candidate: retryCandidate, count, until, wait_ms: Math.trunc(waitMs) };
  if (resumed) body['resumed'] = true;
  return body;
}

/**
 * Go: (*Driver).emit — appends one driver event (best-effort news: a failing log is a stderr line, never a
 * correctness dependency — execution.json stays the authority). Never rejects.
 */
export async function emit(d: DriverCore, kind: string, body: Record<string, unknown>): Promise<void> {
  if (d.log === null) return;
  try {
    await d.log.append(d.wi.id, kind, body);
  } catch (e) {
    process.stderr.write(`driver: ${d.wi.id}: event ${kind} append failed (degraded, state unaffected): ${errorText(e)}\n`);
  }
}
