// w72.test.ts — GATE-3C W72 on the recovery lane (polyforge#286 dev.29 D1e): once the shutdown began, no recovery or
// restart path dispatches new work or re-enqueues, each entry checking on its own (Go's analysis_queue.go:395 checked
// once at the outer entry — that race is not ported); and the shutdown's drain settles only after the re-dispatch
// and spawn already under way have landed.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { ERROR_CODES } from '@polyforge/pf-core/contract';
import { asPfError } from '@polyforge/pf-core/errors';
import { OBNeedsRecovery, RTFinished, applyOB, close, drain, errStopped, post, retry } from '@polyforge/pf-engine/runtime/core';
import { RTRecovered, reconcile, resumePaused, revalidatePaused } from '@polyforge/pf-engine/runtime/recover';
import { StatePaused, StateRecovering, jobOf, loadState } from '@polyforge/pf-engine/runtime/state';
import {
  FakeHandle, Gate, fakeSession, installOldAgent, newTestRuntime, pending, recordOf, seedJob, settleOps, sleep, within,
  writeStateFile,
} from './helpers.ts';

test('W72: a restart after the shutdown began is refused and writes nothing', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const wi = 'wi_w72a';
    await seedJob(rig, wi);
    rig.r.jobs.clear();
    await writeStateFile(rig, [recordOf(rig, wi, { state: 'running' }), recordOf(rig, 'wi_torn', { session_id: '' })]);
    const before = await readFile(rig.r.statePath);
    rig.hub.hold(wi, fakeSession(wi), 'running');
    close(rig.r);
    await assert.rejects(rig.r.lc.restart(new AbortController().signal), (err) => err === errStopped);
    assert.deepEqual(await readFile(rig.r.statePath), before, 'not even the torn record is rewritten');
    assert.equal(rig.r.jobs.size, 0, 'nothing seeded');
    assert.equal(rig.hub.verifyCount(wi), 0);
    assert.deepEqual(rig.scene.reaps, []);
    assert.equal(rig.engine.starts.length, 0);
  } finally {
    await rig.cleanup();
  }
});

test('W72: the shutdown lands while the restart\'s turns run — no turn verifies, dispatches or writes', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const ids = ['wi_w72b1', 'wi_w72b2', 'wi_w72b3'];
    for (const wi of ids) {
      await seedJob(rig, wi);
      rig.hub.hold(wi, fakeSession(wi), 'running');
    }
    rig.r.jobs.clear();
    await writeStateFile(rig, ids.map((wi) => recordOf(rig, wi)));
    const before = await readFile(rig.r.statePath);
    // every turn is inside its first step (the orphan reap) when the shutdown lands
    const reapGate = new Gate();
    let entered = 0;
    const allIn = Promise.withResolvers<void>();
    const { recoverSeams } = await import('@polyforge/pf-engine/runtime/recover');
    recoverSeams.reapOrphans = async () => {
      if (++entered === ids.length) allIn.resolve();
      await reapGate.pass();
    };
    await rig.r.lc.restart(new AbortController().signal);
    await within(allIn.promise, 5_000, 'every reconcile turn started');
    close(rig.r);
    reapGate.open();
    await within(drain(rig.r, null), 5_000, 'drain');
    for (const wi of ids) assert.equal(rig.hub.verifyCount(wi), 0, `${wi}: no verify after the shutdown`);
    assert.equal(rig.engine.starts.length, 0, 'no derivation started');
    assert.deepEqual(await readFile(rig.r.statePath), before, 'no new state');
  } finally {
    await rig.cleanup();
  }
});

test('W72: reconcile, the resume door, the paused revalidation and the retry chain each refuse after the shutdown', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const wi = 'wi_w72c';
    const j = await seedJob(rig, wi);
    j.state = StatePaused;
    j.verified = false;
    rig.hub.hold(wi, fakeSession(wi), 'paused');
    // a retry armed before the shutdown: its timer must die with it
    rig.hub.lookupErr.set(wi, new Error('connection refused'));
    retry(rig.r, j);
    close(rig.r);
    await reconcile(rig.r, wi);
    await assert.rejects(resumePaused(rig.r, null, wi), (err) => asPfError(err)?.code === ERROR_CODES.ErrDaemonGone);
    revalidatePaused(rig.r);
    retry(rig.r, j);
    await applyOB(rig.r, { kind: OBNeedsRecovery, spawn_n: 1, work_item: wi, reason: 'agent process exited' });
    await sleep(200); // past the armed retry's backoff (endRetryBaseMs 20)
    assert.equal(rig.hub.verifyCount(wi), 0, 'nothing verified');
    assert.equal(rig.r.boxes.size, 0, 'nothing enqueued');
    assert.equal(rig.engine.starts.length, 0, 'nothing dispatched');
    assert.equal(jobOf(rig.r, wi)?.state, StatePaused, 'the record is untouched');
  } finally {
    await rig.cleanup();
  }
});

test('W72: drain waits for a relaunch whose engine start is in flight; the landed spawn is torn down, the record kept recovering', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const wi = 'wi_w72d';
    const j = await seedJob(rig, wi);
    installOldAgent(j);
    const g = new Gate();
    const landed: FakeHandle[] = [];
    rig.r.cfg.agentStarter = async (_signal, input) => {
      await g.pass(); // a starter that answers only once its spawn landed, whatever the signal says
      const h = new FakeHandle(input.spawnN ?? 0);
      landed.push(h);
      return h;
    };
    // as run() hands it over: a turn of the work item's actor
    const done = Promise.withResolvers<void>();
    post(rig.r, wi, async () => {
      await applyOB(rig.r, { kind: OBNeedsRecovery, spawn_n: 1, work_item: wi, reason: 'agent process exited' });
      done.resolve();
    });
    const recovery = done.promise;
    await within(g.entered(), 5_000, 'the relaunch reached the engine start');
    const drained = drain(rig.r, null);
    assert.ok(await pending(drained, 100), 'the shutdown waits for the start in flight');
    g.open(); // the starter answers after the shutdown began
    await within(drained, 5_000, 'drain settles once the start landed');
    await recovery;
    assert.equal(landed.length, 1, 'one start, never a second');
    assert.equal(landed[0]?.terminates, 1, 'the spawn that landed behind the shutdown is torn down');
    assert.equal(j.agent, null);
    const msgs = rig.toOB.drain();
    assert.ok(!msgs.some((m) => m.kind === RTRecovered || m.kind === RTFinished), 'no recovery reported');
    const recs = (await loadState(rig.r.statePath)).jobs ?? [];
    assert.equal(recs[0]?.state, StateRecovering, 'the next start recovers it');
  } finally {
    await rig.cleanup();
  }
});

test('W72: a starter that answers the aborted signal is no recovery failure — no ledger spend, no blocked close behind the shutdown', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const wi = 'wi_w72f';
    const j = await seedJob(rig, wi);
    installOldAgent(j);
    j.recoverFails = 1; // one more counted failure would bounded-fail it (maxRecoveries 2)
    const g = new Gate();
    rig.engine.gates.set(wi, g); // the fake engine's gate rejects when its signal aborts
    const recovery = applyOB(rig.r, { kind: OBNeedsRecovery, spawn_n: 1, work_item: wi, reason: 'agent process exited' });
    await within(g.entered(), 5_000, 'the relaunch reached the engine start');
    await within(drain(rig.r, null), 5_000, 'drain');
    await recovery;
    assert.equal(j.recoverFails, 1, 'the cut-short start spent nothing');
    assert.equal(rig.hub.endCount(), 0, 'no SessionEnd behind the shutdown');
    const recs = (await loadState(rig.r.statePath)).jobs ?? [];
    assert.equal(recs[0]?.state, StateRecovering);
  } finally {
    await rig.cleanup();
  }
});

test('W72: a parked recovery\'s waiter never re-enqueues after the shutdown', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const wi = 'wi_w72e';
    const j = await seedJob(rig, wi);
    const old = installOldAgent(j);
    old.outlive = true;
    await applyOB(rig.r, { kind: OBNeedsRecovery, spawn_n: 1, work_item: wi, reason: 'agent process exited' });
    assert.equal(j.state, StateRecovering, 'parked on the live old Run');
    close(rig.r);
    old.finish(); // the old Run exits after the shutdown began
    await sleep(100);
    await settleOps(rig.r, 5_000);
    assert.equal(rig.engine.starts.length, 0, 'no relaunch behind the shutdown');
    assert.equal(rig.r.boxes.size, 0);
  } finally {
    await rig.cleanup();
  }
});


