// go-recover-rig.ts — the shared helpers of the ported recover/restart Go tests in go-recover-{core,harness,missing,
// parks,stepwip}.test.ts (polyforge#286 dev.29 D1e): the Go rig's actor drivers (handleOB, recoverOp, underLock),
// recvRT, a counting/failing engine starter (Go's scriptedSpawner.failFresh), the accepted-result execution state
// and the close-park rig (close_park_test.go newCloseParkRig) over helpers.ts's recovery rig.

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ERROR_CODES, type protocol } from '@polyforge/pf-core/contract';
import { asPfError } from '@polyforge/pf-core/errors';
import { OBNeedsRecovery, applyOB, call, post, type Runtime } from '@polyforge/pf-engine/runtime/core';
import { recoverCore } from '@polyforge/pf-engine/runtime/recover';
import { StateRunning, jobOf, loadState, type JobCore, type jobRecord } from '@polyforge/pf-engine/runtime/state';
import type { Queue } from '@polyforge/pf-engine/supervise';
import {
  FakeHandle, FakeHub, installOldAgent, newTestRuntime, seedJob, sleep, waitFor, type Rig, type seams,
} from './helpers.ts';

/** protocol.RecoverDeath (protocol.go:84): the observe lane's death cause. */
export const RecoverDeath = 'agent_death';

/** recoveryMsg (recover_test.go:23): an OBNeedsRecovery of j's current derivation. */
export function recoveryMsg(j: JobCore, reason: string): protocol.OBMsg {
  return { kind: OBNeedsRecovery, spawn_n: j.spawnN, work_item: j.wi, reason };
}

/** Runtime.handleOB (testhelpers_test.go:1065): one OB message through its work item's actor, waited for. */
export async function handleOB(r: Runtime, msg: protocol.OBMsg): Promise<void> {
  await call(r, null, msg.work_item, () => applyOB(r, msg)).catch(() => {});
}

/** Runtime.recoverOp (testhelpers_test.go:1071): one recovery of j's current derivation through its actor. */
export async function recoverOp(r: Runtime, j: JobCore, cause: string, detail: string): Promise<void> {
  await call(r, null, j.wi, async () => {
    if (jobOf(r, j.wi) === j && j.state === StateRunning) await recoverCore(r, r.signal, j, cause, detail);
  }).catch(() => {});
}

/** underLock (testhelpers_test.go:1022): fn as a turn of wi's actor, waited for (its error dropped, as Go's `_ =`). */
export async function underLock(r: Runtime, wi: string, fn: () => Promise<unknown> | unknown): Promise<void> {
  await call(r, null, wi, async () => {
    await fn();
  }).catch(() => {});
}

/** recvRT (testhelpers_test.go:765): the next RT message, within ms (Go: 5 s). */
export async function recvRT(q: Queue<protocol.RTMsg>, ms = 5_000): Promise<protocol.RTMsg> {
  const deadline = Date.now() + ms;
  for (;;) {
    const m = q.pop();
    if (m !== undefined) return m;
    if (Date.now() > deadline) throw new Error(`no RT message within ${ms}ms`);
    await sleep(5);
  }
}

/** The settled outcome of p: null when it resolved, its rejection otherwise. */
export async function settled(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
    return null;
  } catch (err) {
    return err;
  }
}

/**
 * A counting wrapper over rig.r.cfg.agentStarter (Go: countEngineStarts, recordingStarter, scriptedSpawner.failFresh):
 * every call is recorded; the first `fail` calls reject with the scripted spawn failure, the rest go to the rig's
 * FakeEngine. setFail re-arms the failures (Go: sp.failFresh = n).
 */
export interface StartScript {
  readonly inputs: seams.AgentStartInput[];
  calls(): number;
  setFail(n: number): void;
  last(): seams.AgentStartInput | undefined;
}

export function scriptStarts(rig: Rig, fail = 0): StartScript {
  const inner = rig.r.cfg.agentStarter!;
  const inputs: seams.AgentStartInput[] = [];
  let left = fail;
  rig.r.cfg.agentStarter = async (signal, input) => {
    inputs.push(input);
    if (left > 0) {
      left--;
      throw new Error('scripted fresh spawn failure');
    }
    return inner(signal, input);
  };
  return {
    inputs,
    calls: () => inputs.length,
    setFail: (n) => {
      left = n;
    },
    last: () => inputs.at(-1),
  };
}

/** writeAcceptedExecutionState (recover_test.go:250): n accepted step results in the capsule's execution.json. */
export async function writeAcceptedExecutionState(capDir: string, n: number): Promise<void> {
  const dir = join(capDir, 'runtime-state');
  await mkdir(dir, { recursive: true });
  const attempts: string[] = [];
  for (let i = 1; i <= n; i++) attempts.push(`{"cause":"accepted","attempt_seq":${i},"started_at":"2026-10-13T10:00:00Z"}`);
  const blob =
    '{"work_item_id":"wi","current_step":"grill","workflow_status":"running",' +
    `"steps":{"grill":{"status":"done","attempts":[${attempts.join(',')}]}}}`;
  await writeFile(join(dir, 'execution.json'), blob, { mode: 0o644 });
}

/** loadRecords (testhelpers_test.go:918): runtime-state.json's records. */
export async function loadRecords(r: Runtime): Promise<jobRecord[]> {
  return ((await loadState(r.statePath)).jobs ?? []).filter((x): x is jobRecord => x !== null);
}

/**
 * drainParkWaiters (park_guards_test.go:36): holds wi's actor while the old Run exits, waits until at least n
 * re-entries are queued behind it, then lets them run and waits for every one of them to settle.
 */
export async function drainParkWaiters(r: Runtime, wi: string, release: () => void, n: number): Promise<void> {
  const blocked = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  post(r, wi, async () => {
    blocked.resolve();
    await unblock.promise;
  });
  await blocked.promise;
  release();
  try {
    await waitFor(() => (r.boxes.get(wi)?.q.length ?? 0) >= n, 5_000, `${n} park re-entries queued after the old Run exited`);
  } finally {
    unblock.resolve();
  }
  const done = Promise.withResolvers<void>();
  post(r, wi, () => done.resolve());
  await Promise.race([
    done.promise,
    sleep(10_000).then(() => {
      throw new Error('the queued park re-entries never settled');
    }),
  ]);
}

/** assertParked409 (close_park_test.go:121): the DAEMON-409 naming the parked close. */
export function assertParked409(err: unknown, what: string): void {
  const ae = asPfError(err);
  assert.ok(
    ae !== null && ae.code === ERROR_CODES.ErrDaemonConflict && ae.detail.includes('close is parked'),
    `${what}: want the DAEMON-409 naming the parked close, got ${String(err)}`,
  );
}

/** The DAEMON-409 naming a parked release. */
export function assertParkedRelease409(err: unknown, what: string): void {
  const ae = asPfError(err);
  assert.ok(
    ae !== null && ae.code === ERROR_CODES.ErrDaemonConflict && ae.detail.includes('release of this work item is parked'),
    `${what}: want the DAEMON-409 naming the parked release, got ${String(err)}`,
  );
}

/**
 * closeParkRig (close_park_test.go:29): one RUNNING job the hub holds, whose driver Run ignores its cancellation (a
 * FakeHandle with outlive=true, bridge shape pid 0), with the old Run's last uncommitted output in the capsule. The
 * Go rig's real git capsule and bare remote are helpers.ts's scene fakes: a push is rig.scene.pushes/commits, the
 * read-only seal rig.scene.sealed, a quarantine rename rig.scene.quarantined.
 */
export interface CloseParkRig {
  rig: Rig;
  r: Runtime;
  hub: FakeHub;
  j: JobCore;
  old: FakeHandle;
  /** close_parked event bodies */
  parkedEvents(): Array<Record<string, unknown>>;
  /** how many events of kind were tapped */
  event(kind: string): number;
  /** assertNoCapsuleWrite (close_park_test.go:83) over the fakes */
  assertNoCapsuleWrite(what: string): void;
}

export async function newCloseParkRig(wi: string, cfgOver: Parameters<typeof newTestRuntime>[0] = {}): Promise<CloseParkRig> {
  const hub = new FakeHub();
  const rig = await newTestRuntime(cfgOver, hub);
  const j = await seedJob(rig, wi);
  hub.hold(wi, j.sessionID, 'running');
  const old = installOldAgent(j);
  old.outlive = true;
  await writeFile(join(j.capsuleDir, 'late-work.txt'), 'dirty\n');
  return {
    rig,
    r: rig.r,
    hub,
    j,
    old,
    parkedEvents: () => rig.events.filter((e) => e.kind === 'close_parked').map((e) => e.body),
    event: (kind) => rig.events.filter((e) => e.kind === kind).length,
    assertNoCapsuleWrite: (what) => {
      assert.equal(hub.endCount(), 0, `${what}: SessionEnd call(s) while the old Run is alive`);
      assert.equal(rig.scene.pushes.length, 0, `${what}: the capsule was pushed while the old Run is alive`);
      assert.equal(rig.scene.commits.length, 0, `${what}: a commit ran next to the live Run`);
      assert.equal(rig.scene.wipSaves.length, 0, `${what}: a WIP save ran next to the live Run`);
      assert.equal(rig.scene.sealed.length, 0, `${what}: the capsule was sealed read-only next to the live Run`);
    },
  };
}

/** The rig's cleanup with the parked Run released first (Go: t.Cleanup(old.release)). */
export async function closeParkCleanup(k: CloseParkRig): Promise<void> {
  k.old.finish();
  await k.rig.cleanup();
}

/** The RTFinished messages queued so far (drained). */
export function finishedOf(q: Queue<protocol.RTMsg>): protocol.RTMsg[] {
  return q.drain().filter((m) => m.kind === 'wi_finished');
}
