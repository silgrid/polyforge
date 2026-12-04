// smoke.test.ts — the recovery lane over the real runtime core (polyforge#286 dev.29 D1e): a death recovery
// relaunches at the next spawn; a station restart reconciles a RUNNING record into a fresh derivation.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OBNeedsRecovery, applyOB } from '@polyforge/pf-engine/runtime/core';
import { RTRecovered, causeDaemonRestart } from '@polyforge/pf-engine/runtime/recover';
import { StateRunning, jobOf, loadState } from '@polyforge/pf-engine/runtime/state';
import { fakeSession, newTestRuntime, recordOf, seedJob, settleOps, writeStateFile, installOldAgent } from './helpers.ts';

test('death recovery relaunches at the next spawn and reports RTRecovered', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const j = await seedJob(rig, 'wi_a');
    const old = installOldAgent(j);
    await applyOB(rig.r, { kind: OBNeedsRecovery, spawn_n: 1, work_item: 'wi_a', reason: 'agent process exited' });
    assert.equal(old.terminates, 1);
    assert.equal(rig.engine.starts.length, 1);
    assert.equal(rig.engine.starts[0]?.spawnN, 2);
    assert.equal(rig.engine.starts[0]?.interruptedCause, 'agent process exited');
    assert.equal(j.state, StateRunning);
    const rt = rig.toOB.drain();
    assert.deepEqual([rt.at(-1)?.kind, rt.at(-1)?.spawn_n], [RTRecovered, 2]);
    assert.deepEqual(rig.scene.commits.map((c) => c.message), ['recover: commit dirty capsule before re-derivation']);
    assert.ok(rig.revoked.includes('wi_a'), 'the old derivation\'s tokens die with its tree');
  } finally {
    await rig.cleanup();
  }
});

test('restart reconciles a RUNNING record: reap, verify, relaunch under daemon_restart', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const wi = 'wi_r';
    await seedJob(rig, wi); // creates the capsule dir
    rig.r.jobs.clear();
    await writeStateFile(rig, [recordOf(rig, wi, { spawn_n: 3 })]);
    rig.hub.hold(wi, fakeSession(wi), 'running');
    await rig.r.lc.restart(new AbortController().signal);
    await settleOps(rig.r, 10_000);
    assert.deepEqual(rig.scene.reaps.map((x) => x.wi).slice(0, 1), [wi], 'the orphan reap runs first');
    assert.equal(rig.engine.starts.length, 1);
    assert.equal(rig.engine.starts[0]?.spawnN, 4);
    assert.equal(rig.engine.starts[0]?.interruptedCause, causeDaemonRestart);
    assert.equal(jobOf(rig.r, wi)?.state, StateRunning);
    const recs = (await loadState(rig.r.statePath)).jobs ?? [];
    assert.equal(recs[0]?.spawn_n, 4);
  } finally {
    await rig.cleanup();
  }
});
