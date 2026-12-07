// go-claim.test.ts — Go runtime tests of the claim (runtime.go Start/claim/claimIntent/finishClaim), ported by
// name (polyforge#286 dev.29 D1d; Go: internal/polyforge/runtime/claim_lost_answer_test.go, claim_lock_test.go).
// The capsule scene is the rig's fake (D1f's clone and materialize are not this lane's).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ERROR_CODES } from '@polyforge/pf-core/contract';
import { PfError, asPfError } from '@polyforge/pf-core/errors';
import { dropJob, hubUnavailable, retry, start } from '@polyforge/pf-engine/runtime/core';
import {
  StateEndPending, StateRunning, jobInfo, jobOf, loadClaiming, loadState, resolve,
} from '@polyforge/pf-engine/runtime/state';
import { FakeHub, newTestRuntime, pending, sleep, waitFor, within, type Rig } from './helpers.ts';

const errTransport = new Error('Post "http://hub/api/v1/work-items/x/claim": context deadline exceeded');

async function journaled(rig: Rig, id: string) {
  return (await loadClaiming(rig.r)).get(id) ?? null;
}

function claimsOf(hub: FakeHub, wi: string): number {
  return hub.claims.filter((c) => c.work_item_id === wi).length;
}

async function settled<T>(p: Promise<T>): Promise<Error | null> {
  try {
    await p;
    return null;
  } catch (err) {
    return err as Error;
  }
}

// claim_lost_answer_test.go

test('TestClaimAnswerLostAfterCommitKeepsJournalAndRetryAdopts', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  hub.claimFaults = [{ err: errTransport, afterCommit: true }];
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_b1lost';
    const err = await settled(start(rig.r, null, wi, {}));
    assert.ok(hubUnavailable(err), `a lost claim answer must answer the typed transient, got ${err}`);
    const rec = await journaled(rig, wi);
    assert.ok(rec, 'the journal entry (the only copy of the secret) survived the transport error');
    assert.equal(hub.held.get(wi), rec.session_id);
    await start(rig.r, null, wi, {});
    assert.equal(hub.claimCount(), 2);
    assert.equal(hub.claims[1]!.session_id, hub.claims[0]!.session_id, 'the retry replays the same claim');
    assert.equal(jobInfo(rig.r, wi)?.sessionID, hub.claims[0]!.session_id);
    assert.equal((await loadClaiming(rig.r)).size, 0);
    assert.equal(hub.endCount(), 0);
  } finally {
    await rig.cleanup();
  }
});

test('TestClaimLostBeforeCommitRetryClaimsFresh', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  hub.claimFaults = [{ err: new PfError('HTTP-502', 'bad gateway'), afterCommit: false }];
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_b1before';
    assert.ok(hubUnavailable(await settled(start(rig.r, null, wi, {}))));
    assert.ok(await journaled(rig, wi), 'a 5xx claim answer keeps the journal entry');
    await start(rig.r, null, wi, {});
    assert.notEqual(hub.claims[1]!.session_id, hub.claims[0]!.session_id, 'a claim that never landed is retried fresh');
    assert.equal(jobInfo(rig.r, wi)?.sessionID, hub.claims[1]!.session_id);
    assert.equal((await loadClaiming(rig.r)).size, 0);
  } finally {
    await rig.cleanup();
  }
});

test('TestClaimTypedRefusalClearsJournal', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const refusal = new PfError(ERROR_CODES.ErrCoreConflict, 'NOT_CLAIMABLE');
  hub.claimFaults = [{ err: refusal, afterCommit: false }];
  const rig = await newTestRuntime({}, hub);
  try {
    const err = await settled(start(rig.r, null, 'wi_b1refused', {}));
    assert.equal(err, refusal, 'a typed 4xx refusal surfaces as is');
    assert.equal(hubUnavailable(err), false);
    assert.equal((await loadClaiming(rig.r)).size, 0);
  } finally {
    await rig.cleanup();
  }
});

test('TestClaimBodyCarriesOnlyTheReplayKey', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    await start(rig.r, null, 'wi_claimbody', {});
    const body = { ...rig.hub.claims[0]! } as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ['machine_id', 'session_id', 'work_item_id']);
    assert.equal(body['work_item_id'], 'wi_claimbody');
    assert.notEqual(body['session_id'], '');
    assert.notEqual(body['machine_id'], '');
  } finally {
    await rig.cleanup();
  }
});

// claim_lock_test.go

for (const kind of ['probe', 'verify', 'claim'] as const) {
  for (const firstIsID of [true, false]) {
    const a = 'wi_cl_a';
    const slug = 'proj#41';
    const first = firstIsID ? a : slug;
    const second = firstIsID ? slug : a;
    test(`TestSlugAndIDStartsClaimOnce/${kind}/${first}-first`, { timeout: 20_000 }, async () => {
      const hub = new FakeHub();
      hub.canonical.set(slug, a);
      const rig = await newTestRuntime({}, hub);
      try {
        let wantClaims = 1;
        if (kind === 'verify') {
          hub.claimFaults = [{ err: new Error('connection reset (scripted)'), afterCommit: true }];
          assert.ok(hubUnavailable(await settled(start(rig.r, null, a, {}))));
          wantClaims = 2;
        }
        const g = kind === 'probe' ? hub.hangCallAs('probe', first) : hub.hangCall(kind, a);
        const firstP = settled(start(rig.r, null, first, {}));
        await within(g.entered(), 5_000, `${kind} of ${first}`);
        const secondP = settled(start(rig.r, null, second, {}));
        if (kind !== 'probe') assert.ok(await pending(secondP), 'the second start waits in the canonical id\'s queue');
        g.open();
        const errs = await within(Promise.all([firstP, secondP]), 10_000, 'both starts');
        assert.equal(errs.filter((e) => e === null).length, 1, `starts answered ${errs.join(' / ')}`);
        assert.equal(claimsOf(hub, a), wantClaims);
        assert.equal(jobInfo(rig.r, a)?.state, StateRunning);
        assert.equal(await journaled(rig, a), null);
        assert.equal(await journaled(rig, slug), null);
      } finally {
        await rig.cleanup();
      }
    });
  }
}

test('TestSlugStartClaimsUnderCanonicalID', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const a = 'wi_cl_canon';
  const slug = 'proj#42';
  hub.canonical.set(slug, a);
  const rig = await newTestRuntime({}, hub);
  try {
    const g = hub.hangCall('claim', a);
    const done = start(rig.r, null, slug, {});
    await within(g.entered(), 5_000, 'the claim');
    const rec = await journaled(rig, a);
    assert.equal(rec?.work_item_id, a);
    assert.equal(await journaled(rig, slug), null);
    g.open();
    await done;
    assert.equal(hub.claims[0]!.work_item_id, a);
    assert.equal(resolve(rig.r, slug), a);
  } finally {
    await rig.cleanup();
  }
});

test('TestStartRefusesProbeWithoutID', { timeout: 20_000 }, async () => {
  class NoIDHub extends FakeHub {
    override async getWorkItem(idOrSlug: string) {
      const w = await super.getWorkItem(idOrSlug);
      w.id = '';
      return w;
    }
  }
  const hub = new NoIDHub();
  const rig = await newTestRuntime({}, hub);
  try {
    await assert.rejects(start(rig.r, null, 'wi_cl_noid', {}), /probe answered no id/);
    assert.equal(hub.claimCount(), 0);
    assert.equal((await loadClaiming(rig.r)).size, 0);
  } finally {
    await rig.cleanup();
  }
});

test('TestClaimEndRetryRefusesStart', { timeout: 20_000 }, async () => {
  // partial: the scene failure is the rig's materialize error (Go: a task-repo clone of a missing URL), and the
  // retried close is a stand-in for restart.go's reconcile of an end_pending record (D1e): SessionEnd(blocked)
  // under the record's session, then the record settles
  const hub = new FakeHub();
  const rig = await newTestRuntime({ endRetryBaseMs: 20, endRetryMaxMs: 40 }, hub);
  const bad = 'wi_cl_ending';
  rig.lc.reconcile = async (wi) => {
    const j = jobOf(rig.r, wi);
    if (!j || j.state !== StateEndPending) return;
    try {
      await rig.r.hub.sessionEnd(wi, { session_id: j.sessionID, status: 'blocked', note: j.endNote });
    } catch {
      retry(rig.r, j);
      return;
    }
    j.state = 'done';
    dropJob(rig.r, j);
  };
  try {
    rig.scene.materializeErr.set(bad, new PfError(ERROR_CODES.ErrDaemonSpawnFail, 'task repo app: clone failed (scripted)'));
    hub.end.set(bad, new Error('hub unreachable (scripted)'));
    await assert.rejects(start(rig.r, null, bad, {}));
    assert.equal(await journaled(rig, bad), null, 'the compensation dropped the journal entry next to its end_pending record');
    const ji = jobInfo(rig.r, bad);
    assert.equal(ji?.state, StateEndPending);
    const recs = (await loadState(rig.r.statePath)).jobs ?? [];
    assert.equal(recs.length, 1);
    assert.equal(recs[0]!.state, StateEndPending);
    assert.equal(recs[0]!.session_id, ji!.sessionID);
    assert.equal(recs[0]!.end_note, 'task repo app: clone failed (scripted)', 'a DAEMON-507 keeps its detail as the note');
    const claims = hub.claimCount();
    for (let i = 0; i < 3; i++) {
      const err = await settled(start(rig.r, null, bad, {}));
      assert.ok(err !== null, 'a start during the compensation retry is refused');
      assert.equal(asPfError(err)?.code, ERROR_CODES.ErrDaemonConflict);
      await sleep(30);
    }
    assert.equal(hub.claimCount() - claims, 0);
    hub.end.delete(bad);
    rig.scene.materializeErr.delete(bad);
    await waitFor(() => jobOf(rig.r, bad) === null, 10_000, 'the compensation retry to land');
    const last = hub.lastEnd();
    assert.equal(last?.status, 'blocked');
    assert.equal(last?.session_id, ji!.sessionID);
    hub.forceEnd(bad);
    await start(rig.r, null, bad, {});
  } finally {
    await rig.cleanup();
  }
});

// A capsule clone that fails at claim (DAEMON-516, e.g. its credential delivery broke) never leaves the work item
// running here: the claim is given back blocked, no job and no journal entry stay, and a later start claims afresh.
test('TestClaimCloneFailureEndsBlockedNotRunning', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  const wi = 'wi_cl_clone516';
  try {
    rig.scene.prepareErr.set(wi, new PfError(ERROR_CODES.ErrDaemonCapsuleClone, 'capsule clone failed: askpass helper vanished (scripted)'));
    const err = await settled(start(rig.r, null, wi, {}));
    assert.equal(asPfError(err)?.code, ERROR_CODES.ErrDaemonCapsuleClone, `the start answers the clone refusal: ${err}`);
    const last = hub.lastEnd();
    assert.equal(last?.status, 'blocked', 'the claim is given back blocked');
    assert.equal(last?.session_id, hub.claims[0]!.session_id);
    assert.equal(jobOf(rig.r, wi), null, 'no job stays behind');
    assert.equal(await journaled(rig, wi), null, 'no claiming journal entry stays behind');
    assert.equal(((await loadState(rig.r.statePath)).jobs ?? []).length, 0, 'no running record is persisted');
    rig.scene.prepareErr.delete(wi);
    hub.forceEnd(wi);
    await start(rig.r, null, wi, {});
    assert.equal(jobInfo(rig.r, wi)?.state, StateRunning, 'a later start claims afresh');
  } finally {
    await rig.cleanup();
  }
});

test('TestStartLocalRefusalMakesNoHubCall', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const a = 'wi_cl_local';
    await start(rig.r, null, a, {});
    const g = rig.hub.hangCall('probe', a);
    const err = await settled(within(start(rig.r, null, a, {}), 2_000, 'a start of the running work item'));
    assert.ok(err !== null && !hubUnavailable(err), `want the already-active refusal, got ${err}`);
    assert.equal(asPfError(err)?.code, ERROR_CODES.ErrDaemonConflict);
    assert.equal(g.didEnter, false, 'a locally refused start probed the hub');
  } finally {
    await rig.cleanup();
  }
});
