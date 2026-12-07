// go-restart-pendingclose.test.ts — Go runtime tests of the NEW-3 / polyforge#197 pending-close crash window of a
// retained Paused record (polyforge#286 dev.29 D1e; Go: internal/polyforge/runtime/restart_pending_close_test.go):
// the real close paths (operator pause, then a terminal close whose SessionEnd never lands — the crash stand-in)
// leave the record; a second station over the same data dir replays the close (reconcileRecord's
// pending_close_replay), keeps it on a failed replay, and the resume door refuses it while it is pending. The
// capsule's git is the scene fake (Go: initGitCapsule).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ERROR_CODES, type api, type protocol, wistatus } from '@polyforge/pf-core/contract';
import { asPfError } from '@polyforge/pf-core/errors';
import {
  FinishBlocked, FinishFailed, FinishPaused, FinishWrapped, RTFinished, close, newRuntime, stop, type Runtime,
} from '@polyforge/pf-engine/runtime/core';
import { recoverLifecycle, restart, resumePaused } from '@polyforge/pf-engine/runtime/recover';
import { StatePaused, loadState, type jobRecord } from '@polyforge/pf-engine/runtime/state';
import { Queue } from '@polyforge/pf-engine/supervise';
import { FakeEngine, FakeHub, fakeSession, newTestRuntime, seedJob, settleOps, waitFor, type Rig } from './helpers.ts';

async function records(r: Runtime): Promise<jobRecord[]> {
  return ((await loadState(r.statePath)).jobs ?? []).filter((x): x is jobRecord => x !== null);
}

async function settled(p: Promise<unknown>): Promise<Error | null> {
  try {
    await p;
    return null;
  } catch (err) {
    return err as Error;
  }
}

/**
 * seedPendingCloseOfRetainedPause (restart_pending_close_test.go:35): an operator pause (record retained,
 * clean_pause latched server-side), then a terminal close whose SessionEnd never reaches the hub; the first station
 * then stops (the crash: nothing of it runs on).
 */
async function seedPendingCloseOfRetainedPause(wi: string, reason: string): Promise<{ rig: Rig; sess: string }> {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  const sess = fakeSession(wi);
  hub.hold(wi, sess, 'running');
  await seedJob(rig, wi);
  // the operator pause: retained Paused record, hub paused + clean
  await stop(rig.r, null, wi, FinishPaused);
  const msg = rig.toOB.drain()[0];
  assert.deepEqual([msg?.kind, msg?.reason], [RTFinished, FinishPaused], 'the pause close must release observe with RTFinished(paused)');
  // the terminal close, crashing before SessionEnd reaches the hub
  hub.end.set(wi, new Error('daemon crashed before SessionEnd reached the server (scripted)'));
  assert.notEqual(await settled(stop(rig.r, null, wi, reason)), null, 'the terminal close must surface the scripted session-end failure');
  const recs = await records(rig.r);
  assert.equal(recs.length, 1, 'the crash-window state must retain exactly one record');
  assert.ok(recs[0]?.state === StatePaused && recs[0].clean_pause && recs[0].stop_reason === reason,
    `the crash-window record must be the retained paused shape carrying the pending ${reason} intent, got ${JSON.stringify(recs[0])}`);
  close(rig.r); // the crash itself: its pending close's retry would otherwise race the restarted station
  await settleOps(rig.r, 10_000);
  return { rig, sess };
}

interface Second {
  r2: Runtime;
  hub2: FakeHub;
  engine2: FakeEngine;
  events: string[];
}

/**
 * restartOverHub (restart_pending_close_test.go:94): a fresh station over the first one's data dir, the hub
 * scripted to the crash's truth (status, clean_pause; endErr keeps the SessionEnd outage going), an event tap, a
 * scripted engine; then Restart, settled.
 */
async function restartOverHub(rig: Rig, wi: string, sess: string, status: string, clean: boolean, endErr: Error | null): Promise<Second> {
  const events: string[] = [];
  const hub2 = new FakeHub();
  hub2.hold(wi, sess, status);
  hub2.cleanPause.set(wi, clean);
  if (endErr !== null) hub2.end.set(wi, endErr);
  const engine2 = new FakeEngine();
  const r2 = newRuntime(
    { ...rig.r.cfg, agentStarter: engine2.starter, eventTap: (w, kind) => events.push(w + '/' + kind) },
    hub2,
    null,
    new Queue<protocol.RTMsg>(),
    new Queue<protocol.OBMsg>(),
    { lifecycle: recoverLifecycle, tokens: { revokeWI: () => 0, revokeDispatch: () => 0 } },
  );
  await restartSettled(r2);
  return { r2, hub2, engine2, events };
}

async function restartSettled(r: Runtime): Promise<void> {
  await restart(r, new AbortController().signal);
  await settleOps(r, 20_000);
}

async function stopSecond(s: Second | null): Promise<void> {
  if (s === null) return;
  close(s.r2);
  await settleOps(s.r2, 10_000).catch(() => {});
}

function replayed(ends: api.SessionEndRequest[], status: string, sess: string): boolean {
  return ends.some((e) => e.status === status && e.session_id === sess);
}

test('TestRestartReplaysPendingFailedAndBlockedCloseOfRetainedPausedRecord', { timeout: 30_000 }, async () => {
  for (const reason of [FinishFailed, FinishBlocked]) {
    const wi = 'wi_new3_' + reason;
    const { rig, sess } = await seedPendingCloseOfRetainedPause(wi, reason);
    let s: Second | null = null;
    try {
      s = await restartOverHub(rig, wi, sess, 'paused', true, null);
      assert.ok(replayed(s.hub2.ends, wistatus.closeStatus(reason), sess),
        `${reason}: the restart must replay the pending close on the record's session secret, got ends=${JSON.stringify(s.hub2.ends)} events=${s.events.join(' ')}`);
      assert.equal(s.hub2.status.get(wi), wistatus.closeStatus(reason), `${reason}: the hub must hold the terminal verdict after the replay`);
      assert.deepEqual(await records(s.r2), [], `${reason}: the replayed close must drop the record`);
      assert.ok(s.events.includes(wi + '/pending_close_replay'), `${reason}: the replay must be surfaced as a diagnostic event`);
    } finally {
      await stopSecond(s);
      await rig.cleanup();
    }
  }
});

test('TestRestartPendingCloseReplayFailureKeepsRecordAndSurfaces', { timeout: 30_000 }, async () => {
  const wi = 'wi_new3_replayfail';
  const { rig, sess } = await seedPendingCloseOfRetainedPause(wi, FinishWrapped);
  let s: Second | null = null;
  try {
    s = await restartOverHub(rig, wi, sess, 'paused', true, new Error('the SessionEnd outage persists (scripted)'));
    // the replay's SessionEnd fails too (the scripted outage persists)
    assert.deepEqual(s.hub2.ends, [], 'the scripted outage must refuse the replay');
    // LOUD: the diagnostic event names the pending close
    assert.ok(s.events.includes(wi + '/pending_close_replay'), `the failed replay must still surface the pending close, got ${s.events.join(' ')}`);
    // KEPT: the record survives with its pending wrap intent intact
    let recs = await records(s.r2);
    assert.equal(recs.length, 1);
    assert.equal(recs[0]?.work_item_id, wi, 'a failed replay must keep the record for the next restart');
    assert.ok(recs[0]?.state === StatePaused && recs[0].clean_pause && recs[0].stop_reason === FinishWrapped,
      `the kept record must carry the pending wrap intent, got ${JSON.stringify(recs[0])}`);
    // the retry is real: once the hub accepts SessionEnd again, the next restart completes the close
    s.hub2.end.delete(wi);
    await restartSettled(s.r2);
    assert.ok(replayed(s.hub2.ends, 'done', sess), `the retried restart must complete the pending wrap close, got ends=${JSON.stringify(s.hub2.ends)}`);
    recs = await records(s.r2);
    assert.deepEqual(recs, [], 'the completed close must drop the record');
  } finally {
    await stopSecond(s);
    await rig.cleanup();
  }
});

test('TestRestartPlainRetainedPauseIsNotReplayed', { timeout: 30_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  let s: Second | null = null;
  try {
    const wi = 'wi_new3_plainpause';
    const sess = fakeSession(wi);
    hub.hold(wi, sess, 'running');
    await seedJob(rig, wi);
    await stop(rig.r, null, wi, FinishPaused);
    const msg = rig.toOB.drain()[0];
    assert.deepEqual([msg?.kind, msg?.reason], [RTFinished, FinishPaused], 'the pause close must release observe with RTFinished(paused)');
    s = await restartOverHub(rig, wi, sess, 'paused', true, null);
    assert.deepEqual(s.hub2.ends, [], 'a plain retained pause must produce no SessionEnd');
    const recs = await records(s.r2);
    assert.equal(recs.length, 1);
    assert.ok(recs[0]?.work_item_id === wi && recs[0].state === StatePaused, 'the plain retained pause must stay retained and paused');
    assert.equal(recs[0]?.stop_reason, FinishPaused, "the retained pause's stop_reason must stay the pause's own");
  } finally {
    await stopSecond(s);
    await rig.cleanup();
  }
});

test('TestRestartReplaysPendingCloseWhateverTheHubSaysOfTheLiveSession', { timeout: 90_000 }, async (t) => {
  const hubs = [
    { name: 'running', status: 'running', clean: false },
    { name: 'paused, clean_pause cleared', status: 'paused', clean: false },
    { name: 'paused + clean_pause', status: 'paused', clean: true },
  ];
  for (const h of hubs) {
    for (const reason of [FinishWrapped, FinishFailed, FinishBlocked]) {
      const name = h.name + '/' + reason;
      await t.test(name, { timeout: 20_000 }, async () => {
        const wi = 'wi_197_' + reason;
        const { rig, sess } = await seedPendingCloseOfRetainedPause(wi, reason);
        let s: Second | null = null;
        try {
          s = await restartOverHub(rig, wi, sess, h.status, h.clean, null);
          assert.ok(replayed(s.hub2.ends, wistatus.closeStatus(reason), sess) && s.hub2.status.get(wi) === wistatus.closeStatus(reason),
            `${name}: the pending close must be replayed, got ends=${JSON.stringify(s.hub2.ends)} hub=${s.hub2.status.get(wi)} events=${s.events.join(' ')}`);
          assert.equal(s.engine2.starts.length, 0, `${name}: a work item with a pending ${reason} close must never be resumed`);
          assert.deepEqual(await records(s.r2), [], `${name}: the replayed close must drop the record`);
          assert.ok(s.events.includes(wi + '/pending_close_replay'), `${name}: the replay must be surfaced as pending_close_replay`);
        } finally {
          await stopSecond(s);
          await rig.cleanup();
        }
      });
    }
  }
});

test('TestResumeRefusedWhileACloseIsPending', { timeout: 30_000 }, async () => {
  const wi = 'wi_197_resume';
  const { rig, sess } = await seedPendingCloseOfRetainedPause(wi, FinishWrapped);
  let s: Second | null = null;
  try {
    // the hub still unreachable for SessionEnd: the restart's replay fails and keeps the record (and arms its retry)
    s = await restartOverHub(rig, wi, sess, 'paused', false, new Error('SessionEnd outage (scripted)'));
    assert.ok(s.events.includes(wi + '/pending_close_replay_failed'), `a failed replay must be surfaced as its own event, got ${s.events.join(' ')}`);
    const rerr = await settled(resumePaused(s.r2, null, wi));
    const ae = asPfError(rerr);
    assert.ok(ae !== null && ae.code === ERROR_CODES.ErrDaemonConflict && ae.detail.includes('wrapped close of the paused record is pending'),
      `pf resume must be refused naming the pending close, got ${String(rerr)}`);
    assert.equal(s.engine2.starts.length, 0, 'a refused resume must spawn nothing');
  } finally {
    await stopSecond(s);
    await rig.cleanup();
  }
});

test('TestPausedCloseSessionEndFailureIsRetriedLive', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({ endRetryBaseMs: 10 }, hub);
  try {
    const wi = 'wi_197_live';
    hub.hold(wi, fakeSession(wi), 'running');
    await seedJob(rig, wi);
    await stop(rig.r, null, wi, FinishPaused);
    rig.toOB.drain();
    hub.end.set(wi, new Error('SessionEnd outage (scripted)'));
    assert.notEqual(await settled(stop(rig.r, null, wi, FinishWrapped)), null, 'the wrap close must surface the scripted session-end failure');
    // a repeat close (or a verdict swap) while it is pending is refused
    const err = await settled(stop(rig.r, null, wi, FinishFailed));
    const ae = asPfError(err);
    assert.ok(ae !== null && ae.code === ERROR_CODES.ErrDaemonConflict && ae.detail.includes('wrapped close is already in progress'),
      `a close over a pending close must be refused naming it, got ${String(err)}`);
    hub.end.delete(wi); // aihub is back
    let recs: jobRecord[] = [{} as jobRecord];
    const deadline = Date.now() + 5_000;
    while (!(hub.status.get(wi) === 'done' && recs.length === 0)) {
      assert.ok(Date.now() < deadline, `the failed close was never retried: hub ${hub.status.get(wi)}, records ${JSON.stringify(recs)}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
      recs = await records(rig.r);
    }
  } finally {
    await rig.cleanup();
  }
});
