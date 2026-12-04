// actor.test.ts — the per-work-item serial queue (polyforge#286 dev.29 D1d; Go: actor.go, shutdown_drain_test.go)
// and the G2 precondition: two work items run concurrently, one work item's turns run one at a time, and the
// read face (info/list/idle/busy) answers as Go's does while turns run.

import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { test } from 'node:test';
import {
  busy, call, close, drain, errAbandoned, errStopped, idle, isClaimDeferred, noteAlias, post, retry, runtimeFacade, start,
  stop, FinishWrapped,
} from '@polyforge/pf-engine/runtime/core';
import { StateClaiming, StateRunning, jobOf, loadState, persist } from '@polyforge/pf-engine/runtime/state';
import { Gate, installOldAgent, newTestRuntime, pending, seedJob, sleep, waitFor, within } from './helpers.ts';

test('G2: two work items run concurrently — a hung engine start of one never holds the other', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  const { r, engine } = rig;
  try {
    const gA = new Gate();
    engine.gates.set('wi_a', gA);
    const startA = start(r, null, 'wi_a', {});
    await within(gA.entered(), 5_000, 'wi_a engine start');
    // wi_a's actor is inside its engine start; wi_b claims, starts and runs meanwhile
    await within(start(r, null, 'wi_b', {}), 5_000, 'wi_b start');
    assert.equal(jobOf(r, 'wi_b')?.state, StateRunning);
    assert.equal(jobOf(r, 'wi_a')?.state, StateClaiming);
    assert.ok(await pending(startA), 'wi_a still waits on its engine');
    assert.equal(busy(r, 'wi_a'), true);
    assert.equal(busy(r, 'wi_b'), false);
    assert.equal(idle(r), false);
    // and both engines can be in flight at once
    const gC = new Gate();
    engine.gates.set('wi_c', gC);
    const startC = start(r, null, 'wi_c', {});
    await within(gC.entered(), 5_000, 'wi_c engine start');
    assert.equal(engine.peak, 2);
    gA.open();
    gC.open();
    await within(Promise.all([startA, startC]), 5_000, 'the held starts');
    assert.equal(jobOf(r, 'wi_a')?.state, StateRunning);
    await waitFor(() => idle(r), 5_000, 'idle');
  } finally {
    await rig.cleanup();
  }
});

test('G2: one work item\'s turns run one at a time, in order; a turn never runs inside post', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  const { r } = rig;
  try {
    const trace: string[] = [];
    let active = 0;
    let overlap = false;
    const turn = (k: number) => async () => {
      active++;
      if (active > 1) overlap = true;
      trace.push(`enter ${k}`);
      await sleep(5);
      trace.push(`exit ${k}`);
      active--;
    };
    let ranInside = false;
    assert.equal(post(r, 'wi_s', () => {
      ranInside = true;
    }), true);
    assert.equal(ranInside, false, 'post queues; the loop runs the turn on a later tick');
    for (let k = 0; k < 5; k++) post(r, 'wi_s', turn(k));
    // a call queues behind them and answers its own outcome
    const answer = await within(call(r, null, 'wi_s', async () => 'last'), 5_000, 'call');
    assert.equal(answer, 'last');
    assert.equal(ranInside, true);
    assert.equal(overlap, false);
    assert.deepEqual(trace, [0, 1, 2, 3, 4].flatMap((k) => [`enter ${k}`, `exit ${k}`]));
    // a turn's throw is its own: the loop goes on
    post(r, 'wi_s', () => {
      throw new Error('boom');
    });
    assert.equal(await call(r, null, 'wi_s', async () => 7), 7);
    await waitFor(() => idle(r), 5_000, 'idle');
  } finally {
    await rig.cleanup();
  }
});

test('call: a caller that gives up before its turn gets errAbandoned and its fn never runs', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  const { r } = rig;
  try {
    const hold = new Gate();
    const first = call(r, null, 'wi_q', () => hold.pass());
    const ctl = new AbortController();
    let ran = false;
    const second = call(r, ctl.signal, 'wi_q', async () => {
      ran = true;
    });
    await sleep(10);
    ctl.abort();
    await assert.rejects(second, (err) => err === errAbandoned);
    // an already-aborted caller is abandoned at once
    const pre = new AbortController();
    pre.abort();
    await assert.rejects(call(r, pre.signal, 'wi_q', async () => {
      ran = true;
    }), (err) => err === errAbandoned);
    hold.open();
    await first;
    await waitFor(() => idle(r), 5_000, 'idle');
    assert.equal(ran, false);
    // once fn runs, the caller's abort no longer abandons it: the answer is fn's
    const g = new Gate();
    const c2 = new AbortController();
    const third = call(r, c2.signal, 'wi_q', async () => {
      await g.pass();
      return 'ran';
    });
    await g.entered();
    c2.abort();
    g.open();
    assert.equal(await third, 'ran');
  } finally {
    await rig.cleanup();
  }
});

test('TestDrainWaitsForAcceptedOperationsAndRefusesNewOnes', { timeout: 30_000 }, async () => {
  const rig = await newTestRuntime();
  const { r } = rig;
  try {
    await seedJob(rig, 'wi_dr_a');
    const entered = Promise.withResolvers<void>();
    const release = new Gate();
    const held = call(r, null, 'wi_dr_a', async () => {
      entered.resolve();
      await release.pass();
      await seedJob(rig, 'wi_dr_b');
      await persist(r);
    });
    // posters race the shutdown: each keeps calling until it is refused
    const refused: boolean[] = [];
    const posters = Array.from({ length: 8 }, async (_, k) => {
      for (;;) {
        try {
          await call(r, null, `wi_dr_p${k}`, () => persist(r));
        } catch (err) {
          if (err === errStopped) {
            refused[k] = true;
            return;
          }
          throw err;
        }
      }
    });
    await within(entered.promise, 5_000, "the held operation's start");
    close(r);

    // A: the held operation was accepted and has not persisted yet: a drain bounded at 300ms runs out
    await assert.rejects(drain(r, AbortSignal.timeout(300)), (err: Error) => err.name === 'TimeoutError');

    // B: after close a new operation is refused at once and never runs — with no queue and behind a busy one
    for (const wi of ['wi_dr_c', 'wi_dr_a']) {
      let ran = false;
      await assert.rejects(call(r, null, wi, async () => {
        ran = true;
      }), (err) => err === errStopped);
      assert.equal(ran, false);
      assert.equal(post(r, wi, () => {
        ran = true;
      }), false);
    }

    // C: once released, the held operation finishes, and so does drain
    release.open();
    await within(drain(r, AbortSignal.timeout(5_000)), 10_000, 'drain');
    await within(held, 5_000, 'the held call');
    assert.equal(idle(r), true);
    await within(Promise.all(posters), 5_000, 'every poster');
    assert.deepEqual(refused, Array(8).fill(true));

    // D: the held persist landed whole — both seeded work items, no temp file left
    const ids = new Set((await loadState(r.statePath)).jobs?.map((j) => j?.work_item_id));
    assert.ok(ids.has('wi_dr_a') && ids.has('wi_dr_b'), `records ${[...ids]}`);
    const left = (await readdir(r.cfg.dataDir ?? '')).filter((n) => n.endsWith('.tmp'));
    assert.deepEqual(left, []);
    // concurrent and repeated drains are safe
    await Promise.all([drain(r, null), drain(r, null)]);
  } finally {
    await rig.cleanup();
  }
});

test('read face: info/list/idle/busy answer from the tables while a turn runs (Go info.go + actor.go)', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  const { r, hub } = rig;
  const face = runtimeFacade(r);
  try {
    hub.canonical.set('proj#7', 'wi_rf');
    hub.items.set('wi_rf', {
      ...(await import('./helpers.ts')).workItem('wi_rf', { slug: 'proj#7' }),
    });
    assert.equal(face.info('wi_rf'), null);
    assert.deepEqual(face.list(), []);
    assert.equal(face.idle(), true);
    await face.start(AbortSignal.timeout(5_000), 'proj#7', { origin: { kind: 'submit' } as never });
    const inf = face.info('wi_rf');
    assert.ok(inf);
    assert.equal(inf.workItem, 'wi_rf');
    assert.equal(inf.slug, 'proj#7');
    assert.equal(inf.state, StateRunning);
    assert.equal(inf.spawnN, 1);
    assert.equal(inf.capsuleDir.endsWith('/capsules/proj-7'), true, inf.capsuleDir);
    assert.equal(inf.awaitingOwner, false);
    assert.equal(inf.pauseSettled, false);
    assert.deepEqual(inf.origin, { kind: 'submit' });
    // the slug resolves through the alias the start registered
    assert.equal(face.resolve('proj#7'), 'wi_rf');
    assert.equal(face.canonicalID('proj#7'), 'wi_rf');
    assert.equal(face.info('proj#7')?.workItem, 'wi_rf');
    assert.equal(face.canonicalID('proj#99'), 'proj#99');
    assert.equal(face.resolve('proj#99'), '');
    // the engine's owner-wait flag reaches awaitingOwner while a live agent holds the job
    rig.engine.starts[0]!.ownerWait?.(true);
    assert.equal(face.info('wi_rf')?.awaitingOwner, true);
    // busy/idle while a turn of the work item runs, by either spelling; reads never wait on it
    const g = new Gate();
    const turn = call(r, null, 'wi_rf', () => g.pass());
    await g.entered();
    assert.equal(face.busy('wi_rf'), true);
    assert.equal(face.busy('proj#7'), true);
    assert.equal(face.busy('wi_other'), false);
    assert.equal(face.idle(), false);
    assert.equal(face.list().length, 1);
    assert.equal(face.info('wi_rf')?.state, StateRunning);
    g.open();
    await turn;
    await waitFor(() => face.idle(), 5_000, 'idle');
    // the driver answer face is the job's handle
    assert.ok(face.driverAnswerHandle('proj#7'));
    assert.equal(face.driverAnswerHandle('wi_none'), null);
    await face.stop(null as never, 'proj#7', FinishWrapped);
    assert.equal(face.info('wi_rf'), null);
    assert.equal(face.resolve('proj#7'), '', 'the aliases die with the job');
  } finally {
    await rig.cleanup();
  }
});

test('Stop and a start of a held work item meet in one queue (a second close finds it closed)', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  const { r, hub } = rig;
  try {
    const j = await seedJob(rig, 'wi_two');
    installOldAgent(j);
    noteAlias(r, 'proj#2', 'wi_two');
    const g = hub.hangCall('end', 'wi_two');
    const first = stop(r, null, 'wi_two', FinishWrapped);
    await within(g.entered(), 5_000, 'the first close at the hub');
    const second = stop(r, null, 'proj#2', FinishWrapped);
    assert.ok(await pending(second), 'the second close waits for the first');
    g.open();
    await first;
    await assert.rejects(second, /no active job/);
    assert.equal(hub.endCount(), 1);
  } finally {
    await rig.cleanup();
  }
});

test('retry: the backoff doubles from base to max, the attempt runs as a turn of the queue, and the shutdown ends the chain (W72)', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime({ endRetryBaseMs: 10, endRetryMaxMs: 25 });
  const { r } = rig;
  try {
    const j = await seedJob(rig, 'wi_retry');
    const runs: number[] = [];
    rig.lc.reconcile = async (wi) => {
      runs.push(Date.now());
      assert.equal(busy(r, wi), true, 'the retried attempt runs on the work item\'s queue');
      if (runs.length < 3) retry(r, j);
    };
    retry(r, j);
    assert.equal(j.retryPending, true);
    assert.equal(j.retryInMs, 10);
    await waitFor(() => runs.length === 3, 5_000, 'three attempts');
    assert.deepEqual([j.retryN, j.retryInMs], [3, 25], 'base 10, then 20, then capped at 25');
    assert.equal(j.retryPending, false);
    // a retry on a timer when the shutdown lands never runs: no new turn after it
    retry(r, j);
    close(r);
    await sleep(60);
    assert.equal(runs.length, 3);
    // and a retry asked for after the shutdown schedules nothing
    retry(r, j);
    assert.equal(j.retryN, 4);
  } finally {
    await rig.cleanup();
  }
});

test('W72: once the shutdown began every entry refuses new work — start, stop, call, post, the OB loop', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  const { r, hub } = rig;
  try {
    await start(r, null, 'wi_w72', {});
    close(r);
    await assert.rejects(start(r, null, 'wi_w72_new', {}), (err) => isClaimDeferred(err));
    await assert.rejects(stop(r, null, 'wi_w72', FinishWrapped), (err) => err === errStopped);
    await assert.rejects(call(r, null, 'wi_w72', async () => {}), (err) => err === errStopped);
    assert.equal(post(r, 'wi_w72', () => {}), false);
    assert.equal(hub.claimCount(), 1);
    assert.equal(hub.endCount(), 0);
    assert.equal(jobOf(r, 'wi_w72')?.state, StateRunning, 'nothing changed the running record');
    await drain(r, null);
    assert.equal(idle(r), true);
  } finally {
    await rig.cleanup();
  }
});
