// repeat-pause.test.ts — a repeat operator pause settles a pause whose SessionEnd(paused) never landed, in process,
// through the reconcile's own replay (polyforge#286 dev.30 S3; before it only the next restart replayed it). A pause
// that holds stays a no-op.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ERROR_CODES } from '@polyforge/pf-core/contract';
import { asPfError } from '@polyforge/pf-core/errors';
import { FinishPaused, RTFinished, stop } from '@polyforge/pf-engine/runtime/core';
import { StatePaused, jobInfo } from '@polyforge/pf-engine/runtime/state';
import { FakeHub, eventsOf, installOldAgent, newTestRuntime, seedJob, type Rig } from './helpers.ts';

async function settled(p: Promise<unknown>): Promise<Error | null> {
  try {
    await p;
    return null;
  } catch (err) {
    return err as Error;
  }
}

/** A running job whose operator pause persisted and tore the agent down, but whose SessionEnd(paused) failed. */
async function unsettledPause(wi: string): Promise<{ rig: Rig; hub: FakeHub }> {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  const j = await seedJob(rig, wi);
  hub.hold(wi, j.sessionID, 'running');
  const old = installOldAgent(j);
  hub.end.set(wi, new Error('connection refused (scripted)'));
  assert.notEqual(await settled(stop(rig.r, null, wi, FinishPaused)), null, 'the first pause reports its failed SessionEnd');
  hub.end.delete(wi);
  assert.equal(old.done(), true, 'the first pause tore the agent down');
  assert.equal(jobInfo(rig.r, wi)?.state, StatePaused);
  assert.equal(jobInfo(rig.r, wi)?.pauseSettled, false, 'the pause has not landed');
  assert.deepEqual([hub.endCount(), hub.status.get(wi)], [0, 'running']);
  assert.deepEqual(rig.toOB.drain(), [], 'no RTFinished for a pause that did not land');
  return { rig, hub };
}

test('a repeat pause replays the network half of a pause whose SessionEnd(paused) failed, and settles it', { timeout: 20_000 }, async () => {
  const wi = 'wi_s3_replay';
  const { rig, hub } = await unsettledPause(wi);
  try {
    await stop(rig.r, null, wi, FinishPaused);
    const j = rig.r.jobs.get(wi)!;
    assert.equal(hub.endCount(), 1, 'the pause is replayed once');
    const end = hub.lastEnd()!;
    assert.deepEqual([end.status, end.clean_pause, end.session_id], ['paused', true, j.sessionID]);
    assert.equal(hub.status.get(wi), 'paused');
    assert.equal(jobInfo(rig.r, wi)?.pauseSettled, true, 'the pause is settled');
    const msgs = rig.toOB.drain();
    assert.deepEqual(msgs.map((m) => [m.kind, m.reason, m.work_item]), [[RTFinished, FinishPaused, wi]], 'the monitor is released as a first pause does');
    assert.equal(eventsOf(rig, 'pending_pause_replay', wi).length, 1, 'the replay leaves its event');

    // settled: a further repeat asks the hub nothing
    const verifies = hub.verifyCount(wi);
    await stop(rig.r, null, wi, FinishPaused);
    assert.deepEqual([hub.verifyCount(wi), hub.endCount()], [verifies, 1]);
  } finally {
    await rig.cleanup();
  }
});

test('a repeat pause the hub does not answer changes nothing (503), and the next one settles the pause', { timeout: 20_000 }, async () => {
  const wi = 'wi_s3_unanswered';
  const { rig, hub } = await unsettledPause(wi);
  try {
    hub.lookupErr.set(wi, new Error('aihub unreachable (scripted)'));
    const e = await settled(stop(rig.r, null, wi, FinishPaused));
    assert.equal(asPfError(e)?.code, ERROR_CODES.ErrDaemonHubUnavailable, `an unanswered verify: ${e}`);
    assert.deepEqual([jobInfo(rig.r, wi)?.pauseSettled, hub.endCount()], [false, 0], 'nothing changed');
    hub.lookupErr.delete(wi);
    await stop(rig.r, null, wi, FinishPaused);
    assert.deepEqual([jobInfo(rig.r, wi)?.pauseSettled, hub.endCount(), hub.status.get(wi)], [true, 1, 'paused']);
  } finally {
    await rig.cleanup();
  }
});

test('a repeat pause whose earlier SessionEnd(paused) landed with its answer lost settles without resending it', { timeout: 20_000 }, async () => {
  const wi = 'wi_s3_lost';
  const { rig, hub } = await unsettledPause(wi);
  try {
    hub.status.set(wi, 'paused'); // the SessionEnd landed; only its answer was lost
    hub.cleanPause.set(wi, true);
    hub.end.set(wi, new Error('a resent SessionEnd(paused) would be refused (scripted)'));
    const logged = hub.log.length;
    await stop(rig.r, null, wi, FinishPaused);
    assert.deepEqual(hub.log.slice(logged), [`verify ${wi}`], 'only the verify: no SessionEnd is resent');
    assert.equal(jobInfo(rig.r, wi)?.pauseSettled, true);
    assert.deepEqual(rig.toOB.drain().map((m) => m.reason), [FinishPaused]);
    assert.equal(eventsOf(rig, 'pending_pause_replay', wi).length, 0, 'nothing was replayed');
  } finally {
    await rig.cleanup();
  }
});

test('a repeat pause after an operator resume cleared clean_pause at the hub replays nothing (409)', { timeout: 20_000 }, async () => {
  const wi = 'wi_s3_cleared';
  const { rig, hub } = await unsettledPause(wi);
  try {
    hub.status.set(wi, 'paused');
    hub.cleanPause.set(wi, false);
    const e = await settled(stop(rig.r, null, wi, FinishPaused));
    assert.equal(asPfError(e)?.code, ERROR_CODES.ErrDaemonConflict, `${e}`);
    assert.deepEqual([hub.endCount(), hub.attaches.length, rig.engine.starts.length], [0, 0, 0], 'neither replayed nor resumed');
    assert.equal(jobInfo(rig.r, wi)?.pauseSettled, false);
  } finally {
    await rig.cleanup();
  }
});

test('a repeat pause whose session the hub no longer holds releases the record (409)', { timeout: 20_000 }, async () => {
  const wi = 'wi_s3_gone';
  const { rig, hub } = await unsettledPause(wi);
  try {
    hub.forceEnd(wi);
    const e = await settled(stop(rig.r, null, wi, FinishPaused));
    assert.equal(asPfError(e)?.code, ERROR_CODES.ErrDaemonConflict, `${e}`);
    assert.equal(jobInfo(rig.r, wi), null, 'the record is released');
    assert.equal(hub.endCount(), 0);
  } finally {
    await rig.cleanup();
  }
});
