// go-recover-d2.test.ts — the Go runtime's D2 recovery-closure and cancel-intent tests, ported by name (polyforge#286
// dev.29 D1e; Go: internal/polyforge/runtime/d2_recovery_test.go, cancel_intent_test.go) over the recovery rig
// (helpers.ts: the REAL recovery Lifecycle). The Go rig's real git capsule, bare remote and `sleep` agent are the
// rig's fakes here: a landed push is a recorded commit with no pushErr, the capsule head is the fake scene head,
// and a killed agent is a FakeHandle whose terminate ended its Run.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { CancelIntent } from '../../../execution/src/capsule/index.ts';
import { ERROR_CODES, type api, type protocol } from '../../../contract/index.ts';
import { asPfError } from '@polyforge/kernel';
import {
  FinishBlocked, FinishWrapped, RTFinished, abandonClaim, call, close, coreSeams, start, stop, verifySealedHead,
  type Runtime,
} from '@polyforge/pf-engine/runtime/core';
import { CauseOperatorAttach, boundedFail, reconcileRecord, recoverCore, restart } from '@polyforge/pf-engine/runtime/recover';
import { dirExists, quarantineCapsule, sceneSeams } from '../../../execution/src/runtime/scene/index.ts';
import {
  StateEndPending, StateRecovering, StateRunning, jobOf, loadClaiming, loadState, noteClaiming, transition,
  type JobCore,
} from '@polyforge/pf-engine/runtime/state';
import { FakeHub, installOldAgent, newTestRuntime, seedJob, settleOps, sleep, waitFor, writeExecution, type Rig } from './helpers.ts';

// ---------------------------------------------------------------------------
// the Go tests' own helpers

/** underLock (testhelpers_test.go:1022): fn as a turn of wi's actor, waited for (its error dropped, as Go's `_ =`). */
async function underLock(r: Runtime, wi: string, fn: () => Promise<unknown>): Promise<void> {
  await call(r, null, wi, async () => {
    await fn();
  }).catch(() => {});
}

/** recoverOp (testhelpers_test.go:1071): one recovery of j's current derivation through its actor. */
async function recoverOp(r: Runtime, j: JobCore, cause: string, detail: string): Promise<void> {
  await call(r, null, j.wi, async () => {
    if (jobOf(r, j.wi) === j && j.state === StateRunning) await recoverCore(r, r.signal, j, cause, detail);
  }).catch(() => {});
}

/** recvRT (testhelpers_test.go:765): the next RT message, within 5 s. */
async function recvRT(rig: Rig): Promise<protocol.RTMsg> {
  let m: protocol.RTMsg | undefined;
  await waitFor(() => (m = rig.toOB.drain()[0]) !== undefined, 5_000, 'an RT message');
  return m!;
}

async function records(r: Runtime) {
  return (await loadState(r.statePath)).jobs ?? [];
}

/** endPendingRuntime (d2_recovery_test.go:94): a RECOVERING job the hub holds, with a fast retry chain. */
async function endPendingRuntime(hub: FakeHub): Promise<{ rig: Rig; j: JobCore }> {
  const rig = await newTestRuntime({ endRetryBaseMs: 10, endRetryMaxMs: 20 }, hub);
  const j = await seedJob(rig, 'wi_d2_end');
  hub.hold(j.wi, j.sessionID, 'running');
  transition(j, StateRecovering); // boundedFail's real entry state
  return { rig, j };
}

/** A fresh daemon over rig's data dir and mapping (Go: r2.cfg = r.cfg; r2.statePath = r.statePath). */
function sameDataDir(rig: Rig) {
  return { dataDir: rig.r.cfg.dataDir, mapping: rig.r.cfg.mapping, endRetryBaseMs: 10, endRetryMaxMs: 20 };
}

/** restartSettled (testhelpers_test.go:1055): Restart, then every actor it started settled. */
async function restartSettled(r: Runtime): Promise<void> {
  await restart(r, new AbortController().signal);
  await settleOps(r, 20_000);
}

/** waitRetryIdle (endpending_push_test.go:90): no actor has work. */
async function waitRetryIdle(r: Runtime): Promise<void> {
  await waitFor(() => r.boxes.size === 0, 5_000, 'the actors to finish');
}

/** writeExecutionState (d2_recovery_test.go:344): a minimal in-flight execution.json. */
async function writeExecutionState(capDir: string, workflowStatus: string): Promise<void> {
  await writeExecution(capDir, {
    work_item_id: 'wi',
    current_step: 'grill',
    workflow_status: workflowStatus,
    bundle_digest: 'd0',
    steps: { grill: { status: 'in_progress' } },
  } as Parameters<typeof writeExecution>[1]);
}

const errUnreachable = (): Error => new Error('aihub unreachable (scripted)');

// ---------------------------------------------------------------------------
// d2_recovery_test.go

test('TestBoundedFailKillsAgentAndPushesDirtyWork', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const j = await seedJob(rig, 'wi_d2_commit');
    await writeExecutionState(j.capsuleDir, 'running');
    const h = installOldAgent(j);
    // arm the single recovery ledger (C7) so this recovery re-entry bounded-fails: pre-spent to the bound
    j.recoverFails = rig.r.cfg.maxRecoveries ?? 0;
    await writeFile(join(j.capsuleDir, 'last-work.txt'), 'dirty\n');
    await recoverOp(rig.r, j, 'agent_death', 'x');
    const msg = await recvRT(rig);
    assert.deepEqual([msg.kind, msg.reason], [RTFinished, FinishBlocked], 'expected RTFinished(blocked)');
    assert.equal(h.done(), true, 'the live agent is killed before the verdict');
    assert.deepEqual(
      rig.scene.commits.map((c) => c.wi),
      [j.wi],
      'the dirty capsule must be committed and pushed before the WI is blocked',
    );
    assert.equal(rig.scene.pushErr.size, 0);
    const head = rig.scene.head;
    assert.notEqual(head, '');
    assert.equal(hub.lastEnd()?.head_sha, head, 'the blocked verdict must carry the sealed head');
  } finally {
    await rig.cleanup();
  }
});

test('TestBoundedFailMissingCapsuleKillsAgent', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const j = await seedJob(rig, 'wi_d2_missing');
    const h = installOldAgent(j);
    await rm(j.capsuleDir, { recursive: true, force: true });
    await recoverOp(rig.r, j, 'daemon_restart', 'x');
    const msg = await recvRT(rig);
    assert.equal(msg.reason, FinishBlocked, 'expected blocked');
    assert.equal(h.done(), true, 'no live driver survives the verdict');
    assert.equal(hub.lastEnd()?.head_sha ?? '', '', 'no capsule, no head');
  } finally {
    await rig.cleanup();
  }
});

test('TestBoundedFailSessionEndFailureKeepsRecordAndRetries', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const { rig, j } = await endPendingRuntime(hub);
  try {
    hub.end.set(j.wi, errUnreachable());
    await underLock(rig.r, j.wi, () => boundedFail(rig.r, null, j, 'boom'));
    const msg = await recvRT(rig);
    assert.deepEqual([msg.kind, msg.reason], [RTFinished, FinishBlocked], 'observe must be released blocked');
    assert.notEqual(jobOf(rig.r, j.wi), null, 'an unacknowledged blocked close must keep the job record');
    const recs = await records(rig.r);
    assert.deepEqual(
      recs.map((x) => [x!.state, x!.session_id, x!.end_note]),
      [[StateEndPending, j.sessionID, 'boom']],
      'the durable record must be end_pending carrying secret+note',
    );
    await sleep(60); // a few failed retries
    assert.notEqual(jobOf(rig.r, j.wi), null, 'record dropped while the hub is still unreachable');
    hub.end.delete(j.wi);
    await waitFor(() => jobOf(rig.r, j.wi) === null, 5_000, 'the retry to land the blocked close');
    assert.equal(hub.lastEnd()?.status, 'parked', 'retry must send the recorded verdict');
    assert.equal(hub.lastEnd()?.note, 'parked:engine: boom', 'retry must send the recorded verdict, its park kind first');
    const deadline = Date.now() + 5_000;
    while ((await records(rig.r)).length !== 0) {
      if (Date.now() > deadline) assert.fail('state.json to drop the record: not reached within 5000ms');
      await sleep(10);
    }
  } finally {
    await rig.cleanup();
  }
});

test('TestRestartRetriesEndPendingRecord', { timeout: 30_000 }, async () => {
  const hub = new FakeHub();
  const { rig, j } = await endPendingRuntime(hub);
  let rig2: Rig | null = null;
  try {
    hub.end.set(j.wi, errUnreachable());
    await underLock(rig.r, j.wi, () => boundedFail(rig.r, null, j, 'boom'));
    close(rig.r);
    // fresh daemon over the same data dir, hub reachable again
    rig2 = await newTestRuntime(sameDataDir(rig), hub);
    assert.equal(rig2.r.statePath, rig.r.statePath);
    hub.end.delete(j.wi);
    await restartSettled(rig2.r);
    // the restart only schedules the retry (never a synchronous push before the socket serves): wait for the lane
    await waitFor(() => hub.endCount() > 0, 5_000, 'the end_pending close to be replayed');
    await waitRetryIdle(rig2.r);
    assert.equal(hub.endCount(), 1, 'restart must replay the blocked close');
    assert.equal(hub.lastEnd()?.status, 'parked', 'restart must replay the blocked close');
    assert.equal(jobOf(rig2.r, j.wi), null, 'the settled end_pending record must be dropped');
    assert.equal((await records(rig2.r)).length, 0, 'the settled end_pending record must be dropped');
  } finally {
    if (rig2 !== null) await rig2.cleanup();
    await rig.cleanup();
  }
});

test('TestEndPendingSettlesWhenSessionNoLongerHoldsWI', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const { rig, j } = await endPendingRuntime(hub);
  try {
    hub.end.set(j.wi, new Error('answer lost (scripted)'));
    hub.held.set(j.wi, ''); // the close landed server-side
    hub.status.set(j.wi, 'parked');
    await underLock(rig.r, j.wi, () => boundedFail(rig.r, null, j, 'boom'));
    assert.equal(jobOf(rig.r, j.wi), null, 'a session that no longer holds the WI settles the close');
  } finally {
    await rig.cleanup();
  }
});

test('TestAbandonClaimRetriesSessionEnd', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const { rig, j } = await endPendingRuntime(hub);
  try {
    await noteClaiming(rig.r, j.wi, j.sessionID, null);
    hub.end.set(j.wi, errUnreachable());
    const orig = new Error('capsule clone failed');
    let got: unknown = null;
    await underLock(rig.r, j.wi, async () => {
      try {
        await abandonClaim(rig.r, j, orig, 'clone');
      } catch (err) {
        got = err;
      }
    });
    assert.equal(got, orig, 'the original error must be returned');
    assert.deepEqual(
      (await records(rig.r)).map((x) => [x!.state, x!.session_id]),
      [[StateEndPending, j.sessionID]],
      'the unacknowledged close must be kept end_pending in state.json',
    );
    hub.end.delete(j.wi);
    await waitFor(() => jobOf(rig.r, j.wi) === null, 5_000, 'the end_pending job to settle');
    assert.equal((await loadClaiming(rig.r)).has(j.wi), false, 'the journal entry outlived the compensation');
    assert.equal(hub.lastEnd()?.status, 'parked', 'expected the blocked close');
  } finally {
    await rig.cleanup();
  }
});

test('TestQuarantineCapsuleRollsBackOnSecondMoveFailure', { timeout: 20_000 }, async () => {
  const base = await mkdtemp(join(tmpdir(), 'd1e-quarantine-'));
  const orig = sceneSeams.rename;
  try {
    const capDir = join(base, 'capsules', 'wi_q');
    const gitDir = join(base, 'git', 'wi_q.git');
    for (const d of [capDir, gitDir]) await mkdir(d, { recursive: true });
    sceneSeams.rename = async (from, to) => {
      if (from === capDir) throw new Error('injected EXDEV');
      return orig(from, to);
    };
    let err: unknown = null;
    try {
      await quarantineCapsule(capDir, gitDir);
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof Error && err.message.includes('git-dir restored'), `expected a restored-failure error, got ${String(err)}`);
    assert.ok((await dirExists(gitDir)) && (await dirExists(capDir)), 'the scene must be whole again (git-dir back, worktree untouched)');
    const ents = await readdir(dirname(gitDir));
    assert.equal(ents.length, 1, `no quarantined leftovers expected, got ${ents.join(' ')}`);
    // and the success path still moves both under one timestamp
    sceneSeams.rename = orig;
    await quarantineCapsule(capDir, gitDir);
    assert.ok(!(await dirExists(gitDir)) && !(await dirExists(capDir)), 'both must have moved aside');
  } finally {
    sceneSeams.rename = orig;
    await rm(base, { recursive: true, force: true });
  }
});

test('TestQuarantineCapsuleReportsFailedRestore', { timeout: 20_000 }, async () => {
  const base = await mkdtemp(join(tmpdir(), 'd1e-quarantine-'));
  const orig = sceneSeams.rename;
  try {
    const capDir = join(base, 'c');
    const gitDir = join(base, 'g');
    await mkdir(capDir, { recursive: true });
    await mkdir(gitDir, { recursive: true });
    sceneSeams.rename = async (from, to) => {
      if (from === capDir || from.includes('.quarantined.')) throw new Error('injected');
      return orig(from, to);
    };
    let err: unknown = null;
    try {
      await quarantineCapsule(capDir, gitDir);
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof Error && err.message.includes('split the scene'), `expected the split-scene report, got ${String(err)}`);
  } finally {
    sceneSeams.rename = orig;
    await rm(base, { recursive: true, force: true });
  }
});

test('TestVerifySealedHead', { timeout: 20_000 }, async () => {
  // the capsule head is the rig's scene head (Go: a real git capsule's HEAD); no quarantined generation exists in
  // either rig, so the "head nowhere on this machine" case reads the same
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const j = await seedJob(rig, 'wi_d2_head');
    const head = await coreSeams.head(j.git);
    const claimOf = (sealedHead: string, sealedMachine: string): api.SessionClaim => ({
      work_item_id: j.wi,
      session_fingerprint: j.sessionFingerprint,
      machine_id: '',
      bundle_name: '',
      claimed_at: '',
      sealed_head: sealedHead,
      sealed_machine: sealedMachine,
    });
    const cases: Array<{ name: string; c: api.SessionClaim; wantErr: boolean }> = [
      { name: 'no seal recorded', c: claimOf('', ''), wantErr: false },
      { name: 'same machine, head matches', c: claimOf(head, 'm-test'), wantErr: false },
      { name: 'same machine, head nowhere on this machine', c: claimOf('deadbeef', 'm-test'), wantErr: true },
      { name: 'other machine, head matches', c: claimOf(head, 'm-other'), wantErr: false },
      { name: 'other machine, stale clone', c: claimOf('deadbeef', 'm-other'), wantErr: true },
    ];
    for (const tc of cases) {
      let err: unknown = null;
      try {
        await verifySealedHead(rig.r, new AbortController().signal, j, tc.c);
      } catch (e) {
        err = e;
      }
      assert.equal(err !== null, tc.wantErr, `${tc.name}: err=${String(err)} wantErr=${tc.wantErr}`);
      if (err !== null) {
        assert.equal(asPfError(err)?.code, ERROR_CODES.ErrDaemonSealedHeadMismatch, `${tc.name}: the refusal must be typed`);
      }
    }
  } finally {
    await rig.cleanup();
  }
});

test('TestEndPendingWithGoneCapsuleStillRetries', { timeout: 30_000 }, async () => {
  const hub = new FakeHub();
  const { rig, j } = await endPendingRuntime(hub);
  let rig2: Rig | null = null;
  try {
    hub.end.set(j.wi, errUnreachable());
    await underLock(rig.r, j.wi, () => boundedFail(rig.r, null, j, 'boom'));
    close(rig.r);
    if (j.capsuleDir !== '') await rm(j.capsuleDir, { recursive: true, force: true });
    rig2 = await newTestRuntime(sameDataDir(rig), hub);
    hub.end.delete(j.wi);
    await restartSettled(rig2.r);
    await waitFor(() => hub.endCount() > 0, 5_000, 'the end_pending close to be replayed');
    await waitRetryIdle(rig2.r);
    assert.ok(hub.endCount() >= 1, 'the blocked close must still be retried');
    assert.equal(hub.lastEnd()?.status, 'parked', 'the blocked close must still be retried');
    assert.equal(hub.lastEnd()?.note, 'parked:engine: boom', 'the blocked close must still be retried');
  } finally {
    if (rig2 !== null) await rig2.cleanup();
    await rig.cleanup();
  }
});

test('TestDegradedSealCarriesHeadAndGuardsOtherMachine', { timeout: 30_000 }, async () => {
  // Go's pre-receive hook refusing the seal push is the rig's pushErr; machine b's stale clone is a scene head that
  // differs from the sealed one (Go: b clones the hub's capsule repo, which never got the unpushed commit)
  const hub = new FakeHub();
  const a = await newTestRuntime({}, hub);
  let b: Rig | null = null;
  try {
    const wi = 'wi_seal_degraded_head';
    await start(a.r, null, wi, {});
    const j = jobOf(a.r, wi);
    assert.notEqual(j, null, 'no job after Start');
    a.scene.pushErr.set(wi, new Error('! [remote rejected] main -> main (pre-receive hook declined)'));
    await writeFile(join(j!.capsuleDir, 'unpushed.txt'), 'work\n');
    await stop(a.r, null, wi, FinishWrapped);
    const head = await coreSeams.head(j!.git);
    assert.notEqual(head, '');
    const end = hub.lastEnd();
    assert.deepEqual([end?.status, end?.head_sha], ['parked', head], 'the degraded close must be parked carrying the local head');

    b = await newTestRuntime({ machineID: 'm-other' }, hub);
    coreSeams.head = async () => 'ffffffffffffffffffffffffffffffffffffffff'; // b's clone: the hub's stale head
    let err: unknown = null;
    try {
      await start(b.r, null, wi, {});
    } catch (e) {
      err = e;
    }
    assert.equal(
      asPfError(err)?.code,
      ERROR_CODES.ErrDaemonSealedHeadMismatch,
      `a continue on another machine from the stale hub head = ${String(err)}`,
    );
  } finally {
    if (b !== null) await b.cleanup();
    await a.cleanup();
  }
});

// ---------------------------------------------------------------------------
// cancel_intent_test.go

test('TestLostAnswerEndPendingSettleCancels', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const calls: CancelIntent[] = [];
    rig.r.cfg.cancelRequested = (_wi, intent) => calls.push(intent);
    const j = await seedJob(rig, 'wi_cancel_lost');
    const intent: CancelIntent = { question_id: 'q1', answer: 'cancel', answered_by: 'owner' };
    await writeExecution(j.capsuleDir, { workflow_status: 'blocked', cancel_requested: intent });
    j.state = StateEndPending;
    hub.hold(j.wi, '', 'parked'); // the close landed server-side
    await underLock(rig.r, j.wi, () => reconcileRecord(rig.r, j, CauseOperatorAttach));
    assert.equal(jobOf(rig.r, j.wi), null, 'the lost-answer close settles the end_pending record');
    assert.equal(calls.length, 1, `the settled lost-answer close must call the cancel door once, got ${JSON.stringify(calls)}`);
    assert.deepEqual(
      [calls[0]!.question_id, calls[0]!.answer, calls[0]!.answered_by, calls[0]!.at ?? ''],
      [intent.question_id, intent.answer, intent.answered_by, ''],
      'the cancel door gets the capsule intent',
    );
  } finally {
    await rig.cleanup();
  }
});

test('TestBlockedCloseWithoutIntentCancelsNothing', { timeout: 30_000 }, async (t) => {
  const cases: Array<{ name: string; intent: CancelIntent | null; want: number }> = [
    { name: 'intent', intent: { question_id: 'q1', answer: 'cancel' }, want: 1 },
    { name: 'resumed', intent: null, want: 0 },
  ];
  for (const tc of cases) {
    await t.test(tc.name, { timeout: 15_000 }, async () => {
      const hub = new FakeHub();
      const { rig } = await endPendingRuntime(hub);
      try {
        const calls: CancelIntent[] = [];
        rig.r.cfg.cancelRequested = (_wi, intent) => calls.push(intent);
        const j = jobOf(rig.r, 'wi_d2_end')!;
        await writeExecution(j.capsuleDir, { workflow_status: 'blocked', cancel_requested: tc.intent });
        await underLock(rig.r, j.wi, () => boundedFail(rig.r, null, j, 'incomplete'));
        assert.equal(calls.length, tc.want, `cancel door calls = ${calls.length} (${JSON.stringify(calls)}), want ${tc.want}`);
      } finally {
        await rig.cleanup();
      }
    });
  }
});
