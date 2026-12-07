// go-recover-parks.test.ts — park_guards_test.go and release_park_test.go (a parked close or release owns its job
// until the old driver Run exits), ported by name (polyforge#286 dev.29 D1e) over the recovery rig (helpers.ts: the
// REAL recovery Lifecycle). Go's closeParkRig (a real git capsule, a bare remote, parkedRunHandle) is
// go-recover-rig.ts's newCloseParkRig over the scene fakes (a FakeHandle with outlive=true); the release rig's
// renameFn counter is the fake quarantine's record (rig.scene.quarantined — the quarantine's only mechanism).

import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { test } from 'node:test';
import { ERROR_CODES } from '@polyforge/pf-core/contract';
import { asPfError } from '@polyforge/pf-core/errors';
import {
  FinishPaused, FinishWrapped, OBSuperseded, closeParked, parkKindRelease, stop,
} from '@polyforge/pf-engine/runtime/core';
import {
  EventRecoveryParked, causeOperatorResume, parkClose, reconcile, recoverSeams, resumePaused, resumeRecord,
  revalidatePausedRecord,
} from '@polyforge/pf-engine/runtime/recover';
import { StatePaused, StateRecovering, StateRunning, jobOf } from '@polyforge/pf-engine/runtime/state';
import { sleep, waitFor } from './helpers.ts';
import {
  RecoverDeath, assertParked409, assertParkedRelease409, closeParkCleanup, drainParkWaiters, handleOB, newCloseParkRig,
  recoveryMsg, scriptStarts, settled, underLock, type CloseParkRig,
} from './go-recover-rig.ts';

async function dirExists(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/** newCloseParkRig with Go's cleanupBound of 50 ms. */
async function parkRig(wi: string): Promise<CloseParkRig> {
  const k = await newCloseParkRig(wi);
  recoverSeams.cleanupBoundMs = 50; // restored by the rig's cleanup
  return k;
}

/** waitRT (close_park_test.go:129): the next RTFinished, which must carry reason. */
async function waitRT(k: CloseParkRig, reason: string): Promise<void> {
  let reasonSeen: string | undefined;
  await waitFor(() => {
    for (const m of k.rig.toOB.drain()) {
      if (m.kind === 'wi_finished') {
        reasonSeen = m.reason;
        return true;
      }
    }
    return false;
  }, 5_000, 'RTFinished');
  assert.equal(reasonSeen, reason, 'RTFinished reason');
}

// ---------------------------------------------------------------------------
// park_guards_test.go

test('TestParkedReleaseOwnsTheJobAgainstRecovery', { timeout: 20_000 }, async () => {
  const k = await parkRig('wi_park_guard_recovery');
  try {
    const starts = scriptStarts(k.rig);
    await handleOB(k.r, { kind: OBSuperseded, spawn_n: 0, work_item: k.j.wi, reason: '', session_fp: k.j.sessionFingerprint });
    assert.ok(closeParked(k.j), 'precondition: the release did not park on the live Run');
    await handleOB(k.r, recoveryMsg(k.j, RecoverDeath));
    assert.equal(k.j.state, StateRunning, 'a recovery report over the parked release moved the job');
    assert.equal(k.event(EventRecoveryParked), 0, 'a recovery ran next to the parked release');

    await drainParkWaiters(k.r, k.j.wi, () => k.old.finish(), 1);
    assert.equal(k.event('session_superseded'), 1, 'the parked release must finish exactly once');
    assert.equal(jobOf(k.r, k.j.wi), null, 'the parked release must drop the job');
    assert.equal(starts.calls(), 0, 'the engine started for a released work item');
  } finally {
    await closeParkCleanup(k);
  }
});

test('TestParkedCloseOwnsTheJobAgainstReconcile', { timeout: 20_000 }, async () => {
  const k = await parkRig('wi_park_guard_reconcile');
  try {
    assertParked409(await settled(stop(k.r, null, k.j.wi, FinishWrapped)), 'the close of a live Run');
    const verifies = k.hub.verifyCount(k.j.wi);

    await underLock(k.r, k.j.wi, () => reconcile(k.r, k.j.wi));
    assert.equal(k.hub.verifyCount(k.j.wi), verifies, "the reconcile verified the parked job's session");
    assert.equal(k.parkedEvents().length, 1, 'the reconcile replayed the parked close: close_parked events');
    k.assertNoCapsuleWrite('a reconcile over the parked close');

    k.old.finish();
    await waitRT(k, FinishWrapped);
    assert.equal(k.hub.endCount(), 2, 'the parked close must finish exactly once: SessionEnd count (wrapping, done)');
    assert.equal(k.hub.lastEnd()?.status, 'done', 'the parked close must finish wrapped');
  } finally {
    await closeParkCleanup(k);
  }
});

test('TestReplacedParkWaiterStandsDown', { timeout: 20_000 }, async () => {
  const k = await parkRig('wi_park_guard_replaced');
  try {
    let first = 0;
    let second = 0;
    await underLock(k.r, k.j.wi, async () => {
      await settled(parkClose(k.r, k.j, 'close', FinishWrapped, async () => {
        first++;
      }));
      await settled(parkClose(k.r, k.j, parkKindRelease, 'session_released', async () => {
        second++;
      }));
    });

    await drainParkWaiters(k.r, k.j.wi, () => k.old.finish(), 2);
    assert.deepEqual([first, second], [0, 1], 'finishes after the Run exited: [replaced park, standing park]');
    assert.ok(!closeParked(k.j), 'the finished park is still marked');
  } finally {
    await closeParkCleanup(k);
  }
});

test('TestResumeRecordRefusesAParkedJob', { timeout: 20_000 }, async () => {
  const k = await parkRig('wi_park_guard_resume');
  try {
    const starts = scriptStarts(k.rig);
    k.j.state = StateRecovering; // the shape a parked recovery leaves
    await underLock(k.r, k.j.wi, () => settled(parkClose(k.r, k.j, parkKindRelease, 'session_released', async () => {})));

    let out: string | undefined;
    let err: unknown = null;
    await underLock(k.r, k.j.wi, async () => {
      try {
        out = await resumeRecord(k.r, k.j, causeOperatorResume, 'test resume');
      } catch (e) {
        err = e;
      }
    });
    const ae = asPfError(err);
    assert.ok(
      ae !== null && ae.code === ERROR_CODES.ErrDaemonConflict && ae.detail.includes('release of this work item is parked'),
      `resumeRecord over a parked release answered (${String(out)}, ${String(err)}), want the parked DAEMON-409`,
    );
    assert.equal(k.j.state, StateRecovering, 'resumeRecord moved the parked job');
    assert.equal(starts.calls(), 0, 'the engine started next to the parked release');
  } finally {
    await closeParkCleanup(k);
  }
});

// ---------------------------------------------------------------------------
// release_park_test.go

/** assertParkedRelease (release_park_test.go:66). */
async function assertParkedRelease(k: CloseParkRig, settledEvent: string): Promise<void> {
  await sleep(4 * 50);
  assert.equal(k.rig.scene.quarantined.length, 0, `rename(s) while the old Run is alive: ${k.rig.scene.quarantined.join(',')}`);
  assert.ok(await dirExists(k.j.capsuleDir), `the capsule ${k.j.capsuleDir} moved while the old Run is alive`);
  assert.equal(jobOf(k.r, k.j.wi), k.j, 'the record was dropped while the old Run is alive (a re-claim could start a second writer)');
  assert.equal(k.event(settledEvent), 0, `${settledEvent} emitted before the release could finish`);
  const ev = k.parkedEvents();
  assert.ok(ev.length === 1 && ev[0]!['kind'] === 'release', `the park must be named by one close_parked(kind=release) event, got ${JSON.stringify(ev)}`);
  assertParkedRelease409(await settled(stop(k.r, null, k.j.wi, FinishWrapped)), 'a close over the parked release');
}

test('TestSupersedeParksOnLiveRunThenQuarantines', { timeout: 20_000 }, async () => {
  const k = await parkRig('wi_release_park_superseded');
  try {
    await handleOB(k.r, { kind: OBSuperseded, spawn_n: 0, work_item: k.j.wi, reason: '', session_fp: k.j.sessionFingerprint });
    await assertParkedRelease(k, 'session_superseded');

    k.old.finish();
    // the release's last act is its event (after the quarantine and the drop)
    await waitFor(() => k.event('session_superseded') > 0, 5_000, 'the parked release to finish after the Run exited');
    assert.equal(jobOf(k.r, k.j.wi), null, 'the finished release must drop the record');
    assert.ok(!(await dirExists(k.j.capsuleDir)), 'the finished release must quarantine the capsule');
    assert.ok(k.rig.scene.quarantined.length > 0, 'the finished release must quarantine the capsule (renames)');
    assert.equal(k.event('session_superseded'), 1, 'the finished release must emit session_superseded once');
  } finally {
    await closeParkCleanup(k);
  }
});

test('TestNotOursReleaseParksOnLiveRunThenQuarantines', { timeout: 20_000 }, async () => {
  const k = await parkRig('wi_release_park_released');
  try {
    k.j.state = StatePaused;
    k.j.stopReason = FinishPaused;
    k.j.cleanPause = true;
    k.hub.hold(k.j.wi, 'another-machines-session', 'running');

    await underLock(k.r, k.j.wi, () => revalidatePausedRecord(k.r, k.j.wi));
    await assertParkedRelease(k, 'session_released');
    const err = await settled(resumePaused(k.r, null, k.j.wi));
    assert.ok(err !== null && String((err as Error).message).includes('release of this work item is parked'), `a resume over the parked release must answer the park, got ${String(err)}`);

    k.old.finish();
    await waitFor(() => k.event('session_released') > 0, 5_000, 'the parked release to finish after the Run exited');
    assert.equal(jobOf(k.r, k.j.wi), null, 'the finished release must drop the record');
    assert.ok(!(await dirExists(k.j.capsuleDir)), 'the finished release must quarantine the capsule');
    assert.ok(k.rig.scene.quarantined.length > 0, 'the finished release must quarantine the capsule (renames)');
    assert.equal(k.event('session_released'), 1, 'the finished release must emit session_released once');
  } finally {
    await closeParkCleanup(k);
  }
});

test('TestNotOursDropParksOnLiveRun', { timeout: 20_000 }, async () => {
  const k = await parkRig('wi_release_park_dropped');
  try {
    k.j.state = StatePaused;
    k.j.stopReason = FinishPaused;
    k.j.cleanPause = true;
    k.hub.held.set(k.j.wi, '');
    k.hub.status.set(k.j.wi, 'canceled');

    await underLock(k.r, k.j.wi, () => revalidatePausedRecord(k.r, k.j.wi));
    await assertParkedRelease(k, 'session_released');

    k.old.finish();
    await waitFor(() => jobOf(k.r, k.j.wi) === null, 5_000, 'the parked drop to finish after the Run exited');
    assert.ok(await dirExists(k.j.capsuleDir), 'an ended work item keeps its capsule in place');
    assert.equal(k.rig.scene.quarantined.length, 0, `an ended work item keeps its capsule in place (renames ${k.rig.scene.quarantined.join(',')})`);
  } finally {
    await closeParkCleanup(k);
  }
});
