// go-restart-offlock.test.ts — the Go runtime's off-lock / B8 tests the runtime-core lane (D1d) deferred to D1e: a
// hung hub call, clone or push of one work item occupies only that work item's actor while another one starts,
// pauses, RESUMES (ResumePaused, restart.go) and wraps; a shutdown during a hung resume verify attaches nothing; a
// Restart's replay clone runs outside the tables (polyforge#286 dev.29 D1e; Go: internal/polyforge/runtime/
// claim_hub_offlock_test.go, b8_close_outside_opmu_test.go, b8_claim_outside_opmu_test.go). The tests the core lane
// ported without their ResumePaused / Restart part get that part here, named "<Go name> (restart half)". A hung
// clone is the rig's gated prepareCapsule (Go: a hanging TCP remote), a hung push its gated commitPush.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ERROR_CODES, type protocol } from '@polyforge/pf-core/contract';
import { asPfError } from '@polyforge/pf-core/errors';
import {
  FinishFailed, FinishPaused, FinishWrapped, OBSuperseded, RTFinished, RTStarted, applyOB, busy, call, close,
  hubUnavailable, isClaimDeferred, newRuntime, start, stop, type Runtime,
} from '@polyforge/pf-engine/runtime/core';
import {
  ResumeAlreadyLive, ResumeAttached, recoverLifecycle, restart, resumePaused,
} from '@polyforge/pf-engine/runtime/recover';
import {
  StateClaiming, StatePaused, StateRunning, StateSealing, jobInfo, jobOf, loadClaiming, noteClaiming,
} from '@polyforge/pf-engine/runtime/state';
import { Queue } from '@polyforge/pf-engine/supervise';
import { FakeEngine, FakeHub, Gate, fakeSession, newTestRuntime, pending, settleOps, waitFor, within, type Rig } from './helpers.ts';

/** promptly (claim_hub_offlock_test.go:24): the other work item's door did not wait on the hung call */
const promptly = 10_000;

async function settled(p: Promise<unknown>): Promise<Error | null> {
  try {
    await p;
    return null;
  } catch (err) {
    return err as Error;
  }
}

async function outcome(p: Promise<string>): Promise<{ out: string; err: Error | null }> {
  try {
    return { out: await p, err: null };
  } catch (err) {
    return { out: '', err: err as Error };
  }
}

/** startLive (claim_hub_offlock_test.go:53): starts wi and consumes its RTStarted. */
async function startLive(rig: Rig, wi: string): Promise<void> {
  await start(rig.r, null, wi, {});
  const m = rig.toOB.drain().at(-1);
  assert.deepEqual([m?.kind, m?.work_item], [RTStarted, wi]);
}

/** pauseRetained (claim_hub_offlock_test.go:69): a retained paused record whose clean_pause the operator cleared. */
async function pauseRetained(rig: Rig, wi: string): Promise<void> {
  await stop(rig.r, null, wi, FinishPaused);
  const m = rig.toOB.drain().at(-1);
  assert.deepEqual([m?.kind, m?.reason], [RTFinished, FinishPaused]);
  rig.hub.cleanPause.set(wi, false);
}

function attachCount(hub: FakeHub, wi: string): number {
  return hub.attaches.filter((a) => a.work_item_id === wi).length;
}

function endsOf(hub: FakeHub, sess: string) {
  return hub.ends.filter((e) => e.session_id === sess);
}

/** stillPending (b8_close_outside_opmu_test.go:117): none of ps answered after 200 ms. */
async function stillPending(what: string, ...ps: Promise<unknown>[]): Promise<void> {
  for (const p of ps) assert.ok(await pending(p, 200), `${what} answered while the work item's operation hangs`);
}

/** stallPushes: wi's capsule pushes park until release(), then fail (the push never landed). */
function stallPushes(rig: Rig, wi: string): () => void {
  const g = new Gate();
  rig.scene.pushGates.set(wi, g);
  rig.scene.pushErr.set(wi, new Error('push stalled, then refused (scripted)'));
  return () => g.open();
}

/** A hung clone of wi (the claim's scene parks until the gate opens or the claim aborts). */
function hangClone(rig: Rig, wi: string): Gate {
  const g = new Gate();
  rig.scene.cloneGates.set(wi, g);
  return g;
}

async function journaled(r: Runtime, wi: string) {
  return (await loadClaiming(r)).get(wi) ?? null;
}

function secondStation(rig: Rig): { r2: Runtime; engine2: FakeEngine } {
  const engine2 = new FakeEngine();
  const r2 = newRuntime(
    { ...rig.r.cfg, agentStarter: engine2.starter },
    rig.hub, null, new Queue<protocol.RTMsg>(), new Queue<protocol.OBMsg>(),
    { lifecycle: recoverLifecycle, tokens: { revokeWI: () => 0, revokeDispatch: () => 0 } },
  );
  return { r2, engine2 };
}

// claim_hub_offlock_test.go

for (const kind of ['probe', 'verify', 'claim'] as const) {
  test(`TestOffLockHungClaimHubCallLeavesOthersResponsive/${kind} (restart half)`, { timeout: 30_000 }, async () => {
    // the other work item's ResumePaused while A's hub call hangs (the rest of the Go test is runtime-core's port)
    const hub = new FakeHub();
    const rig = await newTestRuntime({}, hub);
    const { r } = rig;
    try {
      const a = 'wi_off_a';
      const b = 'wi_off_b';
      if (kind === 'verify') {
        hub.claimFaults = [{ err: new Error('connection reset (scripted)'), afterCommit: true }];
        assert.ok(hubUnavailable(await settled(start(r, null, a, {}))), 'the lost-answer Start answers the typed transient');
      }
      const g = hub.hangCall(kind, a);
      const aP = settled(start(r, null, a, {}));
      await within(g.entered(), promptly, `${kind} of ${a}`);
      await within(startLive(rig, b), promptly, 'start of another work item');
      await within(pauseRetained(rig, b), promptly, 'pause of another work item');
      const res = await within(outcome(resumePaused(r, null, b)), promptly, 'resume of another work item');
      assert.deepEqual([res.out, res.err], [ResumeAttached, null], `ResumePaused(${b})`);
      await within(stop(r, null, b, FinishWrapped), promptly, 'wrap of another work item');
      assert.ok(await pending(aP), 'the hung start still waits');
      g.open();
      assert.equal(await within(aP, 10_000, 'the hung start'), null);
      assert.equal(jobInfo(r, a)?.state, StateRunning);
    } finally {
      await rig.cleanup();
    }
  });
}

test('TestOffLockResumeHungVerifyWhileAnotherCloses', { timeout: 30_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  const { r } = rig;
  try {
    const p = 'wi_res_p';
    const q = 'wi_res_q';
    await startLive(rig, p);
    await pauseRetained(rig, p);
    await startLive(rig, q);
    const g = hub.hangCall('verify', p);
    const res = outcome(resumePaused(r, null, p));
    await within(g.entered(), promptly, "the resume's verify");
    await within(stop(r, null, q, FinishWrapped), promptly, 'wrap of another work item');
    const again = outcome(resumePaused(r, null, p));
    const startP = settled(start(r, null, p, {}));
    await stillPending('the doors of the resuming work item', res, again, startP);
    g.open();
    assert.deepEqual(Object.values(await within(res, promptly, 'the hung resume')), [ResumeAttached, null], 'resume after the hub answered');
    assert.deepEqual(Object.values(await within(again, promptly, 'the queued second resume')), [ResumeAlreadyLive, null], 'the queued second resume');
    assert.notEqual(await within(startP, promptly, 'the queued start'), null, 'a start of the resumed work item answered nil');
    assert.equal(attachCount(hub, p), 1, `${p} attached more than once`);
    assert.equal(jobInfo(r, p)?.state, StateRunning, `${p} after the resume`);
  } finally {
    await rig.cleanup();
  }
});

test('TestOffLockStopDuringHungAttach', { timeout: 30_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  const { r } = rig;
  try {
    const p = 'wi_att_p';
    await startLive(rig, p);
    await pauseRetained(rig, p);
    const g = hub.hangCall('attach', p);
    const res = outcome(resumePaused(r, null, p));
    await within(g.entered(), promptly, "the resume's attach");
    const stopP = settled(stop(r, null, p, FinishWrapped));
    await stillPending('the Stop during the attach', res, stopP);
    g.open();
    assert.equal((await within(res, promptly, 'the hung resume')).err, null, 'resume');
    assert.equal(await within(stopP, promptly, 'the queued Stop'), null, 'the queued Stop after the resume settled');
    assert.equal(attachCount(hub, p), 1, 'no double attach');
  } finally {
    await rig.cleanup();
  }
});

test('TestOffLockShutdownDuringHungResumeVerify', { timeout: 30_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  const { r } = rig;
  try {
    const p = 'wi_res_sd';
    await startLive(rig, p);
    await pauseRetained(rig, p);
    const g = hub.hangCall('verify', p);
    const res = outcome(resumePaused(r, null, p));
    await within(g.entered(), promptly, "the resume's verify");
    close(r);
    g.open();
    const { err } = await within(res, promptly, 'the hung resume');
    assert.equal(asPfError(err)?.code, ERROR_CODES.ErrDaemonGone, `resume after the shutdown latch = ${String(err)}, want DAEMON-410`);
    assert.equal(attachCount(hub, p), 0, 'attached behind the shutdown');
    assert.equal(jobInfo(r, p)?.state, StatePaused, 'record after the refused resume');
  } finally {
    await rig.cleanup();
  }
});

// b8_close_outside_opmu_test.go

test('TestB8HungSealPushLeavesOtherWorkItemsResponsive (restart half)', { timeout: 30_000 }, async () => {
  // the whole Go test with its ResumePaused calls (of B, and the queued one of A)
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  const { r } = rig;
  try {
    const a = 'wi_b8r_a';
    const b = 'wi_b8r_b';
    await start(r, null, a, {});
    await start(r, null, b, {});
    const release = stallPushes(rig, a);
    const sessA = jobOf(r, a)!.sessionID;
    const stopA = settled(stop(r, null, a, FinishWrapped));
    await waitFor(() => rig.scene.pushGates.get(a)!.didEnter && busy(r, a), promptly, "A's push");
    assert.equal(jobInfo(r, a)?.state, StateSealing, 'A during its push');
    await within(stop(r, null, b, FinishPaused), promptly, 'pause of B');
    hub.cleanPause.set(b, false); // the operator's pf resume PATCH
    const resB = await within(outcome(resumePaused(r, null, b)), promptly, 'resume of B');
    assert.deepEqual([resB.out, resB.err], [ResumeAttached, null], 'ResumePaused(B)');
    await within(stop(r, null, b, FinishWrapped), promptly, 'wrap of B');
    assert.equal(jobOf(r, b), null, "B's wrap left its record");
    const secondA = settled(stop(r, null, a, FinishFailed));
    const resumeA = outcome(resumePaused(r, null, a));
    await stillPending("A's operations", stopA, secondA, resumeA);
    release();
    assert.equal(await within(stopA, promptly, "A's close"), null, "A's close");
    assert.match((await within(secondA, promptly, 'the second close of A'))?.message ?? '', /no active job/,
      "the queued second close of A answers the settled close's no-active-job");
    assert.notEqual((await within(resumeA, promptly, 'the resume of A')).err, null, 'the queued resume of the closed A answered nil');
    assert.deepEqual(endsOf(hub, sessA).map((e) => e.status), ['blocked'], 'the failed seal push degrades the wrap');
    assert.equal(jobOf(r, a), null, "A's close left its record");
  } finally {
    await rig.cleanup();
  }
});

test('TestB8HungRecoveryPushLeavesOtherWorkItemsResponsive', { timeout: 30_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  const { r } = rig;
  try {
    const a = 'wi_b8v_a';
    const b = 'wi_b8v_b';
    await start(r, null, a, {});
    await start(r, null, b, {});
    const release = stallPushes(rig, a);
    const ja = jobOf(r, a)!;
    const spawns = rig.engine.starts.length;
    // recoverOp: one recovery of A's current derivation through its actor
    const recovered = call(r, null, a, async () => {
      if (jobOf(r, a) === ja && ja.state === StateRunning) await r.lc.recoverCore(r.signal, ja, 'agent exited', '');
    });
    await waitFor(() => rig.scene.pushGates.get(a)!.didEnter && busy(r, a), promptly, "A's recovery push");
    await within(stop(r, null, b, FinishPaused), 20_000, 'pause of B');
    // a supersession verdict meanwhile queues: it never quarantines the scene under the push, and applies once the
    // recovery settled
    const superseded = settled(call(r, null, a, () => applyOB(r, {
      kind: OBSuperseded, spawn_n: 0, work_item: a, reason: '', session_fp: ja.sessionFingerprint,
    })));
    await stillPending('the supersession', superseded);
    assert.equal(jobOf(r, a), ja, 'a supersession during the recovery push dropped the job');
    release();
    await within(recovered, 20_000, 'the recovery');
    assert.equal(await within(superseded, 20_000, 'the supersession'), null);
    assert.equal(rig.engine.starts.length, spawns + 1, 'the recovery relaunched once');
    assert.equal(jobOf(r, a), null, 'the queued supersession did not release A after its recovery');
  } finally {
    await rig.cleanup();
  }
});

test('TestB8RestartReplayCloneOutsideOpMu', { timeout: 30_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  const { r } = rig;
  try {
    const slow = 'wi_b8j_slow';
    const other = 'wi_b8j_other';
    const g = hangClone(rig, slow);
    // a claim that landed before a crash: journaled, never registered
    const sess = fakeSession(slow);
    await noteClaiming(r, slow, sess, null);
    await hub.sessionClaim({ work_item_id: slow, session_id: sess, machine_id: 'm-test' } as Parameters<FakeHub['sessionClaim']>[0]);
    await within(restart(r, new AbortController().signal), 20_000, 'Restart with a hung replay clone');
    await waitFor(() => jobOf(r, slow)?.state === StateClaiming && g.didEnter, 20_000, 'the replay clone in flight');
    await within(start(r, null, other, {}), 20_000, 'Start of another work item');
    close(r);
    await settleOps(r, 20_000);
    const got = await journaled(r, slow);
    assert.equal(got?.session_id, sess, 'the journal keeps the original entry after the deferred replay');
    assert.equal(endsOf(hub, sess).length, 0, 'the deferred replay ended its session');
  } finally {
    await rig.cleanup();
  }
});

// b8_claim_outside_opmu_test.go

test('TestB8HungCloneLeavesOtherWorkItemsResponsive (restart half)', { timeout: 30_000 }, async () => {
  // the other work item's ResumePaused while the slow one's clone hangs
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  const { r } = rig;
  try {
    const slow = 'wi_b8_slow';
    const fast = 'wi_b8_fast';
    hangClone(rig, slow);
    const slowP = settled(start(r, null, slow, {}));
    await waitFor(() => jobOf(r, slow)?.state === StateClaiming && jobOf(r, slow)?.claimCancel !== null, 10_000, `${slow} CLAIMING`);
    await within(startLive(rig, fast), 20_000, 'Start of another work item');
    await within(stop(r, null, fast, FinishPaused), 20_000, 'pause of another work item');
    hub.cleanPause.set(fast, false); // the operator's pf resume PATCH
    const res = await within(outcome(resumePaused(r, null, fast)), 20_000, 'resume of another work item');
    assert.deepEqual([res.out, res.err], [ResumeAttached, null], `ResumePaused(${fast})`);
    assert.equal(jobInfo(r, slow)?.state, StateClaiming, 'the hung claim did not move on its own');
    await within(stop(r, null, slow, FinishWrapped), 20_000, 'wrap of the CLAIMING work item');
    assert.notEqual(await slowP, null, 'the hung Start answers ErrClaimClosed');
  } finally {
    await rig.cleanup();
  }
});

test('TestB8ShutdownDuringCloneDefersAndReplays (restart half)', { timeout: 30_000 }, async () => {
  // the deferral (runtime-core's port), then the next station's Restart replaying the journal entry
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  const { r } = rig;
  let r2: Runtime | null = null;
  try {
    const wi = 'wi_b8_shutdown';
    hangClone(rig, wi);
    const startP = settled(start(r, null, wi, {}));
    await waitFor(() => jobOf(r, wi)?.state === StateClaiming && jobOf(r, wi)?.claimCancel !== null, 10_000, `${wi} CLAIMING`);
    const rec = await journaled(r, wi);
    close(r); // the shutdown cancels the actors' signal
    assert.ok(isClaimDeferred(await within(startP, promptly, 'Start')), 'Start answers the shutdown deferral');
    assert.equal(hub.endCount(), 0, 'a cancelled clone must not block the work item');
    assert.equal((await journaled(r, wi))?.session_id, rec?.session_id, 'the claiming journal keeps the original entry');
    assert.equal(jobOf(r, wi), null, 'the deferred claim left its placeholder in the table');

    // the next station start: same data dir, the remote reachable again
    rig.scene.cloneGates.delete(wi);
    const claimsBefore = hub.claims.length;
    const s = secondStation(rig);
    r2 = s.r2;
    await restart(r2, new AbortController().signal);
    await settleOps(r2, 20_000); // settleReplays
    const ji = jobInfo(r2, wi);
    assert.ok(ji !== null && ji.state === StateRunning && ji.sessionID === rec?.session_id, 'after the replay: RUNNING under the journaled session');
    const replays = hub.claims.slice(claimsBefore);
    assert.equal(replays.length, 1);
    assert.equal(replays[0]?.session_id, rec?.session_id, 'one replay with the journaled session');
    assert.equal(hub.endCount(), 0, 'the replay ended a session');
    assert.equal(await journaled(r2, wi), null, 'the replayed claim kept its journal entry');
  } finally {
    if (r2 !== null) {
      close(r2);
      await settleOps(r2, 10_000).catch(() => {});
    }
    await rig.cleanup();
  }
});
