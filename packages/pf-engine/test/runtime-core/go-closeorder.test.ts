// go-closeorder.test.ts — Go runtime tests of closes that hang outside the tables, the OB loop and the retry
// chain's bound, ported by name (polyforge#286 dev.29 D1d; Go: internal/polyforge/runtime/
// b8_close_outside_opmu_test.go, ob_loop_test.go, claim_retry_exhausted_test.go). A hung push is the rig's gated
// commitPush; the recovery a death signal runs is recover.go's (D1e) — its stand-in here only does what the OB
// loop's assertions need (RECOVERING, a push, the next spawn, RUNNING).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ERROR_CODES, type protocol } from '@polyforge/pf-core/contract';
import { asPfError } from '@polyforge/pf-core/errors';
import {
  EventRetryExhausted, FinishFailed, dropJob, FinishPaused, FinishWrapped, OBNeedsRecovery, busy, claim, close, hubUnavailable,
  newJob, post, putJob, retry, run, start, stop,
} from '@polyforge/pf-engine/runtime/core';
import { StateClaiming, StateRecovering, StateRunning, StateSealing, jobInfo, jobOf, loadState, noteClaiming, persist } from '@polyforge/pf-engine/runtime/state';
import { FakeHub, Gate, fakeSession, newTestRuntime, pending, settleOps, waitFor, within, type Rig } from './helpers.ts';

const promptly = 5_000;

async function settled(p: Promise<unknown>): Promise<Error | null> {
  try {
    await p;
    return null;
  } catch (err) {
    return err as Error;
  }
}

/** stallPushes: wi's capsule pushes park until release(), then fail (the push never landed). */
function stallPushes(rig: Rig, wi: string): () => void {
  const g = new Gate();
  rig.scene.pushGates.set(wi, g);
  rig.scene.pushErr.set(wi, new Error('push stalled, then refused (scripted)'));
  return () => g.open();
}

function endsOf(hub: FakeHub, wi: string, sess: string) {
  return hub.ends.filter((e, i) => hub.endWIs[i] === wi && e.session_id === sess);
}

// b8_close_outside_opmu_test.go

test('TestB8HungSealPushLeavesOtherWorkItemsResponsive', { timeout: 30_000 }, async () => {
  // partial: the ResumePaused calls (of B, and the queued one of A) are restart.go's (D1e) and left out
  const rig = await newTestRuntime();
  const { r, hub } = rig;
  try {
    const a = 'wi_b8r_a';
    const b = 'wi_b8r_b';
    await start(r, null, a, {});
    await start(r, null, b, {});
    const release = stallPushes(rig, a);
    const sessA = jobOf(r, a)!.sessionID;
    const stopA = settled(stop(r, null, a, FinishWrapped));
    await waitFor(() => rig.scene.pushGates.get(a)!.didEnter, promptly, "A's push");
    assert.equal(busy(r, a), true);
    assert.equal(jobInfo(r, a)?.state, StateSealing);
    await within(stop(r, null, b, FinishPaused), promptly, 'pause of B');
    await within(stop(r, null, b, FinishWrapped), promptly, 'wrap of B');
    assert.equal(jobOf(r, b), null);
    const secondA = settled(stop(r, null, a, FinishFailed));
    assert.ok((await pending(stopA)) && (await pending(secondA)), "A's operations wait for its push");
    release();
    assert.equal(await stopA, null);
    assert.match((await secondA)?.message ?? '', /no active job/);
    assert.deepEqual(endsOf(hub, a, sessA).map((e) => e.status), ['blocked'], 'the failed seal push degrades the wrap');
    assert.equal(jobOf(r, a), null);
  } finally {
    await rig.cleanup();
  }
});

test('TestB8HungPausePushLeavesOtherWorkItemsResponsive', { timeout: 30_000 }, async () => {
  const rig = await newTestRuntime();
  const { r } = rig;
  try {
    const a = 'wi_b8p_a';
    const b = 'wi_b8p_b';
    await start(r, null, a, {});
    await start(r, null, b, {});
    const release = stallPushes(rig, a);
    const pauseA = settled(stop(r, null, a, FinishPaused));
    await waitFor(() => rig.scene.pushGates.get(a)!.didEnter, promptly, "A's pause push");
    await within(stop(r, null, b, FinishWrapped), promptly, 'wrap of B');
    const wrapA = settled(stop(r, null, a, FinishWrapped));
    assert.ok((await pending(pauseA)) && (await pending(wrapA)));
    release();
    assert.equal(await pauseA, null, 'a failed pause push is log-only');
    await wrapA;
    assert.equal(jobInfo(r, a), null, 'the queued wrap closes the retained paused record');
  } finally {
    await rig.cleanup();
  }
});

test('TestB8ShutdownDuringHungSealPush', { timeout: 30_000 }, async () => {
  const rig = await newTestRuntime();
  const { r } = rig;
  try {
    const a = 'wi_b8s_a';
    await start(r, null, a, {});
    const release = stallPushes(rig, a);
    const stopA = settled(stop(r, null, a, FinishWrapped));
    await waitFor(() => rig.scene.pushGates.get(a)!.didEnter, promptly, "A's push");
    await within((async () => {
      close(r);
      await persist(r);
    })(), promptly, "the runtime's shutdown steps");
    const rec = ((await loadState(r.statePath)).jobs ?? []).find((j) => j?.work_item_id === a);
    assert.equal(rec?.state, StateSealing);
    assert.equal(rec?.stop_reason, FinishWrapped);
    release();
    await stopA;
  } finally {
    await rig.cleanup();
  }
});

test('TestB8AbandonClaimEndOutsideOpMu', { timeout: 30_000 }, async () => {
  const rig = await newTestRuntime();
  const { r, hub } = rig;
  try {
    const bad = 'wi_b8a_bad';
    const other = 'wi_b8a_other';
    const g = hub.hangCall('end', bad);
    rig.scene.materializeErr.set(bad, new Error('task repo app: clone failed (scripted)'));
    const startBad = settled(start(r, null, bad, {}));
    await within(g.entered(), promptly, 'the compensation');
    await within(start(r, null, other, {}), promptly, 'start of another work item');
    await within(stop(r, null, other, FinishWrapped), promptly, 'wrap of another work item');
    const claims = hub.claimCount();
    const second = settled(start(r, null, bad, {}));
    assert.ok((await pending(startBad)) && (await pending(second)));
    assert.equal(hub.claimCount() - claims, 0);
    g.open();
    assert.ok((await startBad) !== null, 'the failed start answers its error');
    await second;
    await settleOps(r, 20_000);
  } finally {
    await rig.cleanup();
  }
});

// ob_loop_test.go

/** recover.go's recoverCore stand-in: RECOVERING, the commit-dirty push, the next derivation, RUNNING. */
function recoveryStandIn(rig: Rig): void {
  rig.lc.recoverCore = async (_signal, j) => {
    j.state = StateRecovering;
    await rig.scene.pushGates.get(j.wi)?.pass();
    j.spawnN++;
    j.state = StateRunning;
  };
}

function recoveryMsg(rig: Rig, wi: string, reason: string): protocol.OBMsg {
  return { kind: OBNeedsRecovery, spawn_n: jobOf(rig.r, wi)!.spawnN, work_item: wi, reason };
}

test('TestOBLoopHungRecoveryDoesNotDelayOthers', { timeout: 30_000 }, async () => {
  // partial: the recovery itself is D1e's (stand-in); the OB loop handing each message to its work item's actor
  // and the spawn fence dropping the duplicate are runtime.go's
  const rig = await newTestRuntime();
  const { r, fromOB } = rig;
  const ctl = new AbortController();
  try {
    recoveryStandIn(rig);
    const a = 'wi_ob_a';
    const b = 'wi_ob_b';
    await start(r, null, a, {});
    await start(r, null, b, {});
    const release = stallPushes(rig, a);
    const loop = run(r, ctl.signal);
    const spawnA = jobOf(r, a)!.spawnN;
    const spawnB = jobOf(r, b)!.spawnN;
    const msgA = recoveryMsg(rig, a, 'agent exited');
    fromOB.push(msgA);
    await waitFor(() => busy(r, a), promptly, "A's recovery");
    fromOB.push(msgA); // a duplicate death signal of the recovering derivation
    fromOB.push(recoveryMsg(rig, b, 'agent exited'));
    await waitFor(() => jobInfo(r, b)?.state === StateRunning && jobInfo(r, b)?.spawnN === spawnB + 1, promptly, "B's recovery while A's push hangs");
    assert.equal(jobInfo(r, a)?.state, StateRecovering);
    release();
    await waitFor(() => jobInfo(r, a)?.state === StateRunning && jobInfo(r, a)?.spawnN === spawnA + 1, promptly, "A's recovery");
    await settleOps(r, 5_000);
    assert.equal(jobOf(r, a)!.spawnN, spawnA + 1, 'exactly one recovery: the duplicate was fenced');
    ctl.abort();
    await within(loop, promptly, 'the OB loop');
    assert.equal(r.signal.aborted, true, "the loop's end cancels the actors");
  } finally {
    ctl.abort();
    await rig.cleanup();
  }
});

test('TestOBRecoveryWaitsForTheLock', { timeout: 30_000 }, async () => {
  const rig = await newTestRuntime();
  const { r, fromOB } = rig;
  const ctl = new AbortController();
  try {
    recoveryStandIn(rig);
    const a = 'wi_ob_wait';
    await start(r, null, a, {});
    const loop = run(r, ctl.signal);
    const spawn = jobOf(r, a)!.spawnN;
    const hold = new Gate();
    post(r, a, () => hold.pass()); // another operation of the work item under way
    fromOB.push(recoveryMsg(rig, a, 'agent exited'));
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(jobOf(r, a)!.spawnN, spawn, 'the recovery ran while the actor was busy');
    hold.open();
    await waitFor(() => jobInfo(r, a)?.state === StateRunning && jobInfo(r, a)?.spawnN === spawn + 1, promptly, 'the recovery');
    ctl.abort();
    await loop;
  } finally {
    ctl.abort();
    await rig.cleanup();
  }
});

// claim_retry_exhausted_test.go

test('TestStopOnClaimWithExhaustedReplayChainSaysSo', { timeout: 30_000 }, async () => {
  // partial: the reconcile that replays the journaled claim is restart.go's (D1e; stand-in: claim, and on the
  // typed transient the actor's retry); the chain's time bound and Stop's answer are actor.go/runtime.go's
  const hub = new FakeHub();
  const rig = await newTestRuntime({ endRetryBaseMs: 5, endRetryMaxMs: 10, endRetryWindowMs: 100 }, hub);
  const { r } = rig;
  try {
    const wi = 'wi_claim_replay_exhausted';
    const session = fakeSession(wi);
    await noteClaiming(r, wi, session, null);
    hub.lookupErr.set(wi, new Error('dial tcp: connection refused'));
    const j = newJob({ wi, sessionID: session, state: StateClaiming });
    putJob(r, j);
    rig.lc.reconcile = async (id) => {
      const err = await settled(claim(r, r.signal, id, id, {}));
      if (hubUnavailable(err) && jobOf(r, id) === j) retry(r, j);
    };
    post(r, wi, () => rig.lc.reconcile(wi));
    await waitFor(() => rig.events.some((e) => e.kind === EventRetryExhausted), 10_000, 'the retry chain to exhaust');
    const ev = rig.events.find((e) => e.kind === EventRetryExhausted)!;
    assert.equal(ev.body['state'], StateClaiming);
    assert.ok((ev.body['attempts'] as number) >= 2);
    const err = await settled(stop(r, null, wi, FinishWrapped));
    const ae = asPfError(err);
    assert.equal(ae?.code, ERROR_CODES.ErrDaemonHubUnavailable, `${err}`);
    assert.ok(ae!.detail.includes('retry chain is exhausted') && ae!.detail.includes('restart the daemon'), ae!.detail);
    assert.ok(!ae!.detail.includes('retry later'), ae!.detail);
  } finally {
    const left = jobOf(r, 'wi_claim_replay_exhausted');
    if (left) dropJob(r, left); // the restart's placeholder (Go's cleanup drops it too)
    await rig.cleanup();
  }
});
