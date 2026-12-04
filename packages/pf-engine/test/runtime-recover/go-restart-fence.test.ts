// go-restart-fence.test.ts — Go runtime tests of the restart's per-work-item session fence (polyforge#286 dev.29
// D1e; Go: internal/polyforge/runtime/restart_fence_test.go): a work item ended or taken over at the hub while the
// station was down is never relaunched, pushed under the dead session or sent a SessionEnd. Go counts pushes with a
// pre-receive hook on a real bare remote and refuses one with an HTTP 401 git face; here the capsule's git is the
// scene fake — its commit/push/WIP logs count the pushes, and the refused push is a commitPush answering git's 401.

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { FinishPaused, FinishWrapped, sessionPathFor } from '@polyforge/pf-engine/runtime/core';
import { recoverSeams, restart } from '@polyforge/pf-engine/runtime/recover';
import {
  StateEndPending, StatePaused, StateRecovering, StateSealing, jobOf, loadState, type jobRecord,
} from '@polyforge/pf-engine/runtime/state';
import { FakeHub, fakeSession, newTestRuntime, recordOf, settleOps, waitFor, writeStateFile, type Rig } from './helpers.ts';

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

test('TestRestartNeverActsOnAMismatchedSession', { timeout: 120_000 }, async (t) => {
  const recordShapes: Array<{ name: string; edit: (rec: jobRecord) => void }> = [
    { name: 'running', edit: () => {} },
    { name: 'recovering', edit: (rec) => { rec.state = StateRecovering; } },
    { name: 'sealing', edit: (rec) => { rec.state = StateSealing; rec.stop_reason = FinishWrapped; } },
    { name: 'end_pending', edit: (rec) => { rec.state = StateEndPending; rec.end_note = 'bounded fail'; } },
    { name: 'paused-pending-close', edit: (rec) => { rec.state = StatePaused; rec.stop_reason = FinishWrapped; rec.clean_pause = true; } },
    { name: 'paused-pending-pause', edit: (rec) => { rec.state = StatePaused; rec.stop_reason = FinishPaused; rec.clean_pause = true; } },
  ];
  const hubs: Array<{ name: string; set: (h: FakeHub, wi: string) => void }> = [
    { name: 'ended', set: (h, wi) => h.forceEnd(wi) },
    { name: 'taken-over', set: (h, wi) => h.hold(wi, fakeSession('another-daemon:' + wi), 'running') },
    { name: 'wrapped', set: (h, wi) => h.hold(wi, '', 'wrapped') },
  ];
  for (const rc of recordShapes) {
    for (const hc of hubs) {
      await t.test(`${rc.name}/${hc.name}`, { timeout: 20_000 }, async () => {
        const hub = new FakeHub();
        const rig = await newTestRuntime({ endRetryBaseMs: 10, endRetryMaxMs: 20 }, hub);
        try {
          const wi = 'wi_fence';
          const rec = matrixRecord(rig, wi);
          rc.edit(rec);
          // a dirty capsule: a recovery or a close would push it
          await mkdir(rec.capsule_dir, { recursive: true });
          await writeFile(join(rec.capsule_dir, 'late.txt'), 'late work\n');
          await writeStateFile(rig, [rec]);
          hc.set(hub, wi);
          await restartSettled(rig);
          await waitFor(() => jobOf(rig.r, wi) === null, 5_000, 'the mismatched record to be settled');
          await settleOps(rig.r, 10_000);
          assert.equal(rig.engine.starts.length, 0, '(a) the restart relaunched an agent for a session the hub no longer holds');
          assert.deepEqual(
            [rig.scene.commits.length, rig.scene.pushes.length, rig.scene.wipSaves.length], [0, 0, 0],
            '(b) the restart pushed under a session the hub no longer holds',
          );
          assert.equal(hub.endCount(), 0, '(c) the restart sent a SessionEnd for a session the hub no longer holds');
          assert.deepEqual(await records(rig), [], 'the mismatched record must be dropped');
        } finally {
          await rig.cleanup();
        }
      });
    }
  }
});

test('TestRefusedPushStopsTheWorkItem', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_refused';
    const rec = matrixRecord(rig, wi);
    await mkdir(rec.capsule_dir, { recursive: true });
    // the git face refuses the recovery's commit-dirty push: the work item was taken over meanwhile
    recoverSeams.commitPush = async (_signal, o, message) => {
      rig.scene.commits.push({ wi: o.workItemID, message });
      hub.hold(wi, fakeSession('another-daemon:' + wi), 'running');
      const err = new Error(`fatal: unable to access 'http://127.0.0.1/${wi}.git/': The requested URL returned error: 401`);
      return { sha: rig.scene.head, pushed: false, timings: { commitMs: 0, pushMs: 0 }, err };
    };
    await writeStateFile(rig, [rec]);
    hub.hold(wi, rec.session_id, 'running');
    await restartSettled(rig);
    await waitFor(() => jobOf(rig.r, wi) === null, 5_000, 'the refused work item to be released');
    await settleOps(rig.r, 10_000);
    assert.equal(rig.engine.starts.length, 0, 'the recovery relaunched an agent after the hub refused the session\'s push');
    assert.equal(hub.endCount(), 0, 'the recovery sent a SessionEnd for a session the hub no longer holds');
    assert.deepEqual(await records(rig), [], 'the released record must be dropped');
    const kinds = rig.events.map((e) => e.kind);
    assert.ok(kinds.includes('session_released'), `events ${kinds.join(' ')}, want session_released`);
  } finally {
    await rig.cleanup();
  }
});
