// go-recover-deferred.test.ts — the Go tests the runtime-core lane (D1d) deferred to the recovery lane because they
// reach recover.go's boundedFail/recoverCore/startEngine, ported by name (polyforge#286 dev.29 D1e; Go:
// internal/polyforge/runtime/close_park_test.go, release_monitor_test.go, shutdown_cancel_test.go) over the recovery
// rig (helpers.ts: the REAL recovery Lifecycle). The Go rig's real git capsule and bare remote are the rig's scene
// fakes here (a push is a recorded commit; a hung push is a push gate; a sealed scene is a recorded seal), and the
// driver Run that ignores its cancellation is a FakeHandle with outlive=true.

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ERROR_CODES, type protocol } from '@polyforge/pf-core/contract';
import { asPfError } from '@polyforge/pf-core/errors';
import { FinishBlocked, FinishWrapped, RTFinished, call, close, start, stop, type Runtime } from '@polyforge/pf-engine/runtime/core';
import { boundedFail, recoverCore } from '@polyforge/pf-engine/runtime/recover';
import {
  StateRecovering, StateRunning, jobInfo, jobOf, loadState, transition, type JobCore,
} from '@polyforge/pf-engine/runtime/state';
import {
  FakeHub, Gate, installOldAgent, newTestRuntime, seedJob, sleep, waitFor, within, type Rig, type seams,
} from './helpers.ts';

/** promptly (claim_hub_offlock_test.go:24): the bound of an answer that must not wait on a hung call. */
const promptly = 10_000;

/** underLock (testhelpers_test.go:1022): fn as a turn of wi's actor, waited for (its error dropped, as Go's `_ =`). */
async function underLock(r: Runtime, wi: string, fn: () => Promise<unknown>): Promise<void> {
  await call(r, null, wi, async () => {
    await fn();
  }).catch(() => {});
}

/** recoverOp (testhelpers_test.go:1071): one recovery of j's current derivation through its actor. */
async function recoverOp(r: Runtime, j: JobCore, cause: string, detail: string): Promise<void> {
  await call(r, null, j.wi, async () => {
    if (jobOf(r, j.wi) === j && j.state === StateRunning) await recoverCore(r, r.signal, j, cause, detail);
  }).catch(() => {});
}

async function settled(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
    return null;
  } catch (err) {
    return err;
  }
}

/** endPendingRuntime (d2_recovery_test.go:94): a RECOVERING job the hub holds, with a fast retry chain. */
async function endPendingRuntime(hub: FakeHub): Promise<{ rig: Rig; j: JobCore }> {
  const rig = await newTestRuntime({ endRetryBaseMs: 10, endRetryMaxMs: 20 }, hub);
  const j = await seedJob(rig, 'wi_d2_end');
  hub.hold(j.wi, j.sessionID, 'running');
  transition(j, StateRecovering); // boundedFail's real entry state
  return { rig, j };
}

/** assertParked409 (close_park_test.go:120): the DAEMON-409 naming the parked close. */
function assertParked409(err: unknown, what: string): void {
  const ae = asPfError(err);
  assert.ok(
    ae !== null && ae.code === ERROR_CODES.ErrDaemonConflict && ae.detail.includes('close is parked'),
    `${what}: want the DAEMON-409 naming the parked close, got ${String(err)}`,
  );
}

/** waitRT (close_park_test.go:128): the next RTFinished, which must carry reason. */
async function waitRT(rig: Rig, reason: string): Promise<void> {
  let fin: protocol.RTMsg | undefined;
  await waitFor(() => {
    for (const m of rig.toOB.drain()) {
      if (m.kind === RTFinished) {
        fin = m;
        return true;
      }
    }
    return false;
  }, 5_000, 'RTFinished');
  assert.equal(fin!.reason, reason, `RTFinished(${fin!.reason}), want ${reason}`);
}

// ---------------------------------------------------------------------------
// close_park_test.go

test('TestBoundedFailParksOnLiveRunThenBlocks', { timeout: 20_000 }, async () => {
  // newCloseParkRig: one job held by a driver Run that ignores its cancellation (bridge shape, pid 0)
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const cleanupBoundMs = 200; // helpers.ts's recoverSeams.cleanupBoundMs
    const j = await seedJob(rig, 'wi_close_park_blocked');
    hub.hold(j.wi, j.sessionID, 'running');
    const old = installOldAgent(j);
    old.outlive = true;
    await writeFile(join(j.capsuleDir, 'late-work.txt'), 'dirty\n'); // the old Run's last, uncommitted output
    transition(j, StateRecovering); // boundedFail's real entry state

    await underLock(rig.r, j.wi, () => boundedFail(rig.r, rig.r.signal, j, 'recovery budget exhausted (test)'));
    assert.equal(j.state, StateRecovering, 'parked verdict state');
    const ev = rig.events.filter((e) => e.kind === 'close_parked').map((e) => e.body);
    assert.equal(ev.length, 1, `the park must be named by one close_parked event, got ${JSON.stringify(ev)}`);
    assert.equal(ev[0]!['reason'], FinishBlocked, 'the park must be named by one close_parked event');
    assertParked409(await settled(stop(rig.r, null, j.wi, FinishWrapped)), 'a close over the parked verdict');
    await sleep(4 * cleanupBoundMs);
    // assertNoCapsuleWrite: no push, no SessionEnd, no commit, no WIP save and no read-only seal next to the Run
    assert.equal(hub.endCount(), 0, 'parked blocked verdict: a SessionEnd while the old Run is alive');
    assert.equal(rig.scene.pushes.length, 0, 'parked blocked verdict: the capsule was pushed while the old Run is alive');
    assert.equal(rig.scene.commits.length, 0, 'parked blocked verdict: a commit ran next to the live Run');
    assert.equal(rig.scene.wipSaves.length, 0, 'parked blocked verdict: a WIP save ran next to the live Run');
    assert.equal(rig.scene.sealed.length, 0, 'parked blocked verdict: the capsule was sealed read-only next to the live Run');

    old.finish();
    await waitRT(rig, FinishBlocked);
    await waitFor(() => jobOf(rig.r, j.wi) === null, 5_000, 'the parked verdict to settle');
    assert.equal(hub.endCount(), 1, 'the resumed verdict must end the session once');
    assert.equal(hub.lastEnd()?.status, 'blocked', 'the resumed verdict must end the session as blocked');
    assert.deepEqual(rig.scene.commits.map((c) => c.wi), [j.wi], 'the resumed verdict commits the dirty capsule');
    const head = rig.scene.head;
    assert.ok(head !== '' && hub.lastEnd()?.head_sha === head, `the blocked verdict must carry the committed head ${head}, got ${hub.lastEnd()?.head_sha}`);
  } finally {
    await rig.cleanup();
  }
});

// ---------------------------------------------------------------------------
// release_monitor_test.go

test('TestBoundedFailReleasesTheMonitorBeforeSessionEnd', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const { rig, j } = await endPendingRuntime(hub);
  try {
    const endsSeen: number[] = [];
    rig.r.cfg.releaseMonitor = () => {
      endsSeen.push(hub.ends.length);
    };
    await underLock(rig.r, j.wi, () => boundedFail(rig.r, null, j, 'boom'));
    assert.equal(hub.ends.length, 1, 'SessionEnd calls');
    assert.deepEqual(endsSeen, [0], 'monitor releases (SessionEnds seen at each): exactly one, before SessionEnd');
  } finally {
    await rig.cleanup();
  }
});

// ---------------------------------------------------------------------------
// shutdown_cancel_test.go

test('TestShutdownHungRecoveryPushRelaunchesNothing', { timeout: 30_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  const { r } = rig;
  try {
    const a = 'wi_sl_rec';
    await start(r, null, a, {});
    // stallPushes: a's commit-dirty push hangs until released
    const gate = new Gate();
    rig.scene.pushGates.set(a, gate);
    const ja = jobOf(r, a)!;
    const spawns = rig.engine.starts.length;
    const recovered = recoverOp(r, ja, 'agent exited', '');
    await waitFor(() => gate.didEnter && r.boxes.has(a), 5_000, a + ' to reach its stalled push');

    await within(Promise.resolve(close(r)), promptly, 'the shutdown during the hung recovery push');
    gate.open();
    await within(recovered, 20_000, 'the recovery');
    assert.equal(rig.engine.starts.length - spawns, 0, 'the recovery relaunched an agent behind the latch');
    const ji = jobInfo(r, a);
    assert.equal(ji?.state, StateRecovering, 'job after the latched recovery: RECOVERING');
    assert.equal(ji?.agent, null, 'job after the latched recovery: no agent');
    const recs = (await loadState(r.statePath)).jobs ?? [];
    assert.deepEqual(recs.map((x) => x!.state), [StateRecovering], 'persisted records = the recovering record');
  } finally {
    await rig.cleanup();
  }
});

test('TestShutdownLateBoundRecoveryStaysRecovering', { timeout: 30_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  const { r } = rig;
  try {
    const a = 'wi_sl_late_rec';
    await start(r, null, a, {});
    rig.toOB.drain();
    // the engine start parks until the test lets it bind (Go: entered/proceed around the inner starter)
    const inner = r.cfg.agentStarter!;
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    let h: seams.AgentHandle | null = null;
    r.cfg.agentStarter = async (signal, input) => {
      entered.resolve();
      await proceed.promise;
      h = await inner(signal, input);
      return h;
    };
    const done = recoverOp(r, jobOf(r, a)!, 'agent exited', '');
    await within(entered.promise, promptly, 'the relaunch to start');
    await within(Promise.resolve(close(r)), promptly, 'the shutdown during a relaunch');
    proceed.resolve();
    await within(done, 20_000, 'the recovery');
    const bound = h as seams.AgentHandle | null;
    assert.ok(bound !== null && !bound.alive(), 'the late-bound relaunch was not torn down');
    const ji = jobInfo(r, a);
    assert.equal(ji?.state, StateRecovering, 'job after the late relaunch: RECOVERING');
    assert.equal(ji?.agent, null, 'job after the late relaunch: no agent');
    assert.deepEqual(rig.toOB.drain(), [], 'a late-bound relaunch announced nothing');
  } finally {
    await rig.cleanup();
  }
});
