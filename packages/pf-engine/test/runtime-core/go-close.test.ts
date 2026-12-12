// go-close.test.ts — Go runtime tests of the close side (runtime.go Stop/stopOp/sealNetwork/wrapAttrs, the pause,
// supersede/applyOB, finishClaim's persist), ported by name (polyforge#286 dev.29 D1d; Go:
// internal/polyforge/runtime/runtime_test.go, seal_retry_test.go, c4_wrap_attrs_test.go, w403_wrap_attrs_test.go,
// v15_session_test.go, actor_fence_test.go, close_park_test.go, release_monitor_test.go). Where the Go test reaches
// the code through restart.go/recover.go (D1e), the rig's Lifecycle stands in for that half; the test says so.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AskKindMessage, StepCallsJSONL, appendAsk } from '../../../execution/src/capsule/index.ts';
import { GoRawJSON } from '../../../kernel/src/index.ts';
import { ERROR_CODES, GoTyped, marshal, type api } from '../../../contract/index.ts';
import { asPfError } from '@polyforge/kernel';
import {
  FinishPaused, FinishSuperseded, FinishWrapped, OBNeedsRecovery, OBSuperseded, RTFinished, applyOB, call, close, start,
  stop, stopOp, wrapAttrs,
} from '@polyforge/pf-engine/runtime/core';
import { StatePaused, StateRunning, StateSealing, jobOf, loadClaiming, loadState, persistSeams } from '@polyforge/pf-engine/runtime/state';
import {
  ExecDone, HubWrapAttrs, KindExec, KindResult, OutcomeOK, StatusDone, StatusWaive, VerbHandoff, append as ledgerAppend, type Op,
} from '@polyforge/pf-engine/stepcall';
import { FakeHub, fakeSession, installOldAgent, newTestRuntime, seedJob, settleOps, sleep, waitFor, type Rig } from './helpers.ts';

const errLookupBoom = new Error('aihub unreachable (scripted)');

async function settled(p: Promise<unknown>): Promise<Error | null> {
  try {
    await p;
    return null;
  } catch (err) {
    return err as Error;
  }
}

/** ledgerWrites (c4_wrap_attrs_test.go:25): one dispatch's handoff with its wrap-attrs writes, made when made. */
async function ledgerWrites(dir: string, step: string, spawn: number, made: boolean, ...writes: [string, string][]): Promise<void> {
  const ops: Op[] = writes.map(([name, value], i) => ({ id: step + '.' + String.fromCharCode(97 + i), verb: HubWrapAttrs, name, value: new GoRawJSON(value) }));
  await ledgerAppend(dir, { kind: KindResult, step, spawn, verb: VerbHandoff, outcome: OutcomeOK, handoff: { status: StatusDone }, pending: ops });
  if (!made) return;
  for (const op of ops) await ledgerAppend(dir, { kind: KindExec, step, spawn, op: op.id, outcome: ExecDone });
}

// runtime_test.go

test('TestStopUnknownWorkItem', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    await assert.rejects(stop(rig.r, null, 'wi_none', FinishWrapped), /no active job/);
  } finally {
    await rig.cleanup();
  }
});

test('TestStopHubCloseFailureLeavesSealing', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  hub.lookupErr.set('wi_seal', errLookupBoom);
  const rig = await newTestRuntime({}, hub);
  try {
    const j = await seedJob(rig, 'wi_seal');
    await assert.rejects(stop(rig.r, null, 'wi_seal', FinishWrapped));
    assert.equal(j.state, StateSealing);
    const recs = (await loadState(rig.r.statePath)).jobs ?? [];
    assert.equal(recs.length, 1);
    assert.equal(recs[0]!.state, StateSealing);
    assert.equal(recs[0]!.stop_reason, FinishWrapped);
    assert.deepEqual(rig.toOB.drain(), [], 'no RTFinished: the seal never landed');
  } finally {
    await rig.cleanup();
  }
});

// seal_retry_test.go

test('TestSealSessionEndBlipIsRetriedToDone', { timeout: 20_000 }, async () => {
  // partial: the retry's reconcile of a SEALING record is restart.go's finishSeal (D1e); its stand-in replays
  // stopOp(alreadySealing) as Go's does — the retry scheduling and the replayed close are runtime.go's
  const hub = new FakeHub();
  const rig = await newTestRuntime({ endRetryBaseMs: 10, endRetryMaxMs: 20 }, hub);
  const wi = 'wi_b4retry';
  rig.lc.reconcile = async (id) => {
    const j = jobOf(rig.r, id);
    if (j?.state === StateSealing) await stopOp(rig.r, rig.r.signal, j, j.stopReason, true, j.endNote).catch(() => {});
  };
  try {
    await start(rig.r, null, wi, {});
    hub.end.set(wi, new Error('connection refused'));
    await assert.rejects(stop(rig.r, null, wi, FinishWrapped));
    assert.equal(jobOf(rig.r, wi)?.state, StateSealing);
    hub.end.delete(wi);
    await waitFor(() => jobOf(rig.r, wi) === null, 10_000, 'the retried close');
    await settleOps(rig.r, 5_000); // the close's own persist and RTFinished follow the drop
    assert.equal(hub.lastEnd()?.status, 'done');
    assert.deepEqual((await loadState(rig.r.statePath)).jobs, []);
  } finally {
    await rig.cleanup();
  }
});

// c4_wrap_attrs_test.go

test('TestWrapAttrsCarryTheMadeWrapAttrs', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'd1d-c4-'));
  try {
    const landing = '{"state":"landed","repos":[{"repo":"app","pr":"https://github.com/o/r/pull/7","head":"abc","merge_commit":"m1"}],"merge_commits":{"app":["m1"]}}';
    await ledgerWrites(dir, 'merge', 7, true, ['integration', landing]);
    await ledgerWrites(dir, 'close', 9, true, ['integration_batch', '{"result":"green"}']);
    await ledgerWrites(dir, 'other', 4, false, ['dropped', 'true']);
    await mkdir(join(dir, 'runtime-state'), { recursive: true });
    await writeFile(join(dir, 'runtime-state', 'execution.json'), '{"workflow_status":"completed","integration":{"state":"landed","repos":[],"merge_commits":{"old":["x"]}},"integration_batch":{"result":"red"}}');
    const a = await wrapAttrs(dir);
    const { go } = await import('../../../contract/index.ts');
    const got = marshal(go.map(go.any), a);
    assert.ok(got.includes('"integration":' + landing), got);
    assert.ok(got.includes('"integration_batch":{"result":"green"}'), got);
    assert.ok(!got.includes('"red"') && !got.includes('dropped') && !got.includes('"old"') && !got.includes('waivers'), got);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('TestWrapAttrsWriteTheWaiversVerbatim', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'd1d-c4w-'));
  try {
    const words = '放行：这个 flake 是已知问题 (known), ship it';
    await appendAsk(dir, { at: '2026-11-11T12:00:00Z', step: 'verification', spawn: 5, kind: AskKindMessage, text: words, by: 'alice' });
    await ledgerAppend(dir, {
      at: '2026-11-11T12:05:00Z', kind: KindResult, step: 'verification', round: 2, spawn: 5, verb: VerbHandoff, outcome: OutcomeOK,
      handoff: { status: StatusWaive, per_owner: '2026-11-11T12:00:00Z', reason: 'the owner accepts the known flake' },
    });
    await ledgerWrites(dir, 'publish', 6, true, ['waivers', '["forged"]']);
    const a = await wrapAttrs(dir);
    const typed = a?.['waivers'];
    assert.ok(typed instanceof GoTyped);
    const ws = typed.value as Array<Record<string, unknown>>;
    assert.equal(ws.length, 1);
    assert.deepEqual(
      { ...ws[0] },
      {
        gate: 'verification', round: 2, spawn_n: 5, owner_words: words, owner_by: 'alice',
        owner_message_at: '2026-11-11T12:00:00Z', agent_reason: 'the owner accepts the known flake', waived_at: '2026-11-11T12:05:00Z',
      },
    );
    // a step's own waivers write alone carries nothing
    const dir2 = join(dir, 'two');
    await mkdir(dir2);
    await ledgerWrites(dir2, 'publish', 6, true, ['waivers', '["forged"]']);
    assert.equal(await wrapAttrs(dir2), null);
    // a waiver whose cited words are gone fails closed
    const dir3 = join(dir, 'three');
    await mkdir(dir3);
    await ledgerAppend(dir3, { kind: KindResult, step: 'verification', spawn: 5, verb: VerbHandoff, outcome: OutcomeOK, handoff: { status: StatusWaive, per_owner: '2026-11-11T12:00:00Z' } });
    await assert.rejects(wrapAttrs(dir3));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// w403_wrap_attrs_test.go

for (const tc of [{ name: 'readable', status: 'done' }, { name: 'unreadable', status: 'parked' }]) {
  test(`TestW403UnreadableHandOffBlocksTheWrap/${tc.name}`, { timeout: 20_000 }, async () => {
    // partial: Go reaches the wrapped close through recovery of a completed workflow (recover.go, D1e); here the
    // same sealNetwork runs from Stop(wrapped)
    const rig = await newTestRuntime();
    try {
      const j = await seedJob(rig, 'wi_handoff_' + tc.name);
      await mkdir(join(j.capsuleDir, 'runtime-state'), { recursive: true });
      await writeFile(join(j.capsuleDir, 'runtime-state', 'execution.json'), '{"workflow_status":"completed","steps":{}}');
      if (tc.status === 'done') {
        await ledgerWrites(j.capsuleDir, 'merge', 7, true, ['integration', '{"state":"landed","merge_commits":{"app":["m1"]}}']);
      } else {
        await mkdir(join(j.capsuleDir, StepCallsJSONL), { recursive: true });
      }
      installOldAgent(j);
      await stop(rig.r, null, j.wi, FinishWrapped);
      const msgs = rig.toOB.drain();
      const end = rig.hub.lastEnd()!;
      assert.equal(end.status, tc.status);
      assert.equal(msgs.at(-1)?.kind, RTFinished);
      if (tc.status === 'done') {
        assert.ok(end.attrs?.['integration'] !== undefined, 'the wrap carries the hand-off');
      } else {
        assert.equal(end.attrs ?? null, null);
        assert.ok(end.note?.includes('call ledger') && end.note.includes(StepCallsJSONL), end.note);
        assert.equal(typeof end.head_sha, 'string', 'a blocked close carries the capsule head');
      }
    } finally {
      await rig.cleanup();
    }
  });
}

// v15_session_test.go

async function handleOB(rig: Rig, msg: Parameters<typeof applyOB>[1]): Promise<void> {
  await call(rig.r, null, msg.work_item, () => applyOB(rig.r, msg));
}

test('TestOBSupersededKillsAndQuarantines', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const wi = 'wi_sup';
    const j = await seedJob(rig, wi);
    const old = installOldAgent(j);
    await handleOB(rig, { kind: OBSuperseded, spawn_n: j.spawnN, work_item: wi, reason: '', detail: 'verify mismatch: held by fp abc123' });
    assert.equal(old.done(), true);
    assert.equal(jobOf(rig.r, wi), null);
    assert.deepEqual((await loadState(rig.r.statePath)).jobs, []);
    assert.deepEqual(rig.scene.quarantined, [j.capsuleDir], 'the capsule is moved aside, not kept at its live path');
    assert.deepEqual(rig.events.map((e) => [e.wi, e.kind]), [[wi, 'session_superseded']]);
    assert.equal(rig.events[0]!.body['detail'], 'verify mismatch: held by fp abc123');
    assert.equal(rig.engine.starts.length, 0, 'superseded must not re-derive');
    const msgs = rig.toOB.drain();
    assert.equal(msgs.length, 1);
    assert.deepEqual([msgs[0]!.kind, msgs[0]!.reason, msgs[0]!.work_item], [RTFinished, FinishSuperseded, wi]);
  } finally {
    await rig.cleanup();
  }
});

test('TestOBSupersededBypassesSpawnFence', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const wi = 'wi_supfence';
    const j = await seedJob(rig, wi);
    const old = installOldAgent(j);
    j.spawnN = 2;
    await handleOB(rig, { kind: OBSuperseded, spawn_n: 1, work_item: wi, reason: '', detail: 'verify mismatch: held by fp abc123' });
    assert.equal(old.done(), true);
    assert.equal(jobOf(rig.r, wi), null, 'the superseded job leaves despite the counter mismatch');
    const msgs = rig.toOB.drain();
    assert.deepEqual([msgs[0]!.kind, msgs[0]!.reason], [RTFinished, FinishSuperseded]);
  } finally {
    await rig.cleanup();
  }
});

test('TestPauseCloseRetainsRecord', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const wi = 'wi_pauseclose';
  const sess = fakeSession(wi);
  hub.hold(wi, sess, 'running');
  const rig = await newTestRuntime({}, hub);
  try {
    const j = await seedJob(rig, wi);
    const old = installOldAgent(j);
    await stop(rig.r, null, wi, FinishPaused);
    assert.equal(old.done(), true);
    assert.equal(jobOf(rig.r, wi), j, 'the paused job stays in the live set');
    assert.equal(j.state, StatePaused);
    const recs = (await loadState(rig.r.statePath)).jobs ?? [];
    assert.equal(recs.length, 1);
    assert.equal(recs[0]!.state, StatePaused);
    assert.equal(recs[0]!.clean_pause, true);
    assert.equal(recs[0]!.session_id, sess);
    assert.equal(hub.endCount(), 1);
    const end = hub.lastEnd()!;
    assert.deepEqual([end.status, end.clean_pause, end.session_id], ['paused', true, sess]);
    assert.equal(hub.status.get(wi), 'paused');
    const msgs = rig.toOB.drain();
    assert.equal(msgs.length, 1);
    assert.deepEqual([msgs[0]!.kind, msgs[0]!.reason, msgs[0]!.work_item], [RTFinished, FinishPaused, wi]);
    assert.deepEqual(rig.scene.sealed, [], 'the paused scene is not sealed read-only');
    assert.ok(rig.revoked.includes(wi), "the paused work item's tokens are revoked");
  } finally {
    await rig.cleanup();
  }
});

test('TestOBSupersededFingerprintFence', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const wi = 'wi_new1';
    const j = await seedJob(rig, wi);
    const old = installOldAgent(j);
    await handleOB(rig, { kind: OBSuperseded, spawn_n: j.spawnN, work_item: wi, reason: '', session_fp: 'deadbeefdeadbeef', detail: 'verify mismatch: held by fp someone-else' });
    assert.equal(jobOf(rig.r, wi), j, "a foreign session's supersession verdict must not kill the successor job");
    assert.equal(old.alive(), true);
    assert.deepEqual(rig.toOB.drain(), []);
  } finally {
    await rig.cleanup();
  }
});

// actor_fence_test.go

for (const reason of [FinishWrapped, FinishPaused]) {
  test(`TestCloseOfAnUnverifiedRecordVerifiesFirst/${reason}`, { timeout: 20_000 }, async () => {
    // partial: the restored (unverified) record is seeded directly (Restart is D1e's) and the fence's not-ours
    // settlement is the rig's stand-in of restart.go's notOurs; what is runtime.go's — Stop verifies before any
    // push or SessionEnd — is asserted in full
    const hub = new FakeHub();
    const wi = 'wi_unverified';
    const rig = await newTestRuntime({ endRetryBaseMs: 3_600_000 }, hub);
    try {
      const j = await seedJob(rig, wi);
      j.verified = false;
      hub.hold(wi, j.sessionID, 'running');
      hub.lookupErr.set(wi, errLookupBoom);
      const e1 = await settled(stop(rig.r, null, wi, reason));
      assert.equal(asPfError(e1)?.code, ERROR_CODES.ErrDaemonHubUnavailable, `${e1}`);
      hub.lookupErr.delete(wi);
      hub.hold(wi, fakeSession('another-daemon:' + wi), 'running');
      const e2 = await settled(stop(rig.r, null, wi, reason));
      assert.equal(asPfError(e2)?.code, ERROR_CODES.ErrDaemonConflict, `${e2}`);
      assert.equal(jobOf(rig.r, wi), null, 'the record is released');
      assert.deepEqual(rig.scene.commits, [], 'no push under a session that was never verified');
      assert.equal(hub.endCount(), 0);
    } finally {
      await rig.cleanup();
    }
  });
}

test('TestClaimKeepsJournalWhenStatePersistFails', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  const orig = persistSeams.writeState;
  persistSeams.writeState = async () => {
    throw new Error('disk full (scripted)');
  };
  try {
    const wi = 'wi_persist_fails';
    rig.hub.status.set(wi, 'queued');
    await start(rig.r, null, wi, {});
    const e = (await loadClaiming(rig.r)).get(wi);
    assert.ok(e);
    assert.equal(e.session_id, jobOf(rig.r, wi)?.sessionID, 'the journal keeps the running session\'s secret');
  } finally {
    persistSeams.writeState = orig;
    await rig.cleanup();
  }
});

test('TestNothingRecoversAfterTheShutdown', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const wi = 'wi_after_close';
    const j = await seedJob(rig, wi);
    installOldAgent(j);
    close(rig.r);
    // Go's handleOB runs applyOB directly; after the shutdown the queue takes nothing, so call it as Go's does
    await applyOB(rig.r, { kind: OBNeedsRecovery, spawn_n: j.spawnN, work_item: wi, reason: 'agent_died' });
    assert.deepEqual(rig.lc.calls.filter((c) => c.startsWith('recover')), []);
    assert.equal(rig.engine.starts.length, 0);
    assert.equal(j.state, StateRunning);
    assert.equal(rig.hub.endCount(), 0);
  } finally {
    await rig.cleanup();
  }
});

// close_park_test.go

test('TestStopParksOnLiveRunThenSeals', { timeout: 20_000 }, async () => {
  // partial: parkClose and its waiter are recover.go's (D1e; the rig's stand-in is Go-shaped); the close that
  // parks, its persisted state, the refused repeat and the replayed close are runtime.go's
  const rig = await newTestRuntime();
  try {
    const j = await seedJob(rig, 'wi_close_park_wrap');
    const old = installOldAgent(j);
    old.outlive = true;
    const e1 = await settled(stop(rig.r, null, j.wi, FinishWrapped));
    assert.equal(asPfError(e1)?.code, ERROR_CODES.ErrDaemonConflict);
    assert.match(asPfError(e1)!.detail, /parked/);
    assert.equal(j.state, StateSealing);
    const recs = (await loadState(rig.r.statePath)).jobs ?? [];
    assert.deepEqual(recs.map((r) => [r!.state, r!.stop_reason]), [[StateSealing, FinishWrapped]]);
    const parked = rig.events.filter((e) => e.kind === 'close_parked');
    assert.equal(parked.length, 1);
    assert.equal(parked[0]!.body['reason'], FinishWrapped);
    const e2 = await settled(stop(rig.r, null, j.wi, 'failed'));
    assert.match(asPfError(e2)?.detail ?? '', /parked/, 'a repeated close answers the park');
    await sleep(40);
    assert.deepEqual(rig.scene.commits, [], 'nothing writes the capsule next to the live Run');
    old.finish();
    await waitFor(() => jobOf(rig.r, j.wi) === null, 10_000, 'the parked close to finish after the Run exited');
    await settleOps(rig.r, 5_000);
    assert.equal(rig.hub.endCount(), 2);
    assert.equal(rig.hub.lastEnd()?.status, 'done');
    assert.deepEqual(rig.scene.commits, [{ wi: j.wi, message: 'seal: wrapped' }]);
    assert.equal(rig.toOB.drain().at(-1)?.reason, FinishWrapped);
  } finally {
    await rig.cleanup();
  }
});

test('TestPauseParksOnLiveRunThenPauses', { timeout: 20_000 }, async () => {
  // partial: as above; the refused ResumePaused of the parked pause is restart.go's (D1e) and left out
  const rig = await newTestRuntime();
  try {
    const j = await seedJob(rig, 'wi_close_park_pause');
    const old = installOldAgent(j);
    old.outlive = true;
    const e1 = await settled(stop(rig.r, null, j.wi, FinishPaused));
    assert.equal(asPfError(e1)?.code, ERROR_CODES.ErrDaemonConflict);
    assert.equal(j.state, StatePaused);
    await sleep(40);
    assert.deepEqual(rig.scene.commits, []);
    old.finish();
    await waitFor(() => rig.hub.endCount() === 1, 10_000, 'the parked pause to finish');
    await waitFor(() => rig.r.boxes.size === 0, 5_000, 'idle');
    assert.equal(rig.hub.lastEnd()?.status, 'paused');
    assert.equal(rig.toOB.drain().at(-1)?.reason, FinishPaused);
    assert.equal(jobOf(rig.r, j.wi), j, 'the paused record stays retained');
    assert.equal(j.closePark, null, 'with no park left');
  } finally {
    await rig.cleanup();
  }
});

// release_monitor_test.go

test('TestTerminalCloseReleasesTheMonitorBeforeSessionEnd', { timeout: 20_000 }, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_relclose';
    await start(rig.r, null, wi, {});
    const seen: number[] = [];
    rig.r.cfg.releaseMonitor = () => {
      seen.push(hub.ends.length);
    };
    await stop(rig.r, null, wi, FinishWrapped);
    assert.equal(hub.ends.length, 2);
    assert.deepEqual(seen, [0], 'exactly one release, before the SessionEnd');
  } finally {
    await rig.cleanup();
  }
});

void ({} as api.WorkItem);
