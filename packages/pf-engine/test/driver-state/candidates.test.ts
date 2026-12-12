// The v2 model chain as a pure function (polyforge#286 dev.29 D2a). Ports of internal/polyforge/driver/
// candidates_test.go: TestCandidatePointer, TestClassStreak, TestCandidatePointerIsPure, TestIsModelClass.
// TestModelClassStreak is not ported: ModelClassStreak has no production caller (cut-list review §9.1 E-7).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as capsule from '../../../execution/src/capsule/index.ts';
import * as gostd from '@polyforge/pf-core/gostd';
import {
  candidatePointer,
  CauseGateFailRewind,
  CauseInfraFailure,
  CauseSupersededByRewind,
  classStreak,
  FailDaemonRestart,
  FailDriverRelaunch,
  FailEndedWithoutResult,
  FailExitHost,
  FailExitModel,
  FailExitOther,
  FailHarnessSilent,
  FailModelError,
  FailModelHung,
  FailRateLimited,
  FailStepTimeoutLongTask,
  FailStepTimeoutSlowModel,
  FailToolHung,
  FailUpstreamTransient,
  GoZeroTimeNs,
  isModelClass,
  otherCause,
} from '../../src/driver/state/index.ts';

const T = { timeout: 10_000 };

function att(cause: string, m: string): capsule.Attempt {
  return { cause: CauseInfraFailure, failure_cause: cause, candidate: m };
}

/** Go: persistedAnchor — the anchor a test's ledger implies (what Step.candidate would hold). */
function persistedAnchor(attempts: capsule.Attempt[] | null): string {
  const list = attempts ?? [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]!.cause === CauseGateFailRewind || list[i]!.cause === CauseSupersededByRewind) return '';
    if ((list[i]!.candidate ?? '') !== '') return list[i]!.candidate!;
  }
  return '';
}

test('TestCandidatePointer', T, () => {
  const list3 = ['m1', 'm2', 'm3'];
  const list2 = ['m1', 'm2'];
  const rewind: capsule.Attempt = { cause: CauseGateFailRewind };
  const cases: [string, capsule.Attempt[] | null, string[] | null, number][] = [
    ['no chain', [att(FailExitModel, 'm1')], null, -1],
    ['no attempts', null, list3, 0],
    ['first model failure advances to 1', [att(FailExitModel, 'm1')], list2, 1],
    ['the second failure ran on m2 and advances to m3', [att(FailExitModel, 'm1'), att(FailExitModel, 'm2')], list3, 2],
    ['cap at last candidate', [att(FailExitModel, 'm1'), att(FailExitModel, 'm2'), att(FailExitModel, 'm3'), att(FailExitModel, 'm3')], list3, 2],
    ['cap with a single candidate', [att(FailExitModel, 'm1')], ['m1'], 0],
    ['host failure never advances', [att(FailExitHost, 'm1')], list2, 0],
    ['other failure never advances', [att(FailExitOther, 'm1')], list2, 0],
    ['tool_hung failure never advances', [att(FailToolHung, 'm1')], list2, 0],
    ['empty cause never advances', [att('', 'm1')], list2, 0],
    ['a non-advancing failure after the advance stays on the new model', [att(FailExitModel, 'm1'), att(FailToolHung, 'm2')], list3, 1],
    ['rewind resets to the head', [att(FailExitModel, 'm1'), att(FailExitModel, 'm2'), rewind], list3, 0],
    ['a failure after the rewind advances from the head', [att(FailExitModel, 'm1'), rewind, att(FailExitModel, 'm1')], list3, 1],
    ['unknown cause ignored', [{ cause: 'something_new' }, att(FailExitModel, 'm1')], list2, 1],
    ['superseded_by_rewind resets like gate_fail_rewind', [att(FailExitModel, 'm1'), { cause: CauseSupersededByRewind }], list2, 0],
    ['the list reshaped around the current model keeps it', [att(FailToolHung, 'm2')], ['x', 'm2', 'm1'], 1],
    ["a model failure advances from the current model's NEW index", [att(FailExitModel, 'm2')], ['x', 'm2', 'm1'], 2],
    ['the current model removed from the list: the new head', [att(FailToolHung, 'm2')], ['x', 'y'], 0],
    ['a removed model that also failed: still the new head', [att(FailExitModel, 'm2')], ['x', 'y'], 0],
    ['pre-upgrade attempts carry no candidate: the head', [{ cause: CauseInfraFailure, failure_cause: FailExitModel }], list3, 0],
    ['one EWR does not advance', [att(FailEndedWithoutResult, 'm1')], list2, 0],
    ['two EWRs on one model do not advance either', [att(FailEndedWithoutResult, 'm1'), att(FailEndedWithoutResult, 'm1')], list2, 0],
    ['switch window: daemon_restart on the dead model', [att(FailModelError, 'm1'), att(FailDaemonRestart, 'm1')], list2, 1],
    ['switch window: daemon_restart then driver_relaunch', [att(FailModelError, 'm1'), att(FailDaemonRestart, 'm1'), att(FailDriverRelaunch, 'm1')], list2, 1],
    ['a neutral failure on the new model: the switch was made', [att(FailModelError, 'm1'), att(FailRateLimited, 'm2')], list2, 1],
    ['one model_error advances', [att(FailModelError, 'm1')], list2, 1],
    ['a model_error on the switched-to model advances again', [att(FailModelError, 'm1'), att(FailModelError, 'm2')], list3, 2],
    ['every other model-class cause advances at once', [att(FailModelHung, 'm1')], list2, 1],
    ['a model_error at the chain end stays on the end model', [att(FailModelError, 'm2')], list2, 1],
    ['the owner appended a candidate after the chain-end death: the pointer moves on', [att(FailModelError, 'm2')], list3, 2],
    ['a counted non-model failure after the death: the switch was made', [att(FailModelError, 'm1'), att(FailExitOther, 'm2')], list3, 1],
  ];
  for (const [name, attempts, cands, want] of cases) {
    assert.equal(candidatePointer(persistedAnchor(attempts), attempts, cands), want, name);
  }
});

test('TestClassStreak', T, () => {
  const ewr = (m: string): capsule.Attempt => att(FailEndedWithoutResult, m);
  const isEwr = (c: string): boolean => c === FailEndedWithoutResult;
  const zero = GoZeroTimeNs;
  const era = gostd.parseRFC3339Nano('2026-01-01T00:05:00Z')!;
  const cases: [string, capsule.Attempt[] | null, (c: string) => boolean, bigint, number][] = [
    ['none', null, isEwr, zero, 0],
    ['two plain', [ewr('a'), ewr('a')], isEwr, zero, 2],
    ['the pi-web- interleaving: transient and audit-only entries neither count nor break',
      [ewr('a'), att(FailRateLimited, 'a'), att(FailUpstreamTransient, 'a'), att(FailDaemonRestart, 'a'), att(FailDriverRelaunch, 'a'), ewr('a')], isEwr, zero, 2],
    ['another class breaks', [ewr('a'), att(FailExitOther, 'a'), ewr('a')], isEwr, zero, 1],
    ['a model-class failure breaks', [ewr('a'), att(FailExitModel, 'a'), ewr('a')], isEwr, zero, 1],
    ['a different candidate does not end it', [ewr('a'), ewr('a'), ewr('b')], isEwr, zero, 3],
    ['an accepted result breaks', [ewr('a'), { cause: 'accepted' }, ewr('a')], isEwr, zero, 1],
    ['a rewind breaks', [ewr('a'), { cause: CauseGateFailRewind }, ewr('a')], isEwr, zero, 1],
    ["the owner's continue breaks (an earlier era)",
      [
        { cause: CauseInfraFailure, failure_cause: FailEndedWithoutResult, candidate: 'a', started_at: '2026-01-01T00:00:00Z' },
        { cause: CauseInfraFailure, failure_cause: FailEndedWithoutResult, candidate: 'a', started_at: '2026-01-01T00:10:00Z' },
      ], isEwr, era, 1],
    ['the other class counts every other cause together', [att(FailExitHost, 'a'), att(FailHarnessSilent, 'a'), att(FailExitOther, 'a')], otherCause, zero, 3],
    ['the other class excludes an EWR, a timeout and a model-class death', [att(FailExitOther, 'a'), att(FailToolHung, 'a')], otherCause, zero, 0],
  ];
  for (const [name, attempts, inClass, e, want] of cases) assert.equal(classStreak(attempts, e, inClass), want, name);
});

test('TestCandidatePointerIsPure', T, () => {
  const attempts: capsule.Attempt[] = [
    { cause: CauseInfraFailure, failure_cause: FailExitModel },
    { cause: CauseGateFailRewind },
    { cause: CauseInfraFailure, failure_cause: FailExitModel },
  ];
  const candidates = ['m1', 'm2', 'm3'];
  const first = candidatePointer(persistedAnchor(attempts), attempts, candidates);
  const second = candidatePointer(persistedAnchor(attempts), attempts, candidates);
  assert.equal(first, second, 'recomputation drifted');
  assert.equal(attempts[1]!.failure_cause, undefined);
  assert.equal(attempts[0]!.cause, CauseInfraFailure);
});

test('TestIsModelClass', T, () => {
  for (const c of [FailModelError, FailModelHung, FailStepTimeoutSlowModel, FailExitModel]) assert.ok(isModelClass(c), c);
  for (const c of ['', FailExitHost, FailExitOther, FailToolHung, FailEndedWithoutResult, FailHarnessSilent, FailStepTimeoutLongTask, 'daemon_restart', 'rate limit hit']) {
    assert.ok(!isModelClass(c), c);
  }
});
