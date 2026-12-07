// go-claimshutdown.test.ts — Go runtime tests of a claim that hangs (on the hub or in its clone) and of the
// shutdown that meets it, ported by name (polyforge#286 dev.29 D1d; Go: internal/polyforge/runtime/
// b8_claim_outside_opmu_test.go, claim_hub_offlock_test.go, shutdown_cancel_test.go). The hung clone is the rig's
// gated prepareCapsule (it honours the claim's abort as the real clone's git does).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ErrClaimClosed, FinishFailed, FinishPaused, FinishWrapped, OBSuperseded, RTFinished, RTStarted, applyOB, close,
  hubUnavailable, isClaimDeferred, start, stop,
} from '@polyforge/pf-engine/runtime/core';
import { StateClaiming, StateRunning, jobInfo, jobOf, loadClaiming, loadState } from '@polyforge/pf-engine/runtime/state';
import { FakeHub, Gate, newTestRuntime, pending, waitFor, within, type Rig } from './helpers.ts';

const promptly = 5_000;

async function settled(p: Promise<unknown>): Promise<Error | null> {
  try {
    await p;
    return null;
  } catch (err) {
    return err as Error;
  }
}

async function journaled(rig: Rig, id: string) {
  return (await loadClaiming(rig.r)).get(id) ?? null;
}

function isClaimClosed(err: unknown): boolean {
  for (let e: unknown = err; e instanceof Error; e = e.cause) if (e === ErrClaimClosed) return true;
  return false;
}

async function waitClaiming(rig: Rig, wi: string): Promise<void> {
  await waitFor(() => jobOf(rig.r, wi)?.state === StateClaiming && jobOf(rig.r, wi)?.claimCancel !== null, 10_000, `${wi} CLAIMING`);
}

function endsOf(hub: FakeHub, wi: string, sess: string) {
  return hub.ends.filter((e, i) => hub.endWIs[i] === wi && e.session_id === sess);
}

/** A hung clone of wi (the claim's scene parks until the gate opens or the claim aborts). */
function hangClone(rig: Rig, wi: string): Gate {
  const g = new Gate();
  rig.scene.cloneGates.set(wi, g);
  return g;
}

// b8_claim_outside_opmu_test.go

test('TestB8HungCloneLeavesOtherWorkItemsResponsive', { timeout: 30_000 }, async () => {
  // partial: the ResumePaused of the other work item is restart.go's (D1e) and left out; its wrap closes the
  // retained paused record instead (runtime.go's Paused → Done close)
  const rig = await newTestRuntime();
  const { r, hub, toOB } = rig;
  try {
    const slow = 'wi_b8_slow';
    const fast = 'wi_b8_fast';
    hangClone(rig, slow);
    const slowP = settled(start(r, null, slow, {}));
    await waitClaiming(rig, slow);
    assert.ok((await settled(start(r, null, slow, {}))) !== null, 'a second start of a CLAIMING work item is refused');
    assert.equal(hub.claimCount(), 1);
    for (const rec of (await loadState(r.statePath)).jobs ?? []) assert.notEqual(rec?.work_item_id, slow, 'CLAIMING placeholder persisted');
    assert.ok(await journaled(rig, slow), 'the in-flight claim keeps its journal entry');
    await within(start(r, null, fast, {}), promptly, 'start of another work item');
    const m1 = toOB.drain();
    assert.deepEqual([m1.at(-1)?.kind, m1.at(-1)?.work_item], [RTStarted, fast]);
    await within(stop(r, null, fast, FinishPaused), promptly, 'pause of another work item');
    assert.deepEqual([toOB.drain().at(-1)?.kind], [RTFinished]);
    await within(stop(r, null, fast, FinishWrapped), promptly, 'wrap of the paused other work item');
    assert.equal(jobInfo(r, slow)?.state, StateClaiming, 'the hung claim did not move on its own');
    const sess = (await journaled(rig, slow))!.session_id;
    await within(stop(r, null, slow, FinishWrapped), promptly, 'wrap of the CLAIMING work item');
    assert.ok(isClaimClosed(await slowP), 'the hung Start answers ErrClaimClosed');
    const ends = endsOf(hub, slow, sess);
    assert.deepEqual(ends.map((e) => e.status), ['wrapping', 'done']);
    assert.equal(jobOf(r, slow), null);
    assert.equal(await journaled(rig, slow), null);
  } finally {
    await rig.cleanup();
  }
});

test('TestB8PauseDuringClaimingEndsBlocked', { timeout: 30_000 }, async () => {
  const rig = await newTestRuntime();
  const { r, hub } = rig;
  try {
    const wi = 'wi_b8_pause';
    hangClone(rig, wi);
    const startP = settled(start(r, null, wi, {}));
    await waitClaiming(rig, wi);
    const sess = (await journaled(rig, wi))!.session_id;
    await within(stop(r, null, wi, FinishPaused), promptly, 'pause of the CLAIMING work item');
    assert.ok(isClaimClosed(await startP));
    assert.deepEqual(endsOf(hub, wi, sess).map((e) => e.status), ['parked']);
    assert.equal(hub.held.get(wi), '', 'the paused claim left no session held');
    assert.equal(jobOf(r, wi), null);
    assert.equal(await journaled(rig, wi), null);
    assert.deepEqual(rig.events.filter((e) => e.kind === 'claim_paused_ended_blocked').map((e) => e.wi), [wi]);
  } finally {
    await rig.cleanup();
  }
});

test('TestB8ShutdownDuringCloneDefersAndReplays', { timeout: 30_000 }, async () => {
  // partial: the replay by the next station's Restart is restart.go's (D1e) and left out; the deferral that leaves
  // the journal entry for it is asserted in full
  const rig = await newTestRuntime();
  const { r, hub } = rig;
  try {
    const wi = 'wi_b8_shutdown';
    hangClone(rig, wi);
    const startP = settled(start(r, null, wi, {}));
    await waitClaiming(rig, wi);
    const rec = await journaled(rig, wi);
    close(r);
    assert.ok(isClaimDeferred(await within(startP, promptly, 'the deferred start')));
    assert.equal(hub.endCount(), 0, 'a cancelled clone must not block the work item');
    assert.equal((await journaled(rig, wi))?.session_id, rec?.session_id);
    assert.equal(jobOf(r, wi), null);
    assert.ok(isClaimDeferred(await settled(start(r, null, 'wi_b8_other', {}))));
  } finally {
    await rig.cleanup();
  }
});

test('TestB8ShutdownDoesNotWaitOnALongClose', { timeout: 30_000 }, async () => {
  const rig = await newTestRuntime();
  const { r, hub } = rig;
  try {
    const long = 'wi_b8_long';
    await start(r, null, long, {});
    const g = hub.hangCall('end', long);
    const stopped = settled(stop(r, null, long, FinishWrapped));
    await within(g.entered(), promptly, "the long close's session end");
    const claims = hub.claimCount();
    close(r);
    assert.ok(isClaimDeferred(await within(settled(start(r, null, 'wi_b8_queued', {})), promptly, 'a start after the shutdown')));
    assert.equal(hub.claimCount() - claims, 0);
    g.open();
    await stopped;
  } finally {
    await rig.cleanup();
  }
});

test('TestB8ClosedClaimQuarantinesCapsuleAndOBIgnoresPlaceholder', { timeout: 30_000 }, async () => {
  const rig = await newTestRuntime();
  const { r } = rig;
  try {
    const wi = 'wi_b8_quar';
    hangClone(rig, wi);
    const startP = settled(start(r, null, wi, {}));
    await waitClaiming(rig, wi);
    const j = jobOf(r, wi)!;
    await applyOB(r, { kind: OBSuperseded, spawn_n: 0, work_item: wi, reason: '' });
    assert.equal(jobOf(r, wi), j, 'a stale OBSuperseded must not drop the CLAIMING placeholder');
    await stop(r, null, wi, FinishFailed);
    assert.ok(isClaimClosed(await startP));
    assert.deepEqual(rig.scene.quarantined, [j.capsuleDir], "the closed claim's capsule is quarantined");
  } finally {
    await rig.cleanup();
  }
});

// claim_hub_offlock_test.go

for (const kind of ['probe', 'verify', 'claim'] as const) {
  test(`TestOffLockHungClaimHubCallLeavesOthersResponsive/${kind}`, { timeout: 30_000 }, async () => {
    // partial: the ResumePaused of the other work item is restart.go's (D1e) and left out
    const hub = new FakeHub();
    const a = 'wi_off_a';
    const b = 'wi_off_b';
    hub.canonical.set('proj#9', a);
    const rig = await newTestRuntime({}, hub);
    const { r } = rig;
    try {
      let wantClaims = 1;
      if (kind === 'verify') {
        hub.claimFaults = [{ err: new Error('connection reset (scripted)'), afterCommit: true }];
        assert.ok(hubUnavailable(await settled(start(r, null, a, {}))));
        wantClaims = 2;
      }
      const g = hub.hangCall(kind, a);
      const aP = settled(start(r, null, a, {}));
      await within(g.entered(), promptly, `${kind} of ${a}`);
      await within(start(r, null, b, {}), promptly, 'start of another work item');
      await within(stop(r, null, b, FinishPaused), promptly, 'pause of another work item');
      await within(stop(r, null, b, FinishWrapped), promptly, 'wrap of another work item');
      const second = settled(start(r, null, a, {}));
      const slug = settled(start(r, null, 'proj#9', {}));
      assert.ok(await pending(aP) && (await pending(second)), 'the competing starts of the hung work item wait');
      if (kind !== 'probe') assert.ok(await pending(slug), 'the slug start of the hung work item waits');
      g.open();
      const errs = await within(Promise.all([aP, second, slug]), 10_000, 'the starts of the hung work item');
      for (const e of errs) assert.ok(e === null || /already active/.test(e.message), `${e}`);
      assert.equal(errs.filter((e) => e === null).length, 1);
      assert.equal(hub.claims.filter((c) => c.work_item_id === a).length, wantClaims);
      assert.equal(jobInfo(r, a)?.state, StateRunning);
      assert.equal(await journaled(rig, a), null);
    } finally {
      await rig.cleanup();
    }
  });
}

for (const kind of ['probe', 'verify', 'claim'] as const) {
  test(`TestOffLockShutdownDuringHungClaimHubCall/${kind}`, { timeout: 30_000 }, async () => {
    const rig = await newTestRuntime();
    const { r, hub } = rig;
    try {
      const a = 'wi_off_sd';
      if (kind === 'verify') {
        hub.claimFaults = [{ err: new Error('connection reset (scripted)'), afterCommit: true }];
        assert.ok(hubUnavailable(await settled(start(r, null, a, {}))));
      }
      const g = hub.hangCall(kind, a);
      const aP = settled(start(r, null, a, {}));
      await within(g.entered(), promptly, `${kind} of ${a}`);
      close(r);
      g.open();
      assert.ok(isClaimDeferred(await within(aP, promptly, 'the hung start')));
      assert.equal(jobOf(r, a), null);
      const rec = await journaled(rig, a);
      if (kind === 'probe') {
        assert.equal(rec, null);
        assert.equal(hub.claimCount(), 0);
      } else {
        assert.ok(rec, 'the deferral keeps the journal entry for the next start');
      }
      assert.equal(hub.endCount(), 0, 'a shutdown never turns a start blocked');
    } finally {
      await rig.cleanup();
    }
  });
}

// shutdown_cancel_test.go

test('TestShutdownLateBoundClaimIsDeferred', { timeout: 30_000 }, async () => {
  // partial: the teardown of the late-bound engine is startEngine's (recover.go, D1e; the rig's stand-in is
  // Go-shaped); finishClaim's deferral of it is runtime.go's
  const rig = await newTestRuntime();
  const { r, hub, engine, toOB } = rig;
  try {
    const a = 'wi_sl_late_claim';
    const g = new Gate();
    engine.gates.set(a, g);
    const startP = settled(start(r, null, a, {}));
    await within(g.entered(), promptly, 'the agent start');
    close(r);
    g.open();
    assert.ok(isClaimDeferred(await within(startP, promptly, 'the late start')));
    const h = engine.handles[0];
    assert.ok(h && !h.alive(), 'the late-bound agent was torn down');
    assert.equal(jobOf(r, a), null);
    assert.ok(await journaled(rig, a), 'the deferred claim keeps its journal entry');
    assert.ok(!toOB.drain().some((m) => m.kind === RTStarted), 'a late-bound claim announced nothing');
    const claims = hub.claimCount();
    assert.ok(isClaimDeferred(await settled(start(r, null, 'wi_sl_after', {}))));
    assert.equal(hub.claimCount(), claims);
  } finally {
    await rig.cleanup();
  }
});
