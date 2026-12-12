// candidates.ts — Go: internal/polyforge/driver/candidates.go (polyforge#286 dev.29 D2a). The v2 model chain as
// a PURE function: the candidate pointer is recomputed from the step's persisted Step.candidate (the anchor), the
// archived attempts and the LIVE candidate list of the dispatch, so a crash-recovered driver derives the same
// model as its predecessor without process memory. The anchor is located by identity in the live list (found →
// its index; empty or removed → the list head); pending is the one advancement the newest non-neutral attempt
// still owes — only when that attempt ran the anchor model and died model-class. The pointer is anchor+pending
// capped at the last candidate. ModelClassStreak is not ported (cut-list review §9.1 E-7: no production caller).

import * as capsule from '../../../../execution/src/capsule/index.ts';
import * as gostd from '@polyforge/pf-core/gostd';
import { GoZeroTimeNs } from './core.ts';
import {
  CauseInfraFailure,
} from './transition.ts';
import {
  FailDaemonRestart,
  FailDriverRelaunch,
  FailExitModel,
  FailModelError,
  FailModelHung,
  FailRateLimited,
  FailStepTimeoutSlowModel,
  FailUpstreamTransient,
} from './supervision.ts';

/**
 * Go: IsModelClass — a model-class death (an error, a model that does not resolve, too slow, hung): the only
 * causes that advance the candidate pointer from its anchor.
 */
export function isModelClass(cause: string | undefined): boolean {
  switch (cause) {
    case FailModelError:
    case FailModelHung:
    case FailStepTimeoutSlowModel:
    case FailExitModel:
      return true;
  }
  return false;
}

/** Go: neutralCause — the infra causes that neither count toward nor break a model-class streak. */
export function neutralCause(c: string | undefined): boolean {
  switch (c) {
    case FailRateLimited:
    case FailUpstreamTransient:
    case FailDriverRelaunch:
    case FailDaemonRestart:
      return true;
  }
  return false;
}

/**
 * Go: streakEra — the start of the step's current streak era for a NEW death: the owner's last continue of the
 * blocked step (Supervision.resumed_at), in ns; GoZeroTimeNs = none.
 */
export function streakEra(st: capsule.Step): bigint {
  const t = gostd.parseRFC3339Nano(st.supervision?.resumed_at ?? '');
  return t ?? GoZeroTimeNs;
}

/** Go: beforeEra — the attempt started before the streak era (era in ns). */
export function beforeEra(a: capsule.Attempt, era: bigint): boolean {
  const t = gostd.parseRFC3339Nano(a.started_at ?? '');
  return t !== null && t < era;
}

/**
 * Go: pendingAdvance — the one advancement the step's newest non-neutral attempt still owes against the anchor:
 * [0|1, the death cause]. Trailing neutral attempts are skipped; an attempt that ran another model owes nothing.
 */
export function pendingAdvance(attempts: readonly capsule.Attempt[] | null | undefined, anchor: string): [n: number, cause: string] {
  const list = attempts ?? [];
  let j = list.length - 1;
  while (j >= 0 && list[j]!.cause === CauseInfraFailure && neutralCause(list[j]!.failure_cause)) j--;
  if (j < 0) return [0, ''];
  const a = list[j]!;
  if (a.cause !== CauseInfraFailure || (a.candidate ?? '') !== anchor) return [0, ''];
  if (isModelClass(a.failure_cause)) return [1, a.failure_cause ?? ''];
  return [0, ''];
}

/**
 * Go: CandidatePointer — the 0-based index into candidates of the step's current effective model (anchor +
 * pending); -1 for an empty list (no switchable chain: the harness adapter's default model stays in effect).
 */
export function candidatePointer(anchor: string, attempts: readonly capsule.Attempt[] | null | undefined, candidates: readonly string[] | null): number {
  if (candidates === null || candidates.length === 0) return -1;
  if (anchor === '') return 0;
  const idx = candidates.indexOf(anchor);
  if (idx < 0) return 0;
  const [n] = pendingAdvance(attempts, anchor);
  return Math.min(idx + n, candidates.length - 1);
}
