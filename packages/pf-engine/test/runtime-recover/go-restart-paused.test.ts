// go-restart-paused.test.ts — Go runtime tests of the retained PAUSED record: the M4 revalidation (revalidatePaused
// on Run's tick), the live resume door over a recovery parked on the old Run (ResumePaused → ResumeParked) and the
// execution-disabled Cell's restart (polyforge#286 dev.29 D1e; Go: internal/polyforge/runtime/paused_revalidate_test.go,
// resume_parked_test.go, w350_restart_disabled_test.go).

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { test } from 'node:test';
import { FinishPaused, run, sessionPathFor } from '@polyforge/pf-engine/runtime/core';
import { ResumeAttached, ResumeParked, recoverSeams, restart, resumePaused } from '@polyforge/pf-engine/runtime/recover';
import {
  StatePaused, StateRecovering, StateRunning, jobOf, loadState, type Config, type jobRecord,
} from '@polyforge/pf-engine/runtime/state';
import {
  FakeHandle, FakeHub, newTestRuntime, recordOf, seedJob, settleOps, waitFor, writeStateFile, type Rig,
} from './helpers.ts';

async function restartSettled(rig: Rig): Promise<void> {
  await restart(rig.r, new AbortController().signal);
  await settleOps(rig.r, 20_000);
}

function matrixRecord(rig: Rig, wi: string, init: Partial<jobRecord> = {}): jobRecord {
  const rec = recordOf(rig, wi, init);
  return { ...rec, transcript: sessionPathFor(rec.capsule_dir, rec.session_fingerprint), ...init };
}

async function records(rig: Rig): Promise<jobRecord[]> {
  return ((await loadState(rig.r.statePath)).jobs ?? []).filter((x): x is jobRecord => x !== null);
}

async function writeTranscript(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, '{"type":"message_end"}\n');
}

test('startup hold loads retained records without attaching until host resume', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_startup_hold';
    const rec = matrixRecord(rig, wi, { state: StatePaused, clean_pause: true });
    hub.hold(wi, rec.session_id, 'paused');
    await writeStateFile(rig, [rec]);
    await writeTranscript(rec.transcript);
    const gate = Promise.withResolvers<void>();
    await restart(rig.r, new AbortController().signal, gate.promise);
    await settleOps(rig.r, 10_000);
    assert.equal(hub.verifyCount(wi), 0);
    assert.equal(jobOf(rig.r, wi)?.state, StatePaused);
    gate.resolve();
    await waitFor(() => hub.attaches.length === 1, 5_000, 'retained session attaches after host resume');
    await settleOps(rig.r, 10_000);
  } finally {
    await rig.cleanup();
  }
});

// paused_revalidate_test.go

/**
 * pausedHeldRuntime (paused_revalidate_test.go:19): one retained paused record (an operator pause: hub paused,
 * clean_pause set) seeded through Restart, then the runtime's loop with a fast paused-record revalidation cadence.
 */
async function pausedHeldRuntime(wi: string, cfg: Partial<Config> = {}): Promise<{ rig: Rig; hub: FakeHub; stopRun: () => Promise<void> }> {
  const hub = new FakeHub();
  const rig = await newTestRuntime({ sessionRevalidateEveryMs: 20, ...cfg }, hub);
  const rec = matrixRecord(rig, wi, { state: StatePaused, clean_pause: true, stop_reason: 'paused' });
  hub.hold(wi, rec.session_id, 'paused');
  hub.cleanPause.set(wi, true);
  await writeStateFile(rig, [rec]);
  await mkdir(rec.capsule_dir, { recursive: true });
  await restartSettled(rig);
  assert.equal(jobOf(rig.r, wi)?.state, StatePaused, 'the operator pause must leave a retained paused record');
  const ac = new AbortController();
  const done = run(rig.r, ac.signal);
  return {
    rig,
    hub,
    stopRun: async () => {
      ac.abort();
      await done;
    },
  };
}

test('TestRevalidatePausedReleasesCanceledRecord', { timeout: 20_000 }, async () => {
  const wi = 'wi_w217cancel';
  const { rig, hub, stopRun } = await pausedHeldRuntime(wi);
  try {
    hub.held.set(wi, '');
    hub.status.set(wi, 'canceled');
    hub.cleanPause.set(wi, false);
    await waitFor(() => jobOf(rig.r, wi) === null, 10_000, "the canceled work item's paused record released");
    await settleOps(rig.r, 10_000);
    assert.deepEqual(await records(rig), [], 'the released record must leave state.json');
    assert.deepEqual([hub.endCount(), hub.attaches.length, hub.claimCount()], [0, 0, 0], 'the release must make no hub transition');
  } finally {
    await stopRun();
    await rig.cleanup();
  }
});

test('TestRevalidatePausedKeepsMatchingRecord', { timeout: 30_000 }, async () => {
  const wi = 'wi_w217keep';
  const { rig, hub, stopRun } = await pausedHeldRuntime(wi);
  try {
    // waitVerifies: the paused-record revalidation answered n more verifies — proof the check ran
    const waitVerifies = async (n: number, phase: string): Promise<void> => {
      const want = hub.verifyCount(wi) + n;
      await waitFor(() => hub.verifyCount(wi) >= want, 10_000, `a paused-record revalidation ${phase}`);
    };
    await waitVerifies(3, 'with clean_pause set');
    hub.cleanPause.set(wi, false);
    await waitVerifies(3, 'with clean_pause cleared');
    assert.equal(jobOf(rig.r, wi)?.state, StatePaused, 'a paused record whose session still holds the work item must stay paused');
    assert.deepEqual([hub.attaches.length, hub.endCount()], [0, 0], 'the revalidation must not attach or end');
  } finally {
    await stopRun();
    await rig.cleanup();
  }
});

// resume_parked_test.go

test('TestResumePausedAnswersParkedWhileTheOldRunLives', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  recoverSeams.cleanupBoundMs = 50; // Go: cleanupBound = 50ms (the rig's restore puts it back)
  const old = new FakeHandle(2);
  old.outlive = true; // newParkedRunHandle: a Run that outlives its bounded teardown
  try {
    const wi = 'wi_resume_parked';
    const j = await seedJob(rig, wi);
    j.state = StatePaused;
    j.stopReason = FinishPaused;
    j.cleanPause = false;
    j.agent = old; // a retained record still naming a live driver Run
    j.agentPID = 0;
    hub.hold(wi, j.sessionID, 'paused');
    hub.cleanPause.set(wi, false); // the operator's pf answer PATCH
    const out = await resumePaused(rig.r, null, wi);
    assert.equal(out, ResumeParked, 'resume over a recovery parked on the live Run');
    assert.equal(j.state, StateRecovering, 'the parked work item must stay recovering');
    assert.equal(jobOf(rig.r, wi), j, 'the parked work item must stay in the table');
    old.finish();
    await waitFor(() => j.state === StateRunning, 5_000, 'the parked recovery to continue once the old Run exited');
  } finally {
    old.finish();
    await rig.cleanup();
  }
});

// w350_restart_disabled_test.go

test('TestW350DisabledCellRestartKeepsHeldPausedWorkPaused', { timeout: 30_000 }, async () => {
  let why = 'no model source';
  const hub = new FakeHub();
  const rig = await newTestRuntime({ executionDisabled: () => why }, hub);
  try {
    const wi = 'wi_w350held';
    const rec = matrixRecord(rig, wi, { state: StatePaused, clean_pause: true });
    hub.hold(wi, rec.session_id, 'paused'); // clean_pause cleared at the hub
    await writeStateFile(rig, [rec]);
    await mkdir(rec.capsule_dir, { recursive: true });
    await writeTranscript(rec.transcript);
    await restartSettled(rig);
    assert.equal(hub.attaches.length, 0, "a disabled Cell's restart attached the held paused session");
    assert.equal(rig.engine.starts.length, 0, "a disabled Cell's restart started the held work");
    assert.equal(hub.status.get(wi), 'paused', 'the hub status must stay paused');
    const recs = await records(rig);
    assert.equal(recs.length, 1);
    assert.equal(recs[0]?.state, StatePaused, 'the paused record must be retained as it was');
    assert.equal(recs[0]?.session_id, rec.session_id);
    await assert.rejects(resumePaused(rig.r, null, wi), 'a resume in the still-disabled Cell must be refused');
    assert.equal(hub.attaches.length, 0, 'the refused resume attached the session');

    // the Cell reopens: the operator's pf answer continues it in place
    why = '';
    const out = await resumePaused(rig.r, null, wi);
    await settleOps(rig.r, 20_000);
    assert.equal(hub.attaches.length, 1, "the reopened Cell's resume must attach once");
    assert.equal(out, ResumeAttached);
  } finally {
    await rig.cleanup();
  }
});
