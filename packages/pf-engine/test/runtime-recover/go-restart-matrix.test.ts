// go-restart-matrix.test.ts — Go runtime tests of the station-start reconciliation (restart.go Restart/reconcile/
// reconcileRecord), ported by name (polyforge#286 dev.29 D1e; Go: internal/polyforge/runtime/restart_test.go,
// restart_b2_repro_test.go). The Go rig's agent is a real `sleep` child whose death the tests wait for; here the
// crashed station's tree is the reap seam's business (recoverSeams.reapOrphans, faked by the rig — Go's waitDead
// reads as "the restart reaped the work item"), and the capsule's git is the scene fake. The one test about the reap
// itself (TestRestartBlockedReapsJournaledOrphansOnly) runs the real reap against its own process tree.

import assert from 'node:assert/strict';
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { ERROR_CODES, type protocol } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import { FinishBlocked, FinishWrapped, RTFinished, dropJob, sessionPathFor } from '@polyforge/pf-engine/runtime/core';
import { RTRecovered, recoverSeams, restart } from '@polyforge/pf-engine/runtime/recover';
import {
  StateEndPending, StatePaused, StateRunning, StateSealing, jobInfo, jobOf, loadState, type jobRecord,
} from '@polyforge/pf-engine/runtime/state';
import { alive, owning, runMarker, startTree, until } from './procrig.ts';
import {
  FakeHub, fakeSession, newTestRuntime, recordOf, seedJob, settleOps, sleep, testCapsuleDir, waitFor, within,
  writeStateFile, type Rig,
} from './helpers.ts';

/** The real crash-orphan reap (D1b), captured before any rig swaps it for the fake. */
const realReapOrphans = recoverSeams.reapOrphans;

const errLookupBoom = new Error('aihub unreachable (scripted)');

/** restartSettled (testhelpers_test.go:1055): Restart, then every actor it started settled. */
async function restartSettled(rig: Rig): Promise<void> {
  await restart(rig.r, new AbortController().signal);
  await settleOps(rig.r, 20_000);
}

/** matrixRecord (restart_test.go:22): a RUNNING record of wi as a crashed station left it (agent pid 0: see header). */
function matrixRecord(rig: Rig, wi: string, init: Partial<jobRecord> = {}): jobRecord {
  const rec = recordOf(rig, wi, init);
  return { ...rec, transcript: sessionPathFor(rec.capsule_dir, rec.session_fingerprint), ...init };
}

async function records(rig: Rig): Promise<jobRecord[]> {
  return ((await loadState(rig.r.statePath)).jobs ?? []).filter((x): x is jobRecord => x !== null);
}

/** writeTranscript (testhelpers_test.go:702). */
async function writeTranscript(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, '{"type":"message_end"}\n');
}

function reaped(rig: Rig, wi: string): boolean {
  return rig.scene.reaps.some((x) => x.wi === wi);
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

function rtOf(msgs: protocol.RTMsg[]): Array<[string, string, string]> {
  return msgs.map((m) => [m.kind, m.work_item, m.reason ?? '']);
}

// restart_test.go

test('TestRestartReconciliationMatrix', { timeout: 60_000 }, async (t) => {
  const verdicts = [
    { status: 'done', name: 'wrapped' },
    { status: 'running', name: 'running' },
    { status: 'parked', name: 'blocked' },
  ];
  for (const v of verdicts) {
    for (const local of [true, false]) {
      const shape = local ? 'present' : 'absent';
      await t.test(`${v.name}-local-${shape}`, { timeout: 20_000 }, async () => {
        const hub = new FakeHub();
        const rig = await newTestRuntime({}, hub);
        try {
          const wi = `wi_mx_${v.name}_${shape}`;
          hub.status.set(wi, v.status);
          let sess = '';
          if (local) {
            const rec = matrixRecord(rig, wi);
            sess = rec.session_id;
            await writeStateFile(rig, [rec]);
            // wrapped/blocked: the session was cleared server-side; running: our session is still the holder
            if (v.status === 'running') {
              hub.hold(wi, sess, 'running');
              // the restart-recovery lane proceeds only with the capsule present at the active base (#103)
              await mkdir(rec.capsule_dir, { recursive: true });
            }
          }
          await restartSettled(rig);
          const rt = rig.toOB.drain();
          if (v.status === 'done') {
            // 不复活: residue collected, record dropped, nothing revived
            if (local) {
              assert.ok(reaped(rig, wi), 'the crashed tree is reaped');
              assert.deepEqual(await records(rig), [], 'record must be dropped');
            }
            assert.equal(rig.engine.starts.length, 0, 'wrapped must never revive');
            // a dropped record announces the hub's state (observe's job_finished feeds the decision feed)
            assert.deepEqual(rtOf(rt), local ? [[RTFinished, wi, 'wrapped']] : []);
          } else if (v.status === 'parked') {
            // M2: nothing revived; crash orphans reaped and the record dropped so a re-claim is not refused
            if (local) {
              assert.ok(reaped(rig, wi), 'the crashed tree is reaped');
              assert.deepEqual(await records(rig), [], 'blocked record must be dropped');
              assert.equal(jobOf(rig.r, wi), null, 'blocked job must not stay in the job table');
            }
            assert.equal(rig.engine.starts.length, 0, 'blocked must not spawn');
            assert.deepEqual(rtOf(rt), local ? [[RTFinished, wi, 'blocked']] : []);
          } else if (local) {
            // 杀旧 + Recover: old tree reaped, one fresh derivation, Observe hears RTRecovered, bookkeeping updated
            assert.ok(reaped(rig, wi), 'the crashed tree is reaped');
            assert.equal(rig.engine.starts.length, 1, 'expected exactly one recovery derivation');
            const msg = rt[0];
            assert.equal(msg?.kind, RTRecovered);
            assert.equal(msg?.work_item, wi);
            assert.equal(msg?.session_id, sess, 'RTRecovered must carry the session secret in-process');
            const recs = await records(rig);
            // Go: the record carries the NEW agent pid; the fake handle is pid-less (the bridge shape), so the new
            // derivation's identity is its start stamp and spawn ordinal
            assert.equal(recs.length, 1);
            assert.equal(recs[0]?.agent_started_at, rig.engine.handles[0]?.startedAt(), 'record must carry the new agent');
            assert.equal(recs[0]?.spawn_n, 2);
            assert.notEqual(jobOf(rig.r, wi), null, 'recovered job must be live');
          } else {
            assert.equal(rig.engine.starts.length, 0, 'absent local state must not spawn');
            assert.deepEqual(rt, []);
          }
        } finally {
          await rig.cleanup();
        }
      });
    }
  }
});

test('TestRestartAttachResumesPausedSession', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_attach';
    const rec = matrixRecord(rig, wi);
    hub.hold(wi, rec.session_id, 'paused'); // cleanPause stays false
    await writeStateFile(rig, [rec]);
    // the local capsule scene exists with a readable transcript: the attach-resume continues it
    await mkdir(rec.capsule_dir, { recursive: true });
    await writeTranscript(rec.transcript);
    await restartSettled(rig);
    assert.equal(hub.attaches.length, 1, 'the paused record must attach exactly once');
    assert.equal(hub.attaches[0]?.session_id, rec.session_id, "attach must present the record's session");
    assert.ok(reaped(rig, wi), "the shutdown's leftover tree is collected");
    assert.equal(rig.engine.starts.length, 1, 'expected exactly one engine derivation');
    // polyforge#106: the attach resume derives a fresh driver process (no --session transcript argv)
    assert.equal((rig.engine.starts[0] as Record<string, unknown>)['transcriptPath'], undefined);
    const msg = rig.toOB.drain()[0];
    assert.deepEqual([msg?.kind, msg?.work_item], [RTRecovered, wi], 'expected RTRecovered after attach');
    assert.equal(hub.status.get(wi), 'running', 'attach must have flipped the hub status to running');
  } finally {
    await rig.cleanup();
  }
});

test('TestRestartCleanPauseNotAutoResumed', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_cleanpause';
    const rec = matrixRecord(rig, wi, { state: StatePaused, clean_pause: true }); // the pause close retains this shape
    hub.hold(wi, rec.session_id, 'paused');
    hub.cleanPause.set(wi, true);
    await mkdir(rec.capsule_dir, { recursive: true });
    await writeStateFile(rig, [rec]);
    await restartSettled(rig);
    assert.equal(hub.attaches.length, 0, 'a clean pause must never attach');
    assert.equal(rig.engine.starts.length, 0, 'a clean pause must never auto-resume');
    assert.deepEqual(rig.toOB.drain(), []);
    // Finding 2: the record is KEPT (the secret survives locally for the later attach), its state Paused
    const recs = await records(rig);
    assert.equal(recs.length, 1);
    assert.equal(recs[0]?.work_item_id, wi, 'the cleanly-paused record must be retained');
    assert.equal(recs[0]?.state, StatePaused, 'the retained record must be in the paused state');
    assert.equal(recs[0]?.session_id, rec.session_id, 'the retained record must carry the session secret');
    assert.ok(await exists(testCapsuleDir(rig, wi)), 'the capsule scene must stay on disk');
  } finally {
    await rig.cleanup();
  }
});

test('TestRestartAttachesRetainedPausedRecord', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_attachretained';
    const rec = matrixRecord(rig, wi, { state: StatePaused, clean_pause: true }); // the pause close killed the tree
    hub.hold(wi, rec.session_id, 'paused'); // clean_pause cleared by `pf resume`
    await writeStateFile(rig, [rec]);
    await mkdir(rec.capsule_dir, { recursive: true });
    await writeTranscript(rec.transcript);
    await restartSettled(rig);
    assert.equal(hub.attaches.length, 1, 'the retained paused record must attach exactly once');
    assert.equal(hub.attaches[0]?.session_id, rec.session_id, "attach must present the record's session");
    assert.equal(rig.engine.starts.length, 1, 'the attach must derive exactly one fresh engine derivation');
    const msg = rig.toOB.drain()[0];
    assert.deepEqual([msg?.kind, msg?.work_item], [RTRecovered, wi], 'expected RTRecovered after the retained-pause attach');
    assert.equal(hub.status.get(wi), 'running', 'attach must have flipped the hub status to running');
    assert.notEqual(jobOf(rig.r, wi), null, 'the resumed job must be live');
  } finally {
    await rig.cleanup();
  }
});

test('TestRestartReleasesForeignHolder', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_foreign';
    const rec = matrixRecord(rig, wi);
    // a force-end + re-claim happened while we were down: another session holds it
    hub.hold(wi, fakeSession(wi + '-other'), 'running');
    const capDir = testCapsuleDir(rig, wi);
    await mkdir(capDir, { recursive: true });
    await writeStateFile(rig, [rec]);
    await restartSettled(rig);
    assert.ok(reaped(rig, wi), 'the zombie tree is collected');
    assert.deepEqual(await records(rig), [], 'the released record must be dropped');
    // NO hub transition: no end, no attach, no claim
    assert.deepEqual([hub.endCount(), hub.attaches.length, hub.claimCount()], [0, 0, 0], 'release must make no hub transition');
    // the capsule is quarantined under the contract's sibling naming
    const ents = await readdir(join(rig.ws, 'capsules'));
    assert.ok(!ents.includes(wi), 'the capsule must not remain at its live path');
    assert.ok(ents.some((e) => e.startsWith(wi + '.quarantined.')), `no ${wi}.quarantined.<ts> sibling found: ${ents.join(' ')}`);
    assert.deepEqual(rig.events.map((e) => e.kind), ['session_released'], 'the release must leave a durable event');
    assert.equal(rig.engine.starts.length, 0, 'a released WI must never be revived locally');
    assert.deepEqual(rig.toOB.drain(), []);
  } finally {
    await rig.cleanup();
  }
});

test('TestRestartFinishesInterruptedSeal', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_sealrestart';
    // a job the previous daemon left mid-seal after the push landed but before session-end
    const j = await seedJob(rig, wi);
    const rec = matrixRecord(rig, wi, {
      state: StateSealing, stop_reason: FinishWrapped, capsule_dir: j.capsuleDir, git_dir: j.git.gitDir,
      remote_url: j.git.remoteURL, transcript: j.transcript,
    });
    hub.hold(wi, rec.session_id, 'running');
    await writeStateFile(rig, [rec]);
    dropJob(rig.r, j); // drop the in-memory seed so Restart owns the job
    await restartSettled(rig);
    assert.ok(reaped(rig, wi));
    const msg = rig.toOB.drain()[0];
    assert.deepEqual([msg?.kind, msg?.reason], [RTFinished, FinishWrapped], 'interrupted seal must finish wrapped');
    assert.equal(hub.endCount(), 2);
    assert.equal(hub.lastEnd()?.status, 'done', 'session-end must complete');
    assert.deepEqual(await records(rig), [], 'finished seal must drop the record');
    assert.equal(rig.engine.starts.length, 0, 'finishing a seal must not revive the agent');
  } finally {
    await rig.cleanup();
  }
});

test('a seal killed between its wrapping and its done ends done at the restart', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_sealwrapping';
    const j = await seedJob(rig, wi);
    const rec = matrixRecord(rig, wi, {
      state: StateSealing, stop_reason: FinishWrapped, capsule_dir: j.capsuleDir, git_dir: j.git.gitDir,
      remote_url: j.git.remoteURL, transcript: j.transcript,
    });
    // the first of the done close's two session ends landed: the hub holds the session in wrapping
    hub.hold(wi, rec.session_id, 'wrapping');
    await writeStateFile(rig, [rec]);
    dropJob(rig.r, j);
    await restartSettled(rig);
    const msg = rig.toOB.drain()[0];
    assert.deepEqual([msg?.kind, msg?.reason], [RTFinished, FinishWrapped], 'the interrupted seal finishes wrapped');
    assert.deepEqual(hub.ends.map((e) => e.status), ['wrapping', 'done'], 'wrapping repeated (the same verdict), then done');
    assert.deepEqual(await records(rig), [], 'the finished seal drops the record');
    assert.equal(rig.engine.starts.length, 0, 'finishing a seal never revives the agent');
  } finally {
    await rig.cleanup();
  }
});

test('TestRestartVerifyOutageKeepsRecordAndResumes', { timeout: 20_000 }, async () => {
  // partial: Go's capsule is a real git worktree whose unpushed local commit must survive (cat-file) and whose bare
  // remote must not move; the scene fake has no git — "nothing pushed" is the fake's push/commit log, "never
  // quarantined, never re-cloned" its quarantine and prepare logs
  const hub = new FakeHub();
  const rig = await newTestRuntime({ endRetryBaseMs: 10, endRetryMaxMs: 20 }, hub);
  try {
    const wi = 'wi_verify_outage';
    const rec = matrixRecord(rig, wi);
    hub.hold(wi, rec.session_id, 'running');
    hub.lookupErr.set(wi, errLookupBoom);
    await mkdir(rec.capsule_dir, { recursive: true });
    await writeStateFile(rig, [rec]);
    await within(restartSettled(rig), 5_000, 'Restart against an unreachable aihub');
    assert.ok(reaped(rig, wi), 'the crash orphans are reaped whatever the hub answers');
    await sleep(80); // several retry rounds against the dead hub
    const ji = jobInfo(rig.r, wi);
    assert.ok(ji !== null && ji.state === StateRunning && ji.agent === null, 'the unverified record is kept, no agent');
    const recs = await records(rig);
    assert.equal(recs.length, 1);
    assert.equal(recs[0]?.session_id, rec.session_id, 'the record (the only copy of the secret) must be kept');
    assert.equal(rig.engine.starts.length, 0, 'an unreachable hub must decide nothing: no spawn');
    assert.equal(hub.endCount(), 0, 'an unreachable hub must decide nothing: no end');
    assert.deepEqual([rig.scene.commits.length, rig.scene.pushes.length], [0, 0], 'an unreachable hub must decide nothing: no push');
    assert.deepEqual(rig.toOB.drain(), []);

    // aihub answers: the verify matches and the WI resumes
    hub.lookupErr.delete(wi);
    await waitFor(() => {
      const x = jobInfo(rig.r, wi);
      return x !== null && x.state === StateRunning && x.agent !== null;
    }, 5_000, 'the verify to resume the work item');
    assert.equal(hub.endCount(), 0, 'the resume must not close the session');
    const after = jobInfo(rig.r, wi);
    assert.equal(after?.capsuleDir, rec.capsule_dir, 'the WI must resume in its own capsule');
    assert.equal(after?.sessionID, rec.session_id, 'the WI must resume under its own session');
    assert.deepEqual(rig.scene.quarantined, [], 'the capsule must not be quarantined');
    assert.deepEqual(rig.scene.prepared, [], 'the capsule must not be re-cloned');
    const seen: protocol.RTMsg[] = [];
    await waitFor(() => (seen.push(...rig.toOB.drain()), seen.length > 0), 5_000, 'RTRecovered');
    const m = seen[0];
    assert.deepEqual([m?.kind, m?.work_item], [RTRecovered, wi], 'observe must be handed the resumed job (RTRecovered)');
  } finally {
    await rig.cleanup();
  }
});

test('TestRestartVerifyRefusedParksBlocked', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_verify_refused';
    hub.lookupErr.set(wi, new PfError(ERROR_CODES.ErrCoreForbidden, 'not your work item'));
    await writeStateFile(rig, [matrixRecord(rig, wi)]);
    await restartSettled(rig);
    assert.ok(reaped(rig, wi));
    assert.equal(rig.engine.starts.length, 0, 'a refused verify must not spawn');
    const recs = await records(rig);
    assert.equal(recs.length, 1);
    assert.equal(recs[0]?.state, StateEndPending, 'the refused-verify record must be blocked (end_pending at the refusing hub)');
    assert.match(recs[0]?.end_note ?? '', /refused/, 'naming the refusal');
    const msg = rig.toOB.drain()[0];
    assert.deepEqual([msg?.kind, msg?.reason], [RTFinished, FinishBlocked], 'expected RTFinished(blocked)');
  } finally {
    await rig.cleanup();
  }
});

test('TestRestartBlockedReapsJournaledOrphansOnly', { timeout: 30_000 }, () => owning(async (o) => {
  // the real reap (D1b) against this test's own trees: the WI and the bystander carry markers unique to the run
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  recoverSeams.reapOrphans = realReapOrphans;
  try {
    const wi = runMarker('wi_blk_reap');
    const other = runMarker('wi_other');
    o.marker(wi);
    o.marker(other, 'm-test');
    hub.status.set(wi, 'parked');
    const { pid, startedAt } = await startTree(o, wi);
    const bystander = o.start('sleep', ['300'], { env: { ...process.env, PF_WI_ID: other, PF_DAEMON_ID: 'm-test' } }).pid!;
    const rec = matrixRecord(rig, wi);
    await mkdir(join(rec.capsule_dir, 'runtime-state'), { recursive: true });
    await writeFile(join(rec.capsule_dir, 'runtime-state', 'spawn-journal.jsonl'), JSON.stringify({ pid, started_at: startedAt, spawn_n: 1 }) + '\n');
    await writeStateFile(rig, [rec]);
    await restartSettled(rig);
    assert.ok(await until(async () => !(await alive(pid))), `the journaled orphan ${pid} survived`);
    assert.ok(await alive(bystander), 'a different WI\'s process must survive');
    assert.deepEqual(await records(rig), [], 'blocked record must be dropped');
    assert.equal(rig.engine.starts.length, 0, 'blocked must not spawn');
    // the dropped record announces the hub's blocked
    assert.deepEqual(rtOf(rig.toOB.drain()), [[RTFinished, wi, 'blocked']]);
  } finally {
    await rig.cleanup();
  }
}));

// restart_b2_repro_test.go

test('TestRestartSealingWithoutRecordedReasonFinishesBlocked', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_sealnoreason';
    // a job the previous daemon left mid-seal, crashed before ANY terminal reason was persisted
    const j = await seedJob(rig, wi);
    const rec = matrixRecord(rig, wi, {
      state: StateSealing, stop_reason: '', capsule_dir: j.capsuleDir, git_dir: j.git.gitDir,
      remote_url: j.git.remoteURL, transcript: j.transcript,
    });
    hub.hold(wi, rec.session_id, 'running');
    await writeStateFile(rig, [rec]);
    dropJob(rig.r, j); // drop the in-memory seed so Restart owns the job
    await restartSettled(rig);
    assert.ok(reaped(rig, wi));
    const msg = rig.toOB.drain()[0];
    assert.deepEqual([msg?.kind, msg?.reason], [RTFinished, FinishBlocked],
      'REPORTED FAILURE (B2): the interrupted seal with NO recorded reason must finish blocked (the human decides)');
    assert.equal(hub.endCount(), 1);
    assert.equal(hub.lastEnd()?.status, 'parked', 'REPORTED FAILURE (B2): session-end must carry the blocked verdict');
    const note = hub.lastEnd()?.note ?? '';
    assert.ok(note.includes('seal interrupted by a daemon crash') && note.includes('finished blocked for a human to decide'),
      `the blocked session-end must carry the cause-unknown note, got ${note}`);
    assert.deepEqual(await records(rig), [], 'finished seal must drop the record');
    assert.equal(rig.engine.starts.length, 0, 'finishing a seal must not revive the agent');
  } finally {
    await rig.cleanup();
  }
});
