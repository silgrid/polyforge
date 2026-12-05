// go-recover-missing.test.ts — missing_capsule_test.go (the mid-flight no-silent-rebuild guard, #103), ported by name
// (polyforge#286 dev.29 D1e) over the recovery rig (helpers.ts: the REAL recovery Lifecycle). "Nothing
// materialized" is the same three facts as Go's: no capsule dir, no external git dir, no derivation started.

import assert from 'node:assert/strict';
import { mkdir, rm, stat } from 'node:fs/promises';
import { test } from 'node:test';
import { FinishBlocked, FinishWrapped, RTFinished, gitDirFor, sessionPathFor, type Runtime } from '@polyforge/pf-engine/runtime/core';
import {
  EventCapsuleMissing, EventProjectUnmapped, MissingCapsuleError, RTRecovered, requireMidflightCapsule,
} from '@polyforge/pf-engine/runtime/recover';
import {
  StateEndPending, StatePaused, jobFromRecord, jobOf, type jobRecord,
} from '@polyforge/pf-engine/runtime/state';
import { FakeHub, newTestRuntime, recordOf, seedJob, settleOps, testCapsuleDir, waitFor, writeStateFile, type Rig } from './helpers.ts';
import { loadRecords, recoverOp, recvRT, underLock } from './go-recover-rig.ts';

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/** matrixRecord (restart_test.go:22): a RUNNING record of wi with no live agent. */
function matrixRecord(rig: Rig, wi: string): jobRecord {
  const rec = recordOf(rig, wi);
  rec.transcript = sessionPathFor(rec.capsule_dir, rec.session_fingerprint);
  return rec;
}

/** restartSettled (testhelpers_test.go:1055): Restart, then every actor it started settled. */
async function restartSettled(r: Runtime): Promise<void> {
  await r.lc.restart(new AbortController().signal);
  await settleOps(r, 20_000);
}

async function assertNothingMaterialized(rig: Rig, wi: string): Promise<void> {
  assert.ok(!(await exists(testCapsuleDir(rig, wi))), `capsule dir ${testCapsuleDir(rig, wi)} must NOT be created (no silent rebuild)`);
  assert.ok(!(await exists(gitDirFor(rig.r, wi))), `external git dir ${gitDirFor(rig.r, wi)} must NOT be created (no clone from remote)`);
  assert.equal(rig.engine.starts.length, 0, 'no derivation may spawn against a missing capsule');
}

/** assertBlocked (missing_capsule_test.go:42): the v2 §6 posture. */
async function assertBlocked(rig: Rig, rec: jobRecord, kind: string, wantInNote: string): Promise<void> {
  const wi = rec.work_item_id;
  assert.equal(rig.hub.endCount(), 1, 'exactly one SessionEnd(blocked) must fire');
  const end = rig.hub.lastEnd()!;
  assert.ok(
    end.status === 'blocked' && end.session_id === rec.session_id && (end.note ?? '').includes(wantInNote),
    `SessionEnd must be blocked under the stored secret with a note naming ${JSON.stringify(wantInNote)}, got ${JSON.stringify(end)}`,
  );
  assert.equal(rig.hub.status.get(wi), 'blocked', 'hub status');
  assert.ok(rig.events.some((e) => e.kind === kind), `durable event ${kind} not emitted (got ${rig.events.map((e) => e.kind).join(',')})`);
  assert.equal(jobOf(rig.r, wi), null, 'nothing may stay parked locally (job)');
  assert.equal((await loadRecords(rig.r)).length, 0, 'nothing may stay parked locally (records)');
  assert.equal(rig.hub.attaches.length, 0, 'no attach may fire');
  assert.equal(rig.hub.claimCount(), 0, 'no claim may fire');
  await assertNothingMaterialized(rig, wi);
}

test('TestRestartMissingMidflightCapsuleBlocks', { timeout: 30_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const wi = 'wi_missing_running';
    const rec = matrixRecord(rig, wi);
    rig.hub.hold(wi, rec.session_id, 'running'); // our session, still running
    await writeStateFile(rig, [rec]); // the capsule dir is deliberately NOT created

    await restartSettled(rig.r);
    await assertBlocked(rig, rec, EventCapsuleMissing, 'capsule missing at ' + testCapsuleDir(rig, wi));
    const msg = await recvRT(rig.toOB);
    assert.deepEqual([msg.kind, msg.reason, msg.work_item], [RTFinished, FinishBlocked, wi], 'expected RTFinished(blocked) so the slot is released');
  } finally {
    await rig.cleanup();
  }
});

test('TestRestartMissingPausedCapsuleBlocksBeforeAttach', { timeout: 30_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const wi = 'wi_missing_paused';
    const rec = matrixRecord(rig, wi);
    rec.state = StatePaused;
    rec.clean_pause = false;
    rig.hub.hold(wi, rec.session_id, 'paused');
    await writeStateFile(rig, [rec]);

    await restartSettled(rig.r);
    await assertBlocked(rig, rec, EventCapsuleMissing, 'capsule missing at');
  } finally {
    await rig.cleanup();
  }
});

test('TestRestartMissingPendingCloseCapsuleBlocks', { timeout: 30_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const wi = 'wi_missing_pclose';
    const rec = matrixRecord(rig, wi);
    rec.state = StatePaused;
    rec.clean_pause = true;
    rec.stop_reason = FinishWrapped; // the pending terminal close
    rig.hub.hold(wi, rec.session_id, 'paused');
    await writeStateFile(rig, [rec]);

    await restartSettled(rig.r);
    await assertBlocked(rig, rec, EventCapsuleMissing, 'capsule missing at');
  } finally {
    await rig.cleanup();
  }
});

test('TestRestartUnmappedProjectBlocks', { timeout: 30_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const wi = 'wi_unmapped';
    const rec = matrixRecord(rig, wi);
    rec.project = 'ghost'; // not in the mapping
    rig.hub.hold(wi, rec.session_id, 'running');
    await writeStateFile(rig, [rec]);

    await restartSettled(rig.r);
    await assertBlocked(rig, rec, EventProjectUnmapped, 'project "ghost"');
  } finally {
    await rig.cleanup();
  }
});

test('TestRestartMissingCapsuleBlockedCloseRetries', { timeout: 30_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({ endRetryBaseMs: 10, endRetryMaxMs: 20 }, hub);
  try {
    const wi = 'wi_missing_retry';
    const rec = matrixRecord(rig, wi);
    hub.hold(wi, rec.session_id, 'running');
    hub.end.set(wi, new Error('aihub unreachable (scripted)'));
    await writeStateFile(rig, [rec]);

    await restartSettled(rig.r);
    const recs = await loadRecords(rig.r);
    assert.ok(
      recs.length === 1 && recs[0]!.state === StateEndPending && recs[0]!.session_id === rec.session_id &&
        (recs[0]!.end_note ?? '').includes('capsule missing at'),
      `durable record must be end_pending with the secret and the reason, got ${JSON.stringify(recs)}`,
    );
    hub.end.delete(wi);
    await waitFor(() => jobOf(rig.r, wi) === null, 5_000, 'the retry to land the blocked close');
    assert.equal(hub.lastEnd()?.status, 'blocked', 'retry must send blocked');
    const deadline = Date.now() + 5_000;
    while ((await loadRecords(rig.r)).length !== 0) {
      assert.ok(Date.now() < deadline, 'state.json to drop the record');
      await new Promise((r) => setTimeout(r, 5));
    }
  } finally {
    await rig.cleanup();
  }
});

test('TestRestartResumeMissingCapsuleTypedError', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const wi = 'wi_missing_resume';
    const rec = matrixRecord(rig, wi);
    rig.r.jobs.set(wi, jobFromRecord(rec));

    let err: Error | null = null;
    await underLock(rig.r, wi, async () => {
      err = await requireMidflightCapsule(rig.r, rec.work_item_id, rec.project, rec.capsule_dir);
    });
    assert.ok(err !== null && (err as Error) instanceof MissingCapsuleError, `want MissingCapsuleError, got ${String(err)}`);
    assert.equal((err as MissingCapsuleError).dir, testCapsuleDir(rig, wi), 'typed error dir');
    await assertNothingMaterialized(rig, wi);
  } finally {
    await rig.cleanup();
  }
});

test('TestRecoverCoreMissingCapsuleBoundedFail', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const j = await seedJob(rig, 'wi_missing_recover');
    await rm(j.capsuleDir, { recursive: true, force: true });

    await recoverOp(rig.r, j, 'daemon_restart', 'daemon restart (crash mid-run)');

    const msg = await recvRT(rig.toOB);
    assert.deepEqual([msg.kind, msg.reason], [RTFinished, FinishBlocked], 'expected RTFinished(blocked)');
    assert.ok((msg.detail ?? '').includes(j.wi) && (msg.detail ?? '').includes(j.capsuleDir), `blocked detail must name the WI and the missing path, got ${msg.detail}`);
    const tapped = rig.events.filter((e) => e.kind === 'missing_midflight_capsule');
    assert.equal(tapped.length, 1, 'expected exactly one missing_midflight_capsule event');
    assert.equal(rig.hub.status.get(j.wi), 'blocked', 'hub status (the surfaced verdict)');
    await assertNothingMaterialized(rig, j.wi);
  } finally {
    await rig.cleanup();
  }
});

test('TestRestartBlocksOnlyBadWI', { timeout: 30_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const bad = matrixRecord(rig, 'wi_bad');
    const good = matrixRecord(rig, 'wi_good');
    rig.hub.hold(bad.work_item_id, bad.session_id, 'running');
    rig.hub.hold(good.work_item_id, good.session_id, 'running');
    await mkdir(good.capsule_dir, { recursive: true });
    await writeStateFile(rig, [bad, good]);

    await restartSettled(rig.r);
    assert.equal(rig.engine.starts.length, 1, 'exactly the good WI recovers (1 derivation)');
    const kinds: string[] = [];
    for (let i = 0; i < 2; i++) {
      const msg = await recvRT(rig.toOB);
      kinds.push(`${msg.kind}:${msg.work_item}`);
    }
    for (const w of [`${RTRecovered}:${good.work_item_id}`, `${RTFinished}:${bad.work_item_id}`]) {
      assert.ok(kinds.includes(w), `expected RT message ${w}, got ${kinds.join(' ')}`);
    }
    assert.equal(rig.hub.status.get(bad.work_item_id), 'blocked', 'only the bad WI is blocked (bad)');
    assert.equal(rig.hub.status.get(good.work_item_id), 'running', 'only the bad WI is blocked (good)');
    assert.equal(jobOf(rig.r, bad.work_item_id), null, 'the bad job must be released');
    assert.ok(jobOf(rig.r, good.work_item_id) !== null, 'the good job must be live');
  } finally {
    await rig.cleanup();
  }
});
