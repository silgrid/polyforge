// Rewind accounting, the gate's closed round, the owner's rewind guard and the owner's resume (polyforge#286 dev.29
// D2a). Ports of max_rewinds_test.go (TestMaxRewindsExhaustsAcrossGates, TestMaxRewindsHasNoEdgeBound),
// rewind_quota_test.go, owner_rewind_handoff_test.go (TestOwnerRewindWriteGuardsTheTarget),
// gate_failure_count_repro_test.go, verification_attempt_ledger_test.go, w98_repair_rewind_test.go and
// cancel_intent_test.go — the parts that are state-machine writes (the loop's dispatch is D2c's).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as capsule from '../../../execution/src/capsule/index.ts';
import { GoRawJSON } from '../../../kernel/src/index.ts';
import { decode } from '../../../contract/index.ts';
import {
  CauseGateFailRewind,
  CauseGateFailVerdict,
  CauseSupersededByRewind,
  checkOwnerRewindLocked,
  cloneExec,
  FailExitOther,
  IntentCancel,
  loadWorkflow,
  premisesDue,
  rewindBudgetSpent,
  reworkExhaustedPrefix,
  StatusBlocked,
  StatusFailedGate,
  StatusRunning,
  stepOf,
  transition,
  type DriverCore,
  type StepSpec,
  type Workflow,
} from '../../src/driver/state/index.ts';
import { completedResult, gateSpec, mustInit, mustStart, openDriver, result, spec, testEnv, writeLane, type TestEnv } from './helpers.ts';

const T = { timeout: 30_000 };
const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

async function readExec(path: string): Promise<capsule.Execution> {
  return decode(capsule.Execution, await readFile(path, 'utf8'));
}

async function withEnv(steps: StepSpec[], fn: (e: TestEnv) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'd2a-'));
  try {
    await fn(await testEnv(dir, steps));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Go: driveEdge — build completes, the gate FAILs (no output). */
async function driveEdge(d: DriverCore, build: string, gate: string, n: number): Promise<void> {
  await mustStart(d, build, n);
  await transition(d, { kind: 'step_result', stepID: build, spawnN: n, result: completedResult(build, n) });
  await mustStart(d, gate, n + 1);
  await transition(d, { kind: 'step_result', stepID: gate, spawnN: n + 1, result: result(gate, n + 1, 'gate_failed', { wiID: '', output: null }) });
}

const twoGateSteps = 'steps:\n  - { id: build }\n  - { id: check-a, gate: true, on_fail: { target: build } }\n  - { id: check-b, gate: true, on_fail: { target: build } }\n';

async function withLane(front: string, fn: (wf: Workflow, e: TestEnv) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'd2a-lane-'));
  try {
    const wf = await loadWorkflow(writeLane(root, 'lane', front));
    await withEnv(wf.steps, async (e) => {
      e.d.workflow = wf;
      await fn(wf, e);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('TestMaxRewindsExhaustsAcrossGates', T, async () => {
  await withLane('max_rewinds: 2\n' + twoGateSteps, async (_wf, { d, execPath }) => {
    await mustInit(d);
    await driveEdge(d, 'build', 'check-a', 1);
    await driveEdge(d, 'build', 'check-b', 3);
    const x = await readExec(execPath);
    assert.equal(x.workflow_status, StatusRunning);
    assert.equal(Number(x.rewind_stats?.count), 2);
    assert.match(rewindBudgetSpent(d.workflow, x), /2 of max_rewinds 2/);
  });
});

test('a gate FAIL on a spent budget rewinds once more and parks the work item in the same write', T, async () => {
  await withLane('max_rewinds: 2\n' + twoGateSteps, async (_wf, { d, execPath }) => {
    await mustInit(d);
    await driveEdge(d, 'build', 'check-a', 1);
    await driveEdge(d, 'build', 'check-a', 3);
    assert.equal((await readExec(execPath)).workflow_status, StatusRunning, 'two rewinds of two: still running');
    await driveEdge(d, 'build', 'check-b', 5);
    const x = await readExec(execPath);
    assert.equal(x.workflow_status, StatusBlocked);
    assert.ok((x.blocked_reason ?? '').startsWith(reworkExhaustedPrefix), x.blocked_reason);
    assert.match(x.blocked_reason ?? '', /2 of max_rewinds 2/);
    assert.match(x.blocked_reason ?? '', /check-b/);
    assert.equal(x.current_step, 'build', 'the resume reworks from the rewind target');
    assert.equal(stepOf(x, 'build')?.status, capsule.StepPending);
    assert.equal(Number(x.rewind_stats?.count), 3);
  });
});

test('the uncounted class past its own cap parks the same way', T, async () => {
  const front = 'max_rewinds: 2\nuncounted_rewinds:\n  reason_contains: moved\n  max: 1\n' + twoGateSteps;
  await withLane(front, async (_wf, { d, execPath }) => {
    await mustInit(d);
    const failMoved = async (n: number): Promise<void> => {
      await mustStart(d, 'build', n);
      await transition(d, { kind: 'step_result', stepID: 'build', spawnN: n, result: completedResult('build', n) });
      await mustStart(d, 'check-a', n + 1);
      await transition(d, { kind: 'step_result', stepID: 'check-a', spawnN: n + 1, result: result('check-a', n + 1, 'gate_failed', { wiID: '', output: new GoRawJSON('{"fail_reason":"the base moved"}') }) });
    };
    await failMoved(1);
    assert.equal((await readExec(execPath)).workflow_status, StatusRunning);
    await failMoved(3);
    const x = await readExec(execPath);
    assert.equal(x.workflow_status, StatusBlocked);
    assert.ok((x.blocked_reason ?? '').startsWith(reworkExhaustedPrefix), x.blocked_reason);
    assert.match(x.blocked_reason ?? '', /uncounted_rewinds\.max 1/);
  });
});

test('premisesDue: from the second charged rework of a step on, while the latest one sent the work back to it', T, () => {
  const ex = (rs: capsule.RewindRecord[]): capsule.Execution => ({ work_item_id: 'wi', rewind_stats: { count: rs.length, rewinds: rs } });
  const charged = (to: string): capsule.RewindRecord => ({ gate: 'review', to_step: to, class: capsule.RewindCharged });
  const owner = (to: string): capsule.RewindRecord => ({ gate: 'review', to_step: to, class: capsule.RewindOwner });
  assert.equal(premisesDue(ex([charged('build')]), 'build'), false, 'the first rework');
  assert.equal(premisesDue(ex([charged('build'), charged('build')]), 'build'), true);
  assert.equal(premisesDue(ex([charged('build'), charged('build')]), 'review'), false, 'another step');
  assert.equal(premisesDue(ex([charged('build'), owner('build')]), 'build'), false, "an owner's rework is not charged");
  assert.equal(premisesDue(ex([charged('build'), charged('sync'), charged('build')]), 'build'), true, 'every rework after the second');
  assert.equal(premisesDue(ex([charged('fix'), charged('sync')]), 'sync'), false, 'a re-sync after a rework is no second rework of sync');
  assert.equal(premisesDue(null, 'build'), false);
});

test('TestMaxRewindsHasNoEdgeBound', T, async () => {
  await withLane('max_rewinds: 3\n' + twoGateSteps, async (_wf, { d, execPath }) => {
    await mustInit(d);
    for (let n = 1; n <= 5; n += 2) await driveEdge(d, 'build', 'check-a', n);
    const x = await readExec(execPath);
    assert.equal(Number(x.rewind_stats?.count), 3);
    assert.equal(x.workflow_status, StatusRunning);
    for (const r of x.rewind_stats?.rewinds ?? []) assert.equal(r.class, capsule.RewindCharged);
  });
});

test('TestRewindQuotaMaxTotalStaysGlobalCap', T, async () => {
  await withEnv([spec('build'), gateSpec('checkA', 'build'), gateSpec('checkB', 'build')], async ({ d, execPath }) => {
    d.workflow.maxRewinds = 2;
    await mustInit(d);
    await driveEdge(d, 'build', 'checkA', 1);
    assert.equal(rewindBudgetSpent(d.workflow, await readExec(execPath)), '', 'one rewind of two: not spent');
    await driveEdge(d, 'build', 'checkB', 3);
    const x = await readExec(execPath);
    assert.notEqual(rewindBudgetSpent(d.workflow, x), '');
    assert.equal(Number(x.rewind_stats?.count), 2);
  });
});

test('TestOwnerRewindWriteGuardsTheTarget', T, async () => {
  await withEnv([spec('plan'), spec('build'), gateSpec('review', 'build'), spec('after')], async ({ d }) => {
    await mustInit(d);
    let n = 1;
    for (const s of ['plan', 'build']) {
      await mustStart(d, s, n);
      await transition(d, { kind: 'step_result', stepID: s, spawnN: n, result: completedResult(s, n) });
      n++;
    }
    await mustStart(d, 'review', n);
    const check = (to: string): Error | null => {
      try {
        checkOwnerRewindLocked(d, { to, reason: 'x', by: 'owner' });
        return null;
      } catch (e) {
        return e as Error;
      }
    };
    for (const to of ['plan', 'build']) assert.equal(check(to), null, `${to} is an earlier agent step`);
    for (const to of ['review', 'after', 'nope']) assert.notEqual(check(to), null, `${to} is no target before review`);
    await transition(d, { kind: 'terminal', status: StatusFailedGate, reason: 'x', spawnN: d.spawnN });
    assert.match(check('plan')?.message ?? '', /ended/);
  });
});

test('TestGateFailRewindDoesNotCarryPriorRoundsFailureCount', T, async () => {
  await withEnv([spec('fix'), gateSpec('review', 'fix')], async ({ d, execPath }) => {
    await mustInit(d);
    await mustStart(d, 'fix', 1);
    await transition(d, { kind: 'step_result', stepID: 'fix', spawnN: 1, result: completedResult('fix', 1) });
    await mustStart(d, 'review', 2);
    await transition(d, { kind: 'step_failed', stepID: 'review', spawnN: 2, failure: { cause: FailExitOther, detail: 'died in round 1 (a)' } });
    await mustStart(d, 'review', 3);
    await transition(d, { kind: 'step_failed', stepID: 'review', spawnN: 3, failure: { cause: FailExitOther, detail: 'died in round 1 (b)' } });
    assert.equal(Number(stepOf(await readExec(execPath), 'review')?.supervision?.failure_count), 2, 'setup: two round-1 deaths');
    await mustStart(d, 'review', 4);
    await transition(d, { kind: 'step_result', stepID: 'review', spawnN: 4, result: result('review', 4, 'gate_failed', { wiID: '', output: null }) });
    const x = await readExec(execPath);
    assert.equal(stepOf(x, 'review')?.status, capsule.StepInProgress);
    const sup = stepOf(x, 'review')?.supervision;
    assert.ok(sup, "the gate's re-entry must carry a fresh failure window");
    assert.equal(Number(sup.failure_count ?? 0), 0);
  });
});

test('TestRewoundGateDispatchKeepsItsOwnAttempt', T, async () => {
  for (const gate of ['verification', 'review']) {
    await withEnv([spec('code'), gateSpec(gate, 'code')], async ({ d, execPath }) => {
      await mustInit(d);
      await mustStart(d, 'code', 1);
      await transition(d, { kind: 'step_result', stepID: 'code', spawnN: 1, result: completedResult('code', 1, '{"ok":true}') });
      await mustStart(d, gate, 2);
      const verdict = '{"verdict":"fail","fail_reason":"tests red"}';
      await transition(d, { kind: 'step_result', stepID: gate, spawnN: 2, wallMs: 7000, result: result(gate, 2, 'gate_failed', { output: new GoRawJSON(verdict) }) });
      const exec = await readExec(execPath);
      const gst = stepOf(exec, gate)!;
      assert.equal(gst.status, capsule.StepInProgress);
      assert.equal(gst.attempts?.length, 1);
      const att = gst.attempts![0]!;
      assert.equal(att.cause, CauseGateFailVerdict);
      assert.equal(att.rewind_gate, undefined);
      assert.equal(Number(att.attempt_seq), 1);
      assert.equal(att.started_at, gst.step_started_at);
      assert.notEqual(att.archived_at ?? '', '');
      const got = JSON.parse((att.result as GoRawJSON).text) as Record<string, unknown>;
      assert.equal(got['fail_reason'], 'tests red');
      assert.equal(got['verdict'], 'fail');
      assert.equal(Number(att.consumed_budget?.wall_ms), 7000);
      assert.equal(Number(gst.budget_consumed?.wall_ms ?? 0), 0);
      const cst = stepOf(exec, 'code')!;
      const tgt = cst.attempts!.at(-1)!;
      assert.equal(tgt.cause, CauseGateFailRewind);
      assert.equal(tgt.rewind_gate, gate);
      assert.equal(Number(exec.rewind_stats?.count), 1);
    });
  }
});

test('TestW98RepairFailChargesAndActivates', T, async () => {
  const wf = await loadWorkflow(join(repoRoot, 'workflows', 'integrate'));
  const dir = await mkdtemp(join(tmpdir(), 'd2a-w98-'));
  try {
    const d = await openDriver({ wiID: 'wi_w98', capsuleDir: dir, lane: wf, cfg: { log: { append: async () => {} } } });
    await mustInit(d);
    const res = (step: string, n: number, out: string) => ({ ...completedResult(step, n, out), wiID: 'wi_w98' });
    const round = async (first: boolean, n: number): Promise<number> => {
      if (first) {
        await mustStart(d, 'collect', n);
        await transition(d, { kind: 'step_result', stepID: 'collect', spawnN: n, result: res('collect', n, '{}') });
        n++;
        for (const sid of ['repair', 'review']) await transition(d, { kind: 'step_skipped', stepID: sid, spawnN: n - 1 });
      } else {
        for (const sid of ['repair', 'review']) {
          await mustStart(d, sid, n);
          await transition(d, { kind: 'step_result', stepID: sid, spawnN: n, result: res(sid, n, sid === 'review' ? '{"verdict":"pass"}' : '{}') });
          n++;
        }
      }
      await mustStart(d, 'land', n);
      await transition(d, { kind: 'step_result', stepID: 'land', spawnN: n, result: res('land', n, '{}') });
      n++;
      await mustStart(d, 'full-gate', n);
      await transition(d, {
        kind: 'step_result', stepID: 'full-gate', spawnN: n,
        result: result('full-gate', n, 'gate_failed', { wiID: '', output: new GoRawJSON('{"verdict":"fail","fail_reason":"the gate is red"}') }),
      });
      return n + 1;
    };
    let n = await round(true, 1);
    let x = cloneExec(d.exec);
    assert.equal(Number(x.rewind_stats?.count), 1);
    assert.deepEqual(x.rewind_stats?.rewinds, [{ gate: 'full-gate', to_step: 'repair', class: capsule.RewindCharged }]);
    for (const sid of ['repair', 'review', 'land']) assert.equal(stepOf(x, sid)?.status, capsule.StepPending, sid);
    assert.deepEqual(stepOf(x, 'repair')!.attempts!.map((a) => a.cause), [CauseGateFailRewind]);
    assert.deepEqual(stepOf(x, 'review')!.attempts!.map((a) => a.cause), [CauseSupersededByRewind]);
    n = await round(false, n);
    n = await round(false, n);
    x = cloneExec(d.exec);
    assert.equal(Number(x.rewind_stats?.count), 3);
    for (const r of x.rewind_stats?.rewinds ?? []) assert.deepEqual(r, { gate: 'full-gate', to_step: 'repair', class: capsule.RewindCharged });
    for (const sid of ['repair', 'review']) {
      const st = stepOf(x, sid)!;
      const rewinds = (st.attempts ?? []).filter((a) => a.cause === CauseGateFailRewind || a.cause === CauseSupersededByRewind).length;
      assert.equal(st.status, capsule.StepPending, sid);
      assert.equal(rewinds, 3, sid);
    }
    assert.match(rewindBudgetSpent(wf, x), /max_rewinds 3/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('TestOwnerResumeDropsCancelIntent', T, async () => {
  await withEnv([spec('build'), gateSpec('check', 'build'), spec('after')], async ({ d, execPath }) => {
    await mustInit(d);
    // Go: secondRound + ownerReplied (the relay's asks.jsonl line, D2d) reduce to the dispatch and the owner's line.
    await mustStart(d, 'build', 1);
    await transition(d, { kind: 'step_result', stepID: 'build', spawnN: 1, result: completedResult('build', 1) });
    await mustStart(d, 'check', 2);
    const replyAt = '2026-09-20T08:00:30Z';
    const msg: capsule.AskLine = { at: replyAt, step: 'check', spawn: 2, kind: capsule.AskKindMessage, text: 'drop it', by: 'owner' };
    await transition(d, {
      kind: 'step_result', stepID: 'check', spawnN: 2, ownerMessage: msg,
      result: result('check', 2, 'intent', { intent: { kind: IntentCancel, replyAt, to: '', reason: 'the owner drops the work item' } }),
    });
    let x = await readExec(execPath);
    assert.ok(x.cancel_requested, 'precondition: the cancel intent parks blocked with the intent');
    assert.equal(x.workflow_status, StatusBlocked);
    // ResumeCurrent's state write (D2c wraps it): the unblock transition
    await transition(d, { kind: 'unblock', spawnN: d.spawnN });
    x = await readExec(execPath);
    assert.equal(x.workflow_status, StatusRunning);
    assert.ok(!x.cancel_requested, "the owner's resume drops the cancel intent");
  });
});
