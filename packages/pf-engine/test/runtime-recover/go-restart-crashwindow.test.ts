// go-restart-crashwindow.test.ts — Go runtime tests of the restart's kill -9 windows and the end_pending close's
// push-then-close (polyforge#286 dev.29 D1e; Go: internal/polyforge/runtime/endpending_push_test.go,
// crash_window_test.go, new3_crash_window_test.go). Each test builds the on-disk state a station killed at that
// point leaves and restarts from it. The capsule's git is the scene fake (Go: initGitCapsule and a bare hub); the two
// tests about the reap itself (the index lock, the claiming entry's orphan) run the real reap (D1b) against this
// test's own processes and markers unique to the run. crash_window_test.go's three scene tests
// (TestQuarantinedWorktreePointsAtItsOwnGitDir, TestCrashMidQuarantineKeepsPairing, TestCarrierFetchBlipDoesNotBlock)
// exercise scene.go, not restart.go: they are ported in test/runtime-scene/seal.test.ts (D1f).

import assert from 'node:assert/strict';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { protocol } from '../../../contract/index.ts';
import {
  FinishPaused, FinishWrapped, RTFinished, call, close, newRuntime, retry, sessionPathFor, stop, type Runtime,
} from '@polyforge/pf-engine/runtime/core';
import {
  closeBlocked, closeSettled, pausePending, recoverLifecycle, recoverSeams, restart, settleEndPending,
} from '@polyforge/pf-engine/runtime/recover';
import {
  StateEndPending, StatePaused, jobInfo, loadState, noteClaiming, type jobRecord,
} from '@polyforge/pf-engine/runtime/state';
import { Queue } from '../../../session/src/supervise/index.ts';
import { alive, owning, runMarker, until } from './procrig.ts';
import {
  FakeEngine, FakeHub, fakeSession, newTestRuntime, recordOf, seedJob, settleOps, sleep, waitFor, writeStateFile, type Rig,
} from './helpers.ts';

/** The real crash-orphan reap (D1b), captured before any rig swaps it for the fake. */
const realReapOrphans = recoverSeams.reapOrphans;

async function restartSettled(r: Runtime): Promise<void> {
  await restart(r, new AbortController().signal);
  await settleOps(r, 20_000);
}

function matrixRecord(rig: Rig, wi: string, init: Partial<jobRecord> = {}): jobRecord {
  const rec = recordOf(rig, wi, init);
  return { ...rec, transcript: sessionPathFor(rec.capsule_dir, rec.session_fingerprint), ...init };
}

async function records(r: Runtime): Promise<jobRecord[]> {
  return ((await loadState(r.statePath)).jobs ?? []).filter((x): x is jobRecord => x !== null);
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function settled(p: Promise<unknown>): Promise<Error | null> {
  try {
    await p;
    return null;
  } catch (err) {
    return err as Error;
  }
}

/** waitRetryIdle (endpending_push_test.go:90): no actor has work. */
async function waitRetryIdle(r: Runtime): Promise<void> {
  await waitFor(() => r.boxes.size === 0, 5_000, 'the actors to finish');
}

// endpending_push_test.go

test('TestEndPendingPushesTheChainBeforeTheClose', { timeout: 20_000 }, async () => {
  // partial: Go's chain lands at a real bare hub (rev-parse main == the local head); here the chain push is the
  // scene fake's push, its order against the SessionEnd read from one call log
  const hub = new FakeHub();
  const rig = await newTestRuntime({ endRetryBaseMs: 10, endRetryMaxMs: 20 }, hub);
  try {
    const wi = 'wi_b2push';
    const j = await seedJob(rig, wi);
    await mkdir(j.git.gitDir, { recursive: true }); // Go: initGitCapsule (closeBlocked pushes only a present chain)
    hub.hold(wi, j.sessionID, 'running');
    const push = recoverSeams.push;
    recoverSeams.push = async (o) => {
      try {
        const ok = await push(o);
        hub.log.push('push ok ' + o.workItemID);
        return ok;
      } catch (err) {
        hub.log.push('push failed ' + o.workItemID);
        throw err;
      }
    };
    // the git face is unreachable while the API answers: the close must NOT be sent before the chain is pushed
    rig.scene.pushOnlyErr.set(wi, new Error("fatal: unable to access 'http://hub/wi_b2push.git/': Failed to connect to hub port 80: Connection refused"));
    j.state = StateEndPending;
    j.endNote = 'bounded fail';
    await call(rig.r, null, wi, async () => retry(rig.r, j));
    await sleep(80);
    assert.equal(hub.endCount(), 0, 'the blocked close went out before the chain push landed');
    assert.notEqual(jobInfo(rig.r, wi), null, 'the end_pending record must be kept while the push fails');
    assert.ok(hub.log.includes('push failed ' + wi), 'the retry pushed the chain first');

    // the git face is back: push, then close
    rig.scene.pushOnlyErr.delete(wi);
    await waitFor(() => jobInfo(rig.r, wi) === null, 5_000, 'the end_pending close to settle');
    await waitRetryIdle(rig.r);
    const pushedAt = hub.log.indexOf('push ok ' + wi);
    const endAt = hub.log.indexOf('end ' + wi + ' parked');
    assert.ok(pushedAt >= 0 && endAt > pushedAt, `the chain must land before the close: ${hub.log.join(' | ')}`);
    assert.equal(hub.endCount(), 1);
    assert.equal(hub.lastEnd()?.status, 'parked', 'the blocked close must land once');
  } finally {
    await rig.cleanup();
  }
});

test('TestEndPendingPushFailureWithSessionGoneSettles', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_b2gone';
    const j = await seedJob(rig, wi);
    await mkdir(j.git.gitDir, { recursive: true });
    hub.hold(wi, 'another-session', 'running');
    rig.scene.pushOnlyErr.set(wi, new Error("fatal: unable to access 'http://hub/wi_b2gone.git/': Failed to connect to hub port 80: Connection refused"));
    j.state = StateEndPending;
    // endPendingAttempt: one attempt of the end_pending close on its actor (reconcile's end_pending step)
    const ok = await call(rig.r, null, wi, async () => {
      const s = (await closeBlocked(rig.r, j, true)) === closeSettled;
      if (s) await settleEndPending(rig.r, j);
      return s;
    });
    assert.ok(ok, 'a session that no longer holds the WI must settle the end_pending close');
    assert.equal(jobInfo(rig.r, wi), null, 'the settled record must be dropped');
  } finally {
    await rig.cleanup();
  }
});

// crash_window_test.go

test('TestRestartClearsIndexLockLeftByKilledCommit', { timeout: 20_000 }, async () => {
  // partial: the commit-dirty push is the scene fake's (Go: the dirty file lands at a bare hub); the lock removal
  // is the real reap's (D1b, with this runtime's gitDirFor)
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  recoverSeams.reapOrphans = realReapOrphans;
  try {
    const wi = runMarker('wi_cr3_lock');
    const rec = matrixRecord(rig, wi);
    await writeStateFile(rig, [rec]);
    hub.hold(wi, rec.session_id, 'running');
    await mkdir(rec.capsule_dir, { recursive: true });
    await writeFile(join(rec.capsule_dir, 'dirty.txt'), 'unflushed\n');
    await mkdir(rec.git_dir, { recursive: true });
    const lock = join(rec.git_dir, 'index.lock');
    await writeFile(lock, 'torn index');
    await restartSettled(rig.r);
    await waitFor(() => rig.engine.starts.length > 0, 10_000, 'the restart to recover the work item');
    assert.ok(!(await exists(lock)), "the dead commit's index.lock must be gone after the reap");
    assert.ok(rig.scene.commits.some((c) => c.wi === wi && c.message === 'recover: commit dirty capsule before re-derivation'),
      "the recovery's commit-dirty push must run");
  } finally {
    await rig.cleanup();
  }
});

test('TestCrashMidPauseReplaysThePause', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_cr11_pause';
    const rec = matrixRecord(rig, wi, { state: StatePaused, stop_reason: FinishPaused, clean_pause: true });
    hub.hold(wi, rec.session_id, 'running');
    await mkdir(rec.capsule_dir, { recursive: true });
    await writeStateFile(rig, [rec]);
    await restartSettled(rig.r);
    assert.equal(rig.engine.starts.length, 0, "the operator's pause must not be resumed by a restart");
    assert.equal(hub.endCount(), 1, 'the pending pause must land at the hub');
    assert.equal(hub.lastEnd()?.status, 'paused');
    assert.equal(hub.lastEnd()?.clean_pause, true, 'the landed pause is clean');
    const recs = await records(rig.r);
    assert.equal(recs.length, 1);
    assert.equal(recs[0]?.state, StatePaused, 'the paused record must be retained');
  } finally {
    await rig.cleanup();
  }
});

test('TestAttachClearsCleanPauseBeforeTheHubFlips', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_cr11_attach';
    const rec = matrixRecord(rig, wi, { state: StatePaused, stop_reason: FinishPaused, clean_pause: true });
    hub.hold(wi, rec.session_id, 'paused'); // the operator's pf answer cleared clean_pause
    await mkdir(rec.capsule_dir, { recursive: true });
    await writeStateFile(rig, [rec]);
    const gate = hub.hangCall('attach', wi);
    const done = restart(rig.r, new AbortController().signal);
    await gate.entered();
    const recs = await records(rig.r);
    gate.open();
    await done;
    await settleOps(rig.r, 10_000);
    assert.equal(recs.length, 1);
    assert.ok(!recs[0]!.clean_pause && !pausePending(recs[0]!),
      `at the attach the record must no longer read as a pending pause: ${JSON.stringify(recs[0])}`);
  } finally {
    await rig.cleanup();
  }
});

test('TestPauseReplayFailureRetriesUntilItLands', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({ endRetryBaseMs: 10 }, hub);
  try {
    const wi = 'wi_cr11_blip';
    const rec = matrixRecord(rig, wi, { state: StatePaused, stop_reason: FinishPaused, clean_pause: true });
    hub.hold(wi, rec.session_id, 'running');
    hub.end.set(wi, new Error('connection refused'));
    await mkdir(rec.capsule_dir, { recursive: true });
    await writeStateFile(rig, [rec]);
    await restartSettled(rig.r);
    await sleep(100); // several failed retries
    assert.equal(jobInfo(rig.r, wi)?.state, StatePaused, 'a failed pause replay must keep the record paused');
    hub.end.delete(wi);
    await waitFor(() => hub.status.get(wi) === 'paused', 5_000, 'the pause to land');
    assert.equal(rig.engine.starts.length, 0, "the operator's pause must never be resumed");
    assert.equal(hub.lastEnd()?.clean_pause, true, 'the landed pause must be clean');
  } finally {
    await rig.cleanup();
  }
});

test('TestRestartReapsOrphanOfClaimingEntry', { timeout: 30_000 }, () => owning(async (o) => {
  // orphanWatchSpawner: whether the orphan step process was still alive when the runtime started a new step
  let orphan = 0;
  let aliveAtSpawn = false;
  let engine: FakeEngine | null = null;
  const hub = new FakeHub();
  const rig = await newTestRuntime({
    agentStarter: async (signal, input) => {
      if (orphan > 0 && (await alive(orphan))) aliveAtSpawn = true;
      return engine!.starter(signal, input);
    },
  }, hub);
  engine = rig.engine;
  recoverSeams.reapOrphans = realReapOrphans;
  try {
    const wi = runMarker('wi_claiming_orphan');
    o.marker(wi, 'm-test');
    const session = fakeSession(wi);
    await noteClaiming(rig.r, wi, session, null);
    hub.hold(wi, session, 'running');
    orphan = o.start('sleep', ['300'], { env: { ...process.env, PF_WI_ID: wi, PF_DAEMON_ID: rig.r.cfg.machineID ?? '' } }).pid!;
    await restartSettled(rig.r);
    assert.ok(await until(async () => !(await alive(orphan))), "the crashed station's step process of a claiming work item survived the restart");
    await waitFor(() => rig.engine.starts.length > 0, 5_000, 'test premise: the claim replay must start a step');
    assert.ok(!aliveAtSpawn, 'a new step started while the orphan step process was still running (two writers)');
  } finally {
    await rig.cleanup();
  }
}));

// new3_crash_window_test.go

test('TestRestartForgetsPendingWrapOfRetainedPausedRecord', { timeout: 30_000 }, async () => {
  // Phase 1: the operator pause, through the real close path
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  let r2: Runtime | null = null;
  try {
    const wi = 'wi_new3';
    const sess = fakeSession(wi);
    hub.hold(wi, sess, 'running');
    await seedJob(rig, wi);
    await stop(rig.r, null, wi, FinishPaused);
    const msg = rig.toOB.drain()[0];
    assert.deepEqual([msg?.kind, msg?.reason], [RTFinished, FinishPaused], 'the pause close must release observe with RTFinished(paused)');

    // Phase 2: the wrap close of the retained paused record; the scripted SessionEnd failure is the crash stand-in
    hub.end.set(wi, new Error('daemon crashed before SessionEnd reached the server (scripted)'));
    assert.notEqual(await settled(stop(rig.r, null, wi, FinishWrapped)), null, 'the wrap close must surface the scripted session-end failure');
    const recs = await records(rig.r);
    assert.equal(recs.length, 1, 'the crash-window state must retain exactly one record');
    assert.ok(recs[0]?.state === StatePaused && recs[0].clean_pause, 'the crash-window record must still be the retained paused shape');
    assert.equal(recs[0]?.stop_reason, FinishWrapped, 'the crash-window record must carry the pending wrap intent (stop_reason)');
    close(rig.r); // the crash itself
    await settleOps(rig.r, 10_000);

    // Phase 3: the station restart; the hub never heard the wrap: paused + clean_pause under our session
    const hub2 = new FakeHub();
    hub2.hold(wi, sess, 'paused');
    hub2.cleanPause.set(wi, true);
    const events: string[] = [];
    const engine2 = new FakeEngine();
    r2 = newRuntime(
      { ...rig.r.cfg, agentStarter: engine2.starter, eventTap: (w, kind) => events.push(w + '/' + kind) },
      hub2, null, new Queue<protocol.RTMsg>(), new Queue<protocol.OBMsg>(),
      { lifecycle: recoverLifecycle, tokens: { revokeWI: () => 0, revokeDispatch: () => 0 } },
    );
    const restartErr = await settled(restartSettled(r2));
    const surfaced = events.length > 0;
    const replayed = hub2.ends.some((e) => e.status === 'wrapped' && e.session_id === sess);
    assert.ok(replayed || surfaced || restartErr !== null,
      `REPORTED FAILURE (review NEW-3): the restart silently forgot the pending wrap close of the retained-Paused record (ends=${JSON.stringify(hub2.ends)}, events=${events.join(' ')}, records=${JSON.stringify(await records(r2))})`);
  } finally {
    if (r2 !== null) {
      close(r2);
      await settleOps(r2, 10_000).catch(() => {});
    }
    await rig.cleanup();
  }
});
