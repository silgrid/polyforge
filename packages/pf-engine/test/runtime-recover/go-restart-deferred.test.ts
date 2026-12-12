// go-restart-deferred.test.ts — the Go runtime tests the runtime-core lane (D1d) deferred to D1e because they reach
// the code through Restart / reconcile / the fence's notOurs / finishSealLocally / the recovery engine
// (polyforge#286 dev.29 D1e; Go: internal/polyforge/runtime/actor_fence_test.go, claim_lock_test.go,
// claim_lost_answer_test.go, seal_retry_test.go, v15_session_test.go, capsule_name_test.go), plus the D1e half of
// the core lane's partial ports of the same files (named "<Go name> (restart half)"): there the rig's Lifecycle
// stood in for restart.go, here the real one runs. The capsule's git is the scene fake (Go: initGitCapsule).

import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { GoRawJSON } from '../../../kernel/src/index.ts';
import { ERROR_CODES, type protocol } from '../../../contract/index.ts';
import { PfError, asPfError } from '@polyforge/kernel';
import {
  FinishBlocked, FinishPaused, FinishWrapped, OBNeedsRecovery, RTFinished, RTStarted, applyOB, call, close, hubUnavailable,
  newRuntime, sessionPathFor, start, stop, type Runtime,
} from '@polyforge/pf-engine/runtime/core';
import {
  MissingCapsuleError, RTRecovered, recoverLifecycle, requireMidflightCapsule, restart,
} from '@polyforge/pf-engine/runtime/recover';
import {
  StateEndPending, StateRunning, StateSealing, jobInfo, jobOf, loadClaiming, loadState, noteClaiming, type jobRecord,
} from '@polyforge/pf-engine/runtime/state';
import { Queue } from '../../../session/src/supervise/index.ts';
import {
  FakeEngine, FakeHub, fakeSession, newTestRuntime, recordOf, seedJob, settleOps, sleep, testCapsuleDir, waitFor, workItem,
  writeStateFile, type Rig,
} from './helpers.ts';

const errLookupBoom = new Error('aihub unreachable (scripted)');
/** errTransport (claim_lost_answer_test.go:20): a claim whose request never landed */
const errTransport = new Error('Post "http://hub/api/v1/work-items/x/claim": context deadline exceeded');

async function restartSettled(r: Runtime): Promise<void> {
  await restart(r, new AbortController().signal);
  await settleOps(r, 20_000);
}

function matrixRecord(rig: Rig, wi: string, init: Partial<jobRecord> = {}): jobRecord {
  const rec = recordOf(rig, wi, init);
  return { ...rec, transcript: sessionPathFor(rec.capsule_dir, rec.session_fingerprint), ...init };
}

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

async function journaled(r: Runtime, wi: string) {
  return (await loadClaiming(r)).get(wi) ?? null;
}

/** A second station over rig's data dir (Go: New(r.cfg, hub, sp, …)): its own engine and RT queue. */
function secondStation(rig: Rig, hub: FakeHub): { r2: Runtime; engine2: FakeEngine; toOB2: Queue<protocol.RTMsg> } {
  const engine2 = new FakeEngine();
  const toOB2 = new Queue<protocol.RTMsg>();
  const r2 = newRuntime(
    { ...rig.r.cfg, agentStarter: engine2.starter },
    hub, null, toOB2, new Queue<protocol.OBMsg>(),
    { lifecycle: recoverLifecycle, tokens: { revokeWI: () => 0, revokeDispatch: () => 0 } },
  );
  return { r2, engine2, toOB2 };
}

async function stopStation(r: Runtime | null): Promise<void> {
  if (r === null) return;
  close(r);
  await settleOps(r, 10_000).catch(() => {});
}

// actor_fence_test.go

for (const reason of [FinishWrapped, FinishPaused]) {
  test(`TestCloseOfAnUnverifiedRecordVerifiesFirst/${reason} (restart half)`, { timeout: 20_000 }, async () => {
    // the record restored by the real Restart (its verify unanswered), the real fence and notOurs
    const hub = new FakeHub();
    const rig = await newTestRuntime({ endRetryBaseMs: 3_600_000 }, hub); // the restart's own retry stays out of the way
    try {
      const wi = 'wi_unverified';
      const rec = matrixRecord(rig, wi);
      await mkdir(rec.capsule_dir, { recursive: true });
      await writeStateFile(rig, [rec]);
      hub.hold(wi, rec.session_id, 'running');
      hub.lookupErr.set(wi, errLookupBoom);
      await restartSettled(rig.r);
      const e1 = await settled(stop(rig.r, null, wi, reason));
      assert.ok(hubUnavailable(e1), `a close before the verify answered = ${String(e1)}, want DAEMON-503`);
      hub.lookupErr.delete(wi);
      hub.hold(wi, fakeSession('another-daemon:' + wi), 'running');
      const e2 = await settled(stop(rig.r, null, wi, reason));
      assert.equal(asPfError(e2)?.code, ERROR_CODES.ErrDaemonConflict, `a close of a session the hub no longer holds = ${String(e2)}`);
      assert.equal(jobOf(rig.r, wi), null, 'the record must be released');
      assert.deepEqual([rig.scene.commits.length, rig.scene.pushes.length], [0, 0], 'push(es) under a session that was never verified');
      assert.equal(hub.endCount(), 0, 'SessionEnd(s) under a session that was never verified');
    } finally {
      await rig.cleanup();
    }
  });
}

test('TestStartBehindAStaleJournalReplayClaims', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_stale_replay';
    const stale = fakeSession('never-landed:' + wi);
    await noteClaiming(rig.r, wi, stale, null);
    hub.status.set(wi, 'ready');
    await restart(rig.r, new AbortController().signal);
    await start(rig.r, null, wi, {}); // queued behind the replay on the work item's actor
    const ji = jobInfo(rig.r, wi);
    assert.ok(ji !== null && ji.state === StateRunning && ji.sessionID !== stale, `job = ${JSON.stringify(ji?.state)}, want a fresh running claim`);
    assert.equal(hub.claimCount(), 1, 'the one fresh claim');
  } finally {
    await rig.cleanup();
  }
});

test('TestSealingRecordOfAGoneSessionFinishesLocally', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_seal_gone';
    const rec = matrixRecord(rig, wi, { state: StateSealing, stop_reason: FinishWrapped });
    await mkdir(rec.capsule_dir, { recursive: true });
    await writeStateFile(rig, [rec]);
    hub.forceEnd(wi);
    await restartSettled(rig.r);
    await waitFor(() => jobOf(rig.r, wi) === null, 5_000, 'the seal to finish');
    const kinds = rig.events.map((e) => e.kind);
    assert.ok(kinds.includes('seal_finished_locally'), `events ${kinds.join(' ')}, want seal_finished_locally`);
    const m = rig.toOB.drain()[0];
    assert.deepEqual([m?.kind, m?.work_item], [RTFinished, wi], 'observe must be released');
    assert.equal(hub.endCount(), 0, 'SessionEnd(s) under the gone session');
  } finally {
    await rig.cleanup();
  }
});

test('TestSealingBlockedCloseOfAGoneSessionReleasesWithTheHubStatus', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_seal_gone_blocked';
    const rec = matrixRecord(rig, wi, { state: StateSealing, stop_reason: FinishBlocked });
    await mkdir(rec.capsule_dir, { recursive: true });
    await writeStateFile(rig, [rec]);
    hub.forceEnd(wi);
    hub.status.set(wi, 'parked');
    await restartSettled(rig.r);
    await waitFor(() => jobOf(rig.r, wi) === null, 5_000, 'the seal to finish');
    const m = rig.toOB.drain()[0];
    assert.equal(m?.kind, RTFinished);
    assert.equal(m?.reason, 'blocked', "the release must carry aihub's blocked");
    assert.ok(!m?.unconfirmed, 'the release is confirmed');
  } finally {
    await rig.cleanup();
  }
});

// claim_lock_test.go

test('TestRestartEndsEndingJournalEntry', { timeout: 30_000 }, async (t) => {
  for (const landed of [true, false]) {
    await t.test(landed ? 'lands' : 'keeps-failing', { timeout: 20_000 }, async () => {
      const hub = new FakeHub();
      const rig = await newTestRuntime({ endRetryBaseMs: 3_600_000 }, hub); // the retry stays out of the way
      try {
        const x = 'wi_cl_restart_ending';
        const sess = fakeSession(x);
        // Go's literal record: only these fields (no project, no capsule)
        const rec: jobRecord = {
          ...recordOf(rig, x), project: '', session_fingerprint: '', capsule_dir: '', git_dir: '', bundle_name: '', spawn_n: 0,
          session_id: sess, state: StateEndPending, end_note: 'clone failed (scripted)', end_push_gave_up: true,
        };
        await writeStateFile(rig, [rec]);
        hub.hold(x, sess, 'running');
        if (!landed) hub.end.set(x, new Error('hub unreachable (scripted)'));
        await restartSettled(rig.r);
        await settleOps(rig.r, 10_000);
        assert.equal(hub.claimCount(), 0, 'the abandoned claim was replayed');
        if (landed) {
          assert.equal(jobOf(rig.r, x), null, 'the landed close kept the job');
          const e = hub.lastEnd();
          assert.deepEqual([e?.status, e?.session_id, e?.note], ['parked', sess, 'parked:engine: clone failed (scripted)'], 'restart close = parked with the recorded note, its park kind first');
          return;
        }
        const recs = await records(rig.r);
        assert.equal(recs.length, 1);
        assert.equal(recs[0]?.state, StateEndPending, 'the failed close dropped the record');
      } finally {
        await rig.cleanup();
      }
    });
  }
});

test('TestClaimEndRetryRefusesStart (restart half)', { timeout: 20_000 }, async () => {
  // the retried close is the real reconcile of the end_pending record (closeBlocked → SessionEnd(blocked)); the
  // scene failure is the rig's materialize error (Go: a task-repo clone of a missing URL)
  const hub = new FakeHub();
  const rig = await newTestRuntime({ endRetryBaseMs: 20, endRetryMaxMs: 40 }, hub);
  try {
    const bad = 'wi_cl_ending';
    rig.scene.materializeErr.set(bad, new PfError(ERROR_CODES.ErrDaemonSpawnFail, 'task repo app: clone failed (scripted)'));
    hub.end.set(bad, new Error('hub unreachable (scripted)'));
    assert.notEqual(await settled(start(rig.r, null, bad, {})), null, 'the start whose clone fails succeeded');
    assert.equal(await journaled(rig.r, bad), null, 'the compensation kept the claiming-journal entry next to its end_pending record');
    const ji = jobInfo(rig.r, bad);
    assert.equal(ji?.state, StateEndPending, 'after the failed compensation: the end_pending job');
    const recs = await records(rig.r);
    assert.ok(recs.length === 1 && recs[0]?.state === StateEndPending && recs[0].session_id === ji!.sessionID,
      'state.json carries the end_pending record with the claim\'s session');
    const claims = hub.claimCount();
    for (let i = 0; i < 3; i++) {
      assert.notEqual(await settled(start(rig.r, null, bad, {})), null, 'a Start during the compensation retry succeeded');
      await sleep(30);
    }
    assert.equal(hub.claimCount() - claims, 0, 'a start during the compensation retry claimed');
    hub.end.delete(bad);
    rig.scene.materializeErr.delete(bad);
    await waitFor(() => jobOf(rig.r, bad) === null, 10_000, 'the compensation retry to land');
    const last = hub.lastEnd();
    assert.deepEqual([last?.status, last?.session_id], ['parked', ji!.sessionID], 'the retried close is parked under the claim\'s session');
    hub.forceEnd(bad); // the owner's resume of the blocked work item
    await start(rig.r, null, bad, {});
  } finally {
    await rig.cleanup();
  }
});

// claim_lost_answer_test.go

test('TestJournalReplayTransportErrorKeepsEntry', { timeout: 30_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({ endRetryBaseMs: 10, endRetryMaxMs: 20 }, hub);
  try {
    const wi = 'wi_b1replay';
    const session = fakeSession(wi);
    await noteClaiming(rig.r, wi, session, null);
    hub.hold(wi, session, 'running');
    hub.claimFaults = [{ err: errTransport, afterCommit: false }];
    // replayClaims: the claiming-journal replay as Restart runs it, settled
    await restartSettled(rig.r);
    const ji = jobInfo(rig.r, wi);
    assert.equal(ji?.sessionID, session, 'the retried replay must adopt the journaled session');
    assert.equal(hub.claims.length, 2, 'the lost claim and its replay');
    assert.ok(hub.claims.every((c) => c.session_id === session), 'both under the journaled session');
    assert.equal((await loadClaiming(rig.r)).size, 0, 'journal must be settled');
  } finally {
    await rig.cleanup();
  }
});

// seal_retry_test.go

/** sealRetryRuntime (seal_retry_test.go:24): a started wi with a fast retry chain. */
async function sealRetryRuntime(wi: string): Promise<{ rig: Rig; hub: FakeHub }> {
  const hub = new FakeHub();
  const rig = await newTestRuntime({ endRetryBaseMs: 10, endRetryMaxMs: 20 }, hub);
  await start(rig.r, null, wi, {});
  assert.equal(rig.toOB.drain()[0]?.kind, RTStarted);
  return { rig, hub };
}

test('TestSealSessionEndBlipIsRetriedToDone (restart half)', { timeout: 20_000 }, async () => {
  // the retry's reconcile of the SEALING record is the real finishSeal
  const wi = 'wi_b4retry';
  const { rig, hub } = await sealRetryRuntime(wi);
  try {
    hub.end.set(wi, new Error('connection refused'));
    assert.notEqual(await settled(stop(rig.r, null, wi, FinishWrapped)), null, 'the failed SessionEnd must surface');
    assert.equal(jobOf(rig.r, wi)?.state, StateSealing);
    hub.end.delete(wi);
    await waitFor(() => jobOf(rig.r, wi) === null, 10_000, 'the retried close');
    await settleOps(rig.r, 5_000);
    assert.equal(hub.lastEnd()?.status, 'done');
    assert.deepEqual(await records(rig.r), []);
  } finally {
    await rig.cleanup();
  }
});

test('TestSealRetryStaleSessionFinishesLocally', { timeout: 20_000 }, async () => {
  const wi = 'wi_b4stale';
  const { rig, hub } = await sealRetryRuntime(wi);
  try {
    hub.end.set(wi, new Error('connection refused'));
    assert.notEqual(await settled(stop(rig.r, null, wi, FinishWrapped)), null, 'the failed SessionEnd must surface');
    // an admin ends the session meanwhile: every further close answers STALE_SESSION
    hub.end.set(wi, new PfError(ERROR_CODES.ErrCoreForbidden, 'session does not match the current holder', new GoRawJSON('{"reason":"STALE_SESSION"}')));
    await waitFor(() => jobOf(rig.r, wi) === null, 5_000, `job ${wi} to settle`);
    await waitFor(() => rig.r.boxes.size === 0, 5_000, 'the actors to finish');
    const kinds = rig.events.map((e) => e.kind);
    assert.ok(kinds.includes('seal_finished_locally'), `a local finish must leave a seal_finished_locally event, got ${kinds.join(' ')}`);
    assert.deepEqual(await records(rig.r), [], 'the local finish must drop the record');
  } finally {
    await rig.cleanup();
  }
});

// v15_session_test.go

test('TestJournalReplayUnstartableCompensatesBlocked', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  rig.engine.failWith = new Error('scripted fresh spawn failure'); // every fresh spawn fails
  try {
    const wi = 'wi_adoptfail';
    const session = fakeSession(wi);
    await noteClaiming(rig.r, wi, session, null);
    hub.hold(wi, session, 'running');
    await restartSettled(rig.r);
    await settleOps(rig.r, 20_000); // settleReplays: the journal replays clone outside Restart
    assert.equal(hub.claimCount(), 1, 'the adopted entry must be replayed exactly once');
    assert.equal(hub.claims[0]?.session_id, session, 'the replay must carry the journaled secret');
    assert.equal(hub.endCount(), 1, 'the failed replay must end the session exactly once');
    const end = hub.lastEnd();
    assert.deepEqual([end?.status, end?.session_id], ['parked', session], 'the compensation must be SessionEnd(parked) on our secret');
    assert.equal((await loadClaiming(rig.r)).size, 0, 'claiming journal must be empty after the compensation');
    assert.equal(jobOf(rig.r, wi), null, 'the compensated start must leave no live job');
  } finally {
    await rig.cleanup();
  }
});

test('TestSpawnNMonotonicAcrossRecoveries', { timeout: 20_000 }, async () => {
  // partial: Go reads the ordinals back from the capsule spawn journal its scripted engine writes (the rig's, not the
  // product's: the engine journals each derivation's input spawn_n); the fake engine journals nothing, so the
  // ordinals are the engine inputs themselves
  const hub = new FakeHub();
  hub.hold('wi_mono', fakeSession('wi_mono'), 'running');
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_mono';
    const j = await seedJob(rig, wi); // spawn_n 1 on the seed
    const seen: number[] = [];
    for (let i = 0; i < 2; i++) {
      await call(rig.r, null, wi, () => applyOB(rig.r, { kind: OBNeedsRecovery, spawn_n: j.spawnN, work_item: wi, reason: 'agent process exited' }));
      const msg = rig.toOB.drain().at(-1);
      assert.equal(msg?.kind, RTRecovered, `recovery ${i}: expected RTRecovered`);
      seen.push(msg!.spawn_n);
    }
    // 1 (seed) → 2 → 3: strictly monotonic, one step per recovery
    assert.deepEqual(seen, [2, 3], 'spawn_n must advance one step per recovery');
    assert.equal(j.spawnN, 3);
    const recs = await records(rig.r);
    assert.equal(recs.length, 1);
    assert.equal(recs[0]?.spawn_n, 3, 'state.json must persist spawn_n 3');
    assert.deepEqual(rig.engine.starts.map((s) => s.spawnN), [2, 3], 'the derivations carry the ordinals 2, 3');
  } finally {
    await rig.cleanup();
  }
});

// capsule_name_test.go

test('TestNewClaimCapsuleNamedBySlugAndFoundAfterRestart (restart half)', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const wi = 'wi_n140';
  hub.items.set(wi, workItem(wi, { slug: 'proj#140', seq: 140 }));
  const rig = await newTestRuntime({ gitRemoteBase: '/hub/git/' }, hub);
  let r2: Runtime | null = null;
  try {
    await start(rig.r, null, wi, {});
    const want = join(rig.ws, 'capsules', 'proj-140');
    assert.equal(jobInfo(rig.r, wi)?.capsuleDir, want);
    assert.equal(rig.toOB.drain()[0]?.kind, RTStarted);
    // crash: the agent dies with the station; a fresh runtime over the same data dir reconciles the record (the hub
    // still names our session)
    rig.engine.handles[0]?.finish();
    close(rig.r);
    await settleOps(rig.r, 10_000);
    const s = secondStation(rig, hub);
    r2 = s.r2;
    await restartSettled(r2);
    const m = s.toOB2.drain()[0];
    assert.deepEqual([m?.kind, m?.work_item], [RTRecovered, wi], `expected RTRecovered for ${wi}`);
    const ji2 = jobInfo(r2, wi);
    assert.equal(ji2?.capsuleDir, want, 'the restored job keeps the slug-named capsule');
    assert.equal(ji2?.slug, 'proj#140');
    assert.equal(rig.engine.starts.length + s.engine2.starts.length, 2);
    assert.equal(s.engine2.starts[0]?.capsuleDir, want, `the recovery derivation must run in ${want}`);
  } finally {
    await stopStation(r2);
    await rig.cleanup();
  }
});

test('TestRestartRecordWithoutCapsuleDirIsMissing', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    for (const name of ['wi_fb', 'proj-7']) await mkdir(testCapsuleDir(rig, name), { recursive: true });
    const err = await requireMidflightCapsule(rig.r, 'wi_fb', 'proj', '');
    assert.ok(err instanceof MissingCapsuleError, `a record without capsule_dir must be reported missing, got ${String(err)}`);
    assert.ok(err.message.includes('names no capsule directory') && !err.message.includes('missing at  '),
      `a record without capsule_dir needs its own message, got ${err.message}`);
    assert.equal(await requireMidflightCapsule(rig.r, 'wi_fb', 'proj', testCapsuleDir(rig, 'proj-7')), null, 'the recorded directory must be found');
  } finally {
    await rig.cleanup();
  }
});

test('TestUpgradeOldNamedCapsulesContinue', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  hub.items.set('wi_old_run', workItem('wi_old_run', { slug: 'proj#1', seq: 1 }));
  hub.items.set('wi_old_pause', workItem('wi_old_pause', { slug: 'proj#2', seq: 2 }));
  const rig = await newTestRuntime({}, hub);
  try {
    const run = matrixRecord(rig, 'wi_old_run');
    hub.hold('wi_old_run', run.session_id, 'running');
    const pause = matrixRecord(rig, 'wi_old_pause');
    hub.hold('wi_old_pause', pause.session_id, 'paused');
    for (const rec of [run, pause]) {
      assert.ok((rec.slug ?? '') === '' && rec.capsule_dir.endsWith('/' + rec.work_item_id), 'fixture must model an old id-named record');
      await mkdir(rec.capsule_dir, { recursive: true });
    }
    await writeStateFile(rig, [run, pause]);
    await restartSettled(rig.r);
    assert.ok(rig.scene.reaps.some((x) => x.wi === 'wi_old_run') && rig.scene.reaps.some((x) => x.wi === 'wi_old_pause'), 'both crashed trees reaped');
    const msgs = rig.toOB.drain();
    assert.deepEqual(msgs.map((m) => m.kind), [RTRecovered, RTRecovered]);
    assert.deepEqual(new Set(msgs.map((m) => m.work_item)), new Set(['wi_old_run', 'wi_old_pause']), 'both old work items must continue');
    for (const rec of [run, pause]) {
      assert.equal(jobInfo(rig.r, rec.work_item_id)?.capsuleDir, rec.capsule_dir, `${rec.work_item_id} must keep its recorded directory`);
    }
  } finally {
    await rig.cleanup();
  }
});
