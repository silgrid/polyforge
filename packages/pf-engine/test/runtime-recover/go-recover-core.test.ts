// go-recover-core.test.ts — the recovery engine's Go tests, ported by name (polyforge#286 dev.29 D1e; Go:
// internal/polyforge/runtime/recover_test.go, recover_park_test.go, recover_candidates_test.go) over the recovery
// rig (helpers.ts: the REAL recovery Lifecycle). The Go rig's scripted spawner (a real `sleep` per derivation,
// `failFresh` scripted failures) is the FakeEngine behind scriptStarts: the Go call counts include the
// installOldAgent spawn, which here installs a handle without an engine call, so every Go count is one higher.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  CapsuleJSON, DirRuntimeState, DirWorkflows, SpawnJournalFile, WorkflowStatusBlocked, WorkflowStatusCompleted,
  WorkflowStatusFailedGate,
} from '../../../execution/src/capsule/index.ts';
import { ERROR_CODES } from '../../../contract/index.ts';
import { asPfError } from '@polyforge/kernel';
import { FinishBlocked, RTFinished, RTStarted, closeParked, post, start, stopOp } from '@polyforge/pf-engine/runtime/core';
import { procStat } from '../../../session/src/runtime/proc/index.ts';
import {
  CauseOperatorAttach, EventRecoveryParked, RTRecovered, causeDaemonRestart, recoverSeams,
} from '@polyforge/pf-engine/runtime/recover';
import { StateDone, StateRecovering, StateRunning, StateSealing, jobOf } from '@polyforge/pf-engine/runtime/state';
import { w079Lane, writeLane } from './lanerig.ts';
import { FakeHandle, installOldAgent, newTestRuntime, seedJob, waitFor, within, type seams } from './helpers.ts';
import {
  RecoverDeath, handleOB, recoverOp, recoveryMsg, recvRT, scriptStarts, settled, writeAcceptedExecutionState,
} from './go-recover-rig.ts';

// ---------------------------------------------------------------------------
// recover_test.go

test('TestRecoverBudgetTwoFailuresBoundedFail', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const wi = 'wi_budget';
    const j = await seedJob(rig, wi);
    installOldAgent(j);
    const sp = scriptStarts(rig, 2); // no transcript → fresh; both fresh attempts fail

    await handleOB(rig.r, recoveryMsg(j, RecoverDeath));

    // two failed ladder attempts, then the budget is spent (Go: 3 = install + 2)
    assert.equal(sp.calls(), 2, 'expected two failed derivations before bounded fail');
    const msg = await recvRT(rig.toOB);
    assert.deepEqual([msg.kind, msg.reason], [RTFinished, FinishBlocked], 'expected RTFinished(blocked)');
    assert.equal(rig.hub.endCount(), 1, 'bounded fail must end the generation blocked');
    assert.equal(rig.hub.lastEnd()?.status, 'parked', 'bounded fail must end the generation blocked');
    assert.equal(jobOf(rig.r, wi), null, 'bounded-failed job must leave the live set');
    assert.equal(j.state, StateDone, 'bounded fail must reach DONE');
  } finally {
    await rig.cleanup();
  }
});

test('TestRecoverBudgetSpentAfterPersistedFailure', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const j = await seedJob(rig, 'wi_storm');
    j.recoverFails = 1; // one failed recovery already on the record
    installOldAgent(j);
    const sp = scriptStarts(rig, 1);

    await handleOB(rig.r, recoveryMsg(j, RecoverDeath));

    assert.equal(sp.calls(), 1, 'a pre-spent budget must bounded-fail after one new failure (Go: install + 1)');
    const msg = await recvRT(rig.toOB);
    assert.deepEqual([msg.kind, msg.reason], [RTFinished, FinishBlocked], 'expected RTFinished(blocked)');
  } finally {
    await rig.cleanup();
  }
});

test('TestRecoverBudgetResetsOnAcceptedResult', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const j = await seedJob(rig, 'wi_reset');
    installOldAgent(j);
    const sp = scriptStarts(rig, 1); // first ladder attempt fails, the retry goes live

    await handleOB(rig.r, recoveryMsg(j, RecoverDeath));

    assert.equal(sp.calls(), 2, 'expected one failed then one successful derivation (Go: install + 2)');
    assert.equal((await recvRT(rig.toOB)).kind, RTRecovered, 'expected RTRecovered');
    assert.equal(j.recoverFails, 1, 'the relaunch alone must not reset the ledger (C7)');
    // the re-dispatched step's result is accepted: real progress resets
    await writeAcceptedExecutionState(j.capsuleDir, 1);
    // a SECOND death episode starts from a clean budget: one scripted failure is absorbed by a retry
    sp.setFail(1);
    await handleOB(rig.r, recoveryMsg(j, RecoverDeath));
    assert.equal((await recvRT(rig.toOB)).kind, RTRecovered, 'the reset ledger must absorb an isolated failure');
    assert.equal(j.recoverFails, 1, 'the fresh episode must hold exactly its own failed attempt');
  } finally {
    await rig.cleanup();
  }
});

test('TestRecoverSingleFreshFailureIsRetriedNotTerminal', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const j = await seedJob(rig, 'wi_freshfail');
    installOldAgent(j);
    scriptStarts(rig, 1);

    await handleOB(rig.r, recoveryMsg(j, RecoverDeath));

    assert.equal((await recvRT(rig.toOB)).kind, RTRecovered, 'a single fresh failure must be retried');
    assert.equal(rig.hub.endCount(), 0, 'no generation may end on a retried failure');
    assert.equal(j.recoverFails, 1, 'the relaunch must not reset the ledger (C7); the failed attempt is on the record');
  } finally {
    await rig.cleanup();
  }
});

test('TestRecoverNoProgressRelaunchesBound', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const j = await seedJob(rig, 'wi_stormrate');
    installOldAgent(j);
    const sp = scriptStarts(rig);

    await handleOB(rig.r, recoveryMsg(j, RecoverDeath));
    assert.equal((await recvRT(rig.toOB)).kind, RTRecovered, 'the first recovery must relaunch');
    await handleOB(rig.r, recoveryMsg(j, RecoverDeath));
    assert.equal((await recvRT(rig.toOB)).kind, RTRecovered, 'recovery 2 must still relaunch (ledger below the bound)');
    await handleOB(rig.r, recoveryMsg(j, RecoverDeath));
    const msg = await recvRT(rig.toOB);
    assert.deepEqual([msg.kind, msg.reason], [RTFinished, FinishBlocked], 'the third progress-less recovery must bounded-fail');
    assert.equal(sp.calls(), 2, 'the progress-less loop must stop at two relaunches (Go: install + 2)');
  } finally {
    await rig.cleanup();
  }
});

test('TestRecoverAcceptedResultResetsLedger', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const j = await seedJob(rig, 'wi_stormgap');
    installOldAgent(j);

    await handleOB(rig.r, recoveryMsg(j, RecoverDeath));
    assert.equal((await recvRT(rig.toOB)).kind, RTRecovered, 'first recovery must relaunch');
    await handleOB(rig.r, recoveryMsg(j, RecoverDeath));
    assert.equal((await recvRT(rig.toOB)).kind, RTRecovered, 'recovery 2 must still relaunch below the bound');
    await writeAcceptedExecutionState(j.capsuleDir, 1);
    await handleOB(rig.r, recoveryMsg(j, RecoverDeath));
    assert.equal((await recvRT(rig.toOB)).kind, RTRecovered, 'a post-progress recovery must relaunch with a reset ledger');
    assert.equal(j.recoverFails, 0, 'an accepted step result must reset the ledger');
  } finally {
    await rig.cleanup();
  }
});

test('TestRecoverDriverTerminatesOldHandleAndSeedsFromJournal', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const j = await seedJob(rig, 'wi_drvreseed');
    // journal max 7 > job counter 1
    const journal = join(j.capsuleDir, DirRuntimeState, SpawnJournalFile);
    await mkdir(join(j.capsuleDir, DirRuntimeState), { recursive: true });
    let lines = '';
    for (let n = 1; n <= 7; n++) lines += `{"spawn_n":${n},"transcript":"t${n}"}\n`;
    await writeFile(journal, lines);
    const old = new FakeHandle(0); // recordingHandle: the driver shape, its terminate ends it
    j.agent = old;
    j.agentPID = 0;
    let gotSpawn = 0;
    rig.r.cfg.agentStarter = async (_signal, input) => {
      gotSpawn = input.spawnN ?? 0;
      return new FakeHandle(input.spawnN ?? 0);
    };

    await handleOB(rig.r, recoveryMsg(j, RecoverDeath));
    assert.equal((await recvRT(rig.toOB)).kind, RTRecovered, 'driver recovery must relaunch');
    assert.ok(old.terminates > 0 && old.done(), 'the old bridge handle must be terminated on driver recovery');
    assert.equal(gotSpawn, 8, 'relaunch must seed past the journal max');
  } finally {
    await rig.cleanup();
  }
});

test('TestRecoverTerminalWorkflowCloses', { timeout: 60_000 }, async (t) => {
  for (const [status, wantEnd] of [
    [WorkflowStatusCompleted, 'wrapped'],
    [WorkflowStatusFailedGate, 'failed'],
    [WorkflowStatusBlocked, 'blocked'],
  ] as const) {
    await t.test(status, { timeout: 20_000 }, async () => {
      // the Go rig's initGitCapsule (the terminal closes' seal push) is the rig's scene fake
      const rig = await newTestRuntime();
      try {
        const wi = 'wi_term_' + status.replaceAll('_', '');
        const j = await seedJob(rig, wi);
        await mkdir(join(j.capsuleDir, DirRuntimeState), { recursive: true });
        await writeFile(join(j.capsuleDir, DirRuntimeState, 'execution.json'), JSON.stringify({ workflow_status: status }));
        j.agent = new FakeHandle(0); // the dead driver handle (pid-less shape)
        j.agentPID = 0;
        let starterCalls = 0;
        rig.r.cfg.agentStarter = async (_signal, input) => {
          starterCalls++;
          return new FakeHandle(input.spawnN ?? 0);
        };

        await handleOB(rig.r, recoveryMsg(j, RecoverDeath));
        const msg = await recvRT(rig.toOB);
        assert.deepEqual([msg.kind, msg.reason], [RTFinished, wantEnd], `terminal workflow must close as ${wantEnd}`);
        assert.equal(starterCalls, 0, 'a terminal workflow must NOT relaunch the driver');
        assert.equal(jobOf(rig.r, wi), null, 'the closed job must leave the live set');
      } finally {
        await rig.cleanup();
      }
    });
  }
});

test('a workflow blocked for a replan closes the session to draft, a plain block still parks', { timeout: 30_000 }, async () => {
  for (const [reason, wantReason, wantStatus] of [
    ['replan: the work item\'s goal or acceptance changed since the claim; it goes back to draft before step review', 'draft', 'draft'],
    ['tests red', 'blocked', 'parked'],
  ] as const) {
    const rig = await newTestRuntime();
    try {
      const wi = 'wi_replan_' + wantStatus;
      const j = await seedJob(rig, wi);
      await mkdir(join(j.capsuleDir, DirRuntimeState), { recursive: true });
      await writeFile(join(j.capsuleDir, DirRuntimeState, 'execution.json'), JSON.stringify({ workflow_status: WorkflowStatusBlocked, blocked_reason: reason }));
      j.agent = new FakeHandle(0);
      j.agentPID = 0;
      rig.r.cfg.agentStarter = async (_signal, input) => new FakeHandle(input.spawnN ?? 0);
      await handleOB(rig.r, recoveryMsg(j, RecoverDeath));
      const msg = await recvRT(rig.toOB);
      assert.deepEqual([msg.kind, msg.reason], [RTFinished, wantReason]);
      assert.equal(rig.hub.lastEnd()?.status, wantStatus);
    } finally {
      await rig.cleanup();
    }
  }
});

test('TestRecoverNonTerminalWorkflowRecovers', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const j = await seedJob(rig, 'wi_term_running');
    j.agent = new FakeHandle(0);
    j.agentPID = 0;
    rig.r.cfg.agentStarter = async (_signal, input) => new FakeHandle(input.spawnN ?? 0);
    await handleOB(rig.r, recoveryMsg(j, RecoverDeath));
    assert.equal((await recvRT(rig.toOB)).kind, RTRecovered, 'a running workflow must recover normally');
  } finally {
    await rig.cleanup();
  }
});

/** A pid-carrying handle whose leader already exited (Go: newProc over the orphaning sleeper). */
class ExitedLeaderHandle implements seams.AgentHandle {
  readonly #pid: number;
  constructor(pid: number) {
    this.#pid = pid;
  }
  pid(): number {
    return this.#pid;
  }
  startedAt(): string {
    return ''; // no recorded identity: the cleanup falls back to the group signal (Go records the leader's stamp)
  }
  alive(): boolean {
    return false;
  }
  done(): boolean {
    return true;
  }
  exited(): Promise<void> {
    return Promise.resolve();
  }
  async terminate(): Promise<void> {}
  async ownerMessage(): Promise<never> {
    throw new Error('not a driver');
  }
}

/** waitDead (testhelpers_test.go:788): pid is gone (or a zombie nobody signals any more) within 5 s. */
async function waitDead(pid: number): Promise<void> {
  await waitFor(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  }, 5_000, `pid ${pid} still alive`).catch(async (err: unknown) => {
    const st = await procStat(pid);
    if (st !== null && st.state === 'Z') return; // dead, not yet reaped by its new parent
    throw err;
  });
}

test('TestRecoverDeadOldAgentWithOrphans', { timeout: 30_000 }, async () => {
  const rig = await newTestRuntime();
  let orphan = 0;
  try {
    recoverSeams.cleanupBoundMs = 3_000; // the real six-layer cleanup's bound (rig default 200 ms)
    const wi = 'wi_orphans';
    const j = await seedJob(rig, wi);
    // an "agent" that forks a long-lived child and dies without reaping it (own process group, the env markers)
    const pidFile = join(rig.dir, 'child.pid');
    const leader = spawn('sh', ['-c', `sleep 300 & echo $! > '${pidFile}'`], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, PF_WI_ID: wi, PF_DAEMON_ID: 'm-test' },
    });
    await once(leader, 'exit');
    orphan = Number.parseInt((await readFile(pidFile, 'utf8')).trim(), 10);
    assert.ok(orphan > 0, 'the orphan pid');
    j.agent = new ExitedLeaderHandle(leader.pid!);
    j.agentPID = leader.pid!;
    j.agentStartedAt = '';

    await handleOB(rig.r, recoveryMsg(j, RecoverDeath));

    assert.equal((await recvRT(rig.toOB)).kind, RTRecovered, 'expected RTRecovered');
    await waitDead(orphan); // the orphan died with the tree, not just the leader
  } finally {
    if (orphan > 0) {
      try {
        process.kill(orphan, 'SIGKILL');
      } catch { /* gone */ }
    }
    await rig.cleanup();
  }
});

test('TestRecoverLedgerExemptsDaemonRestart', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const j = await seedJob(rig, 'wi_restartloop');
    installOldAgent(j);

    for (const [i, cause] of [causeDaemonRestart, CauseOperatorAttach, causeDaemonRestart, causeDaemonRestart].entries()) {
      await recoverOp(rig.r, j, cause, '');
      assert.equal((await recvRT(rig.toOB)).kind, RTRecovered, `restart-class recovery ${i + 1} must relaunch`);
    }
    assert.equal(j.recoverFails, 0, 'restart causes must not touch the consecutive-failures ledger');
    await handleOB(rig.r, recoveryMsg(j, RecoverDeath));
    assert.equal((await recvRT(rig.toOB)).kind, RTRecovered, 'the first death recovery must relaunch (ledger below the bound)');
    await recoverOp(rig.r, j, causeDaemonRestart, ''); // exempt: no count, no reset
    assert.equal((await recvRT(rig.toOB)).kind, RTRecovered);
    await handleOB(rig.r, recoveryMsg(j, RecoverDeath));
    const msg = await recvRT(rig.toOB);
    assert.deepEqual([msg.kind, msg.reason], [RTFinished, FinishBlocked], 'progress-less recoveries must still bounded-fail after restarts');
  } finally {
    await rig.cleanup();
  }
});

// ---------------------------------------------------------------------------
// recover_park_test.go — parkedRunHandle is a FakeHandle with outlive=true (terminate leaves it alive; finish()
// is Go's release()); Go's cleanupBound is recoverSeams.cleanupBoundMs

test('TestRecoverParksOnLiveRunAndRelaunchesWhenItExits', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  const old = new FakeHandle(2);
  try {
    recoverSeams.cleanupBoundMs = 50;
    const j = await seedJob(rig, 'wi_w77_park');
    old.outlive = true;
    j.agent = old;
    j.agentPID = 0;
    const sp = scriptStarts(rig);
    const parkedEvents = (): number => rig.events.filter((e) => e.kind === EventRecoveryParked).length;

    // the whole TerminateAgentHandle wait (2 x cleanupBound) passes while the old Run stays alive: recovery must
    // return parked, not block the actor
    await within(handleOB(rig.r, recoveryMsg(j, RecoverDeath)), 5_000, 'recovery blocked the actor on a live old Run instead of parking');

    assert.equal(sp.calls(), 0, 'the engine started next to the live old Run (double writer)');
    assert.equal(parkedEvents(), 1, 'the park must be owner-visible');
    assert.equal(j.state, StateRecovering, 'parked state');
    assert.equal(j.agent, old, 'the park dropped the live handle');

    // the old Run exits: recovery re-enters on its own and relaunches
    old.finish();
    await waitFor(() => sp.calls() > 0, 5_000, 'recovery never re-entered after the old Run exited (the park has no exit)');
    await waitFor(() => j.state === StateRunning, 5_000, 'state after the relaunch');
  } finally {
    old.finish();
    await rig.cleanup();
  }
});

test('TestRecoveryParkDoesNotResurrectAClosedJob', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  const old = new FakeHandle(2);
  try {
    recoverSeams.cleanupBoundMs = 50;
    const wi = 'wi_w77_park_closed';
    const j = await seedJob(rig, wi);
    old.outlive = true;
    j.agent = old;
    j.agentPID = 0;
    const sp = scriptStarts(rig);
    const parkedEvents = (): number => rig.events.filter((e) => e.kind === EventRecoveryParked).length;

    const done = handleOB(rig.r, recoveryMsg(j, RecoverDeath));
    await waitFor(() => parkedEvents() === 1, 5_000, 'recovery never parked on the live old Run');
    await within(done, 5_000, 'recovery blocked the actor on a live old Run instead of parking');
    assert.equal(j.state, StateRecovering, 'parked state');

    // the owner closes the WI while it is parked: stopOp's killAgentTree fails again on the still-live Run, so
    // the close parks in SEALING with j.agent still h
    const err = await settled(stopOp(rig.r, null, j, 'wrapped', false, ''));
    assert.ok(err !== null && closeParked(j), `a close next to the live Run must park, got err=${String(err)} parked=${closeParked(j)}`);
    assert.equal(j.state, StateSealing, 'parked close state');

    // hold the actor so both parks' re-entries are queued when the old Run exits
    const blocked = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    post(rig.r, wi, async () => {
      blocked.resolve();
      await unblock.promise;
    });
    await blocked.promise;
    old.finish();
    try {
      await waitFor(() => (rig.r.boxes.get(wi)?.q.length ?? 0) >= 2, 5_000, 'the parks never queued their re-entries after the old Run exited');
    } finally {
      unblock.resolve();
    }
    const settledTurn = Promise.withResolvers<void>();
    post(rig.r, wi, () => settledTurn.resolve());
    await within(settledTurn.promise, 5_000, 'the queued re-entry never settled');

    assert.equal(sp.calls(), 0, 'the engine started for a closed WI after the old Run exited (resurrection)');
    assert.equal(j.state, StateDone, 'state after the old Run exited (the park overwrote the close)');
    assert.equal(jobOf(rig.r, wi), null, 'the dropped job came back after the park re-entered');
  } finally {
    old.finish();
    await rig.cleanup();
  }
});

// ---------------------------------------------------------------------------
// recover_candidates_test.go — partial: Go's claim materializes the demo bundle from cfg.WorkflowsDir into the
// capsule; the rig's materialize is a fake, so the test writes the capsule's lane snapshot (w079Lane) itself after
// the claim. Everything composeFor reads (the snapshot, the live workspace yaml, the overlay) is real.

async function writeWorkspaceYaml(ws: string, content: string): Promise<void> {
  await writeFile(join(ws, '.polyforge.yaml'), content, { mode: 0o600 });
}

test('TestRecoveryRelaunchComposesLive', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const wi = 'wi_w079rec';
    const rec = scriptStarts(rig);
    await writeWorkspaceYaml(rig.ws, 'steps:\n  proj:\n    fix: { models: [pi:w79/code-a, pi:w79/code-b] }\n');
    await start(rig.r, null, wi, {});
    const j = jobOf(rig.r, wi);
    assert.ok(j, 'the claim must run to a live agent');
    writeLane(join(j.capsuleDir, DirWorkflows), 'demo-bundle', w079Lane); // the claim's materialized snapshot
    assert.equal((await recvRT(rig.toOB)).kind, RTStarted, "expected the claim's RTStarted");
    const first = await rec.last()!.compose!();
    assert.deepEqual(first?.get('fix'), ['pi:w79/code-a', 'pi:w79/code-b'], "the claim's composition");

    // the mid-flight edit, then the death → recovery
    await writeWorkspaceYaml(rig.ws, 'steps:\n  proj:\n    fix: { models: [pi:w79/edited-a] }\n');
    await handleOB(rig.r, recoveryMsg(j, RecoverDeath));
    assert.equal((await recvRT(rig.toOB)).kind, RTRecovered, 'expected RTRecovered');
    const relaunch = rec.last()!;
    const got = await relaunch.compose!();
    assert.deepEqual(got?.get('fix'), ['pi:w79/edited-a'], 'relaunch composition — composition is live');
    assert.equal(relaunch.interruptedCause, RecoverDeath, 'relaunch InterruptedCause: the raw recovery cause (the archive signal)');

    // an invalid yaml surfaces as the typed DAEMON-414 error; the agent-writable capsule.json is never a source
    await writeFile(join(j.capsuleDir, CapsuleJSON), JSON.stringify({ effective_candidates: { fix: ['pi:evil/x'] } }), { mode: 0o644 });
    await writeWorkspaceYaml(rig.ws, 'steps:\n  proj:\n    fix: [\n');
    const err = await settled(relaunch.compose!());
    assert.equal(asPfError(err)?.code, ERROR_CODES.ErrDaemonWorkspaceYaml, `composition over an invalid yaml: ${String(err)}`);
    await writeWorkspaceYaml(rig.ws, 'steps:\n  proj:\n    fix: { models: [pi:w79/code-a] }\n');
    const again = await relaunch.compose!();
    assert.ok(!(again?.get('fix') ?? []).join(',').includes('evil'), `composition ${String(again?.get('fix'))} used the forged capsule.json`);
  } finally {
    await rig.cleanup();
  }
});
