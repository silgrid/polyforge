// The single write entry (polyforge#286 dev.29 D2a). Ports of internal/polyforge/driver/transition_test.go: fencing,
// per-kind validation before any mutation, the failed driver after a persist failure, and the durable
// execution.json shape. Each test reads execution.json from disk, as the Go tests do.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import * as capsule from '../../../execution/src/capsule/index.ts';
import * as wfmod from '@polyforge/pf-core/workflow';
import { GoRawJSON } from '../../../kernel/src/index.ts';
import { decode } from '../../../contract/index.ts';
import {
  cloneExec,
  CauseGateFailRewind,
  CauseGateFailVerdict,
  CauseSupersededByRewind,
  FailDriverRelaunch,
  FailExitModel,
  isStaleFence,
  rewindBudgetSpent,
  StatusBlocked,
  StatusCompleted,
  StatusFailedGate,
  StatusRunning,
  stepBlockedEvidence,
  stepBlockedPrefix,
  stepOf,
  transition,
  verdictFor,
  type DriverCore,
  type StepResult,
  type StepSpec,
} from '../../src/driver/state/index.ts';
import { completedResult, gateSpec, mustInit, mustStart, openDriver, result, spec, testEnv, type TestEnv } from './helpers.ts';

/** Go: readExec — the durable file, never the driver's memory. */
async function readExec(path: string): Promise<capsule.Execution> {
  return decode(capsule.Execution, await readFile(path, 'utf8'));
}

/** Go: tmpLeftovers — the atomic-write temp files next to path. */
async function tmpLeftovers(path: string): Promise<string[]> {
  const prefix = '.' + basename(path) + '.';
  return (await readdir(dirname(path))).filter((n) => n.startsWith(prefix) && n.endsWith('.tmp'));
}

async function withEnv(steps: StepSpec[], fn: (e: TestEnv) => Promise<void>, extra = {}): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'd2a-'));
  try {
    await fn(await testEnv(dir, steps, extra));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function rejects(p: Promise<unknown>, what: string): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  assert.fail(what);
}

async function resultAt(d: DriverCore, step: string, n: number, outcome: StepResult['outcome'], out: string): Promise<void> {
  await transition(d, { kind: 'step_result', stepID: step, spawnN: n, result: result(step, n, outcome, { wiID: '', output: new GoRawJSON(out) }) });
}

const T = { timeout: 30_000 };

test('TestTransitionInitWritesSkeleton', T, async () => {
  await withEnv([spec('a'), spec('b')], async ({ d, log, execPath }) => {
    await mustInit(d);
    const exec = await readExec(execPath);
    assert.equal(exec.workflow_status, StatusRunning);
    assert.equal(exec.current_step, '');
    assert.equal(Number(exec.version), 1);
    assert.equal(exec.capsule_id, 'cap_wi_t1');
    assert.equal(exec.work_item_id, 'wi_t1');
    for (const id of ['a', 'b']) assert.equal(stepOf(exec, id)?.status, capsule.StepPending);
    assert.deepEqual(await tmpLeftovers(execPath), []);
    await rejects(transition(d, { kind: 'init', spawnN: 0 }), 'double init must be refused');
    assert.deepEqual(log.map((e) => e.kind), ['exec_init']);
  });
});

test('TestTransitionVersionBumpsPerWrite', T, async () => {
  await withEnv([spec('a'), spec('b')], async ({ d, execPath }) => {
    await mustInit(d);
    await mustStart(d, 'a', 1);
    await transition(d, { kind: 'step_result', stepID: 'a', spawnN: 1, result: completedResult('a', 1, '{"summary":"A"}') });
    await mustStart(d, 'b', 2);
    await transition(d, { kind: 'step_result', stepID: 'b', spawnN: 2, result: completedResult('b', 2, '{"summary":"B"}') });
    await transition(d, { kind: 'terminal', status: StatusCompleted, spawnN: 2 });
    const exec = await readExec(execPath);
    assert.equal(Number(exec.version), 6, 'init + start/result a + start/result b + terminal');
    assert.equal(exec.workflow_status, StatusCompleted);
    assert.equal(stepOf(exec, 'a')?.status, capsule.StepDone);
    assert.equal(stepOf(exec, 'b')?.status, capsule.StepDone);
    assert.notEqual(exec.updated_at ?? '', '');
  });
});

test('TestTransitionFence', T, async () => {
  await withEnv([spec('a')], async ({ d, execPath }) => {
    await mustInit(d);
    for (const bad of [0, 2, 3]) {
      const e = await rejects(transition(d, { kind: 'step_start', stepID: 'a', spawnN: bad }), `spawn ${bad}`);
      assert.ok(isStaleFence(e), `step_start with spawn ${bad} must be fenced: ${String(e)}`);
    }
    const e = await rejects(transition(d, { kind: 'terminal', status: StatusFailedGate, spawnN: 1 }), 'next ordinal');
    assert.ok(isStaleFence(e));
    const exec = await readExec(execPath);
    assert.equal(Number(exec.version), 1);
    assert.equal(exec.current_step, '');
    await mustStart(d, 'a', 1);
    const e2 = await rejects(transition(d, { kind: 'step_result', stepID: 'a', spawnN: 0, result: completedResult('a', 0) }), 'stale result');
    assert.ok(isStaleFence(e2));
    const e3 = await rejects(
      transition(d, { kind: 'step_result', stepID: 'a', spawnN: 1, result: result('a', 99, 'completed', { wiID: '' }) }),
      'envelope/request spawn disagreement',
    );
    assert.ok(isStaleFence(e3));
  });
});

test('TestTransitionStepStartOpensAFreshWindow', T, async () => {
  await withEnv([spec('a'), spec('b')], async ({ d }) => {
    await mustInit(d);
    stepOf(d.exec, 'a')!.budget_consumed = { wall_ms: 42 };
    const before = '2026-09-20T08:00:01Z'; // the init write's stamp (the clock's first second)
    await transition(d, { kind: 'step_start', stepID: 'a', model: 'prov/m1', candidate: 'pi:prov/m1', spawnN: 1 });
    const snap = cloneExec(d.exec);
    const st = stepOf(snap, 'a')!;
    assert.equal(st.status, capsule.StepInProgress);
    assert.equal(Number(st.round), 1);
    assert.equal(Number(st.budget_consumed?.wall_ms ?? 0), 0);
    assert.equal(wfmod.parseCandidate(st.candidate ?? '').model, 'prov/m1');
    assert.ok((st.step_started_at ?? '') > before, `a fresh measurement window: ${st.step_started_at}`);
    assert.equal(snap.current_step, 'a');
    assert.equal(snap.workflow_status, StatusRunning);
    await transition(d, { kind: 'step_result', stepID: 'a', spawnN: 1, result: completedResult('a', 1) });
    assert.equal(stepOf(d.exec, 'a')?.status, capsule.StepDone);
  });
});

test('TestTransitionStepStartIllegal', T, async () => {
  await withEnv([spec('a'), spec('b')], async ({ d }) => {
    await mustInit(d);
    await rejects(transition(d, { kind: 'step_start', stepID: 'nope', spawnN: 1 }), 'unknown step');
    await mustStart(d, 'a', 1);
    await transition(d, { kind: 'step_result', stepID: 'a', spawnN: 1, result: completedResult('a', 1) });
    await rejects(transition(d, { kind: 'step_start', stepID: 'a', spawnN: 2 }), 'a done step must not start');
    await mustStart(d, 'b', 2);
    await transition(d, { kind: 'step_result', stepID: 'b', spawnN: 2, result: result('b', 2, 'incomplete', { wiID: '' }) });
    await transition(d, { kind: 'step_start', stepID: 'b', spawnN: 3 });
    assert.equal(d.exec.workflow_status, StatusRunning);
  });
});

test('TestTransitionStepResultCompleted', T, async () => {
  await withEnv([spec('a')], async ({ d }) => {
    await mustInit(d);
    await mustStart(d, 'a', 1);
    await transition(d, { kind: 'step_result', stepID: 'a', spawnN: 1, result: completedResult('a', 1, '{"summary":"A"}') });
    const st = stepOf(d.exec, 'a')!;
    assert.equal(st.status, capsule.StepDone);
    assert.equal(st.attempts?.length, 1);
    assert.equal(st.attempts![0]!.cause, 'accepted');
  });
});

test('TestTransitionStepResultRefusals', T, async () => {
  await withEnv([spec('a'), spec('b')], async ({ d }) => {
    await mustInit(d);
    await mustStart(d, 'a', 1);
    const cases = [
      { kind: 'step_result' as const, stepID: 'a', spawnN: 1 },
      { kind: 'step_result' as const, stepID: 'a', spawnN: 1, result: result('a', 1, 'weird' as StepResult['outcome'], { wiID: '' }) },
      { kind: 'step_result' as const, stepID: 'a', spawnN: 1, result: result('a', 1, 'completed', { wiID: 'wi_OTHER' }) },
      { kind: 'step_result' as const, stepID: 'b', spawnN: 1, result: completedResult('b', 1) },
    ];
    for (const [i, req] of cases.entries()) await rejects(transition(d, req), `case ${i} must be refused`);
    assert.equal(stepOf(d.exec, 'a')?.status, capsule.StepInProgress);
  });
});

test('TestTransitionStepResultGateFailedAndIncomplete', T, async () => {
  await withEnv([spec('a'), gateSpec('check', 'a')], async ({ d, execPath }) => {
    await mustInit(d);
    await mustStart(d, 'a', 1);
    await transition(d, { kind: 'step_result', stepID: 'a', spawnN: 1, result: completedResult('a', 1) });
    await mustStart(d, 'check', 2);
    const before = Number((await readExec(execPath)).version);
    await transition(d, {
      kind: 'step_result', stepID: 'check', spawnN: 2,
      result: result('check', 2, 'gate_failed', { wiID: '', output: new GoRawJSON('{"verdict":"fail","fail_reason":"r"}') }),
    });
    const disk = await readExec(execPath);
    assert.equal(stepOf(disk, 'check')?.status, capsule.StepInProgress, 'a FAILing gate is never done');
    assert.equal(Number(disk.version), before + 1);
    assert.equal(disk.current_step, 'a');
    assert.equal(Number(disk.rewind_stats?.count), 1);
    assert.equal(stepOf(disk, 'a')?.status, capsule.StepPending);
    await mustStart(d, 'a', 3);
    await transition(d, {
      kind: 'step_result', stepID: 'a', spawnN: 3,
      result: result('a', 3, 'incomplete', { wiID: '', blocker: { reason: 'the registry is down', evidence: 'artifacts/handoff.md' } }),
    });
    const snap = cloneExec(d.exec);
    assert.equal(snap.workflow_status, StatusBlocked);
    assert.equal(snap.current_step, 'a');
    assert.equal(stepOf(snap, 'a')?.status, capsule.StepInProgress);
    // Go: StepBlocked + StepBlockedParts (D2d) read the reason back as (why, evidence)
    assert.equal(snap.blocked_reason, stepBlockedPrefix + 'the registry is down' + stepBlockedEvidence + 'artifacts/handoff.md');
  });
});

/** Go: lightReviewOutput. */
function lightReviewOutput(findings: string): GoRawJSON {
  let out = '{"verdict":"fail","fail_reason":"comment wording only"';
  if (findings !== '') out += ',"findings":' + findings;
  return new GoRawJSON(out + '}');
}

test('TestTransitionLightCompletionWithoutSelfReportIsDone', T, async () => {
  await withEnv([spec('build'), gateSpec('review', 'build')], async ({ d }) => {
    await mustInit(d);
    await mustStart(d, 'build', 1);
    await transition(d, { kind: 'step_result', stepID: 'build', spawnN: 1, result: completedResult('build', 1, '{"ok":1}') });
    await mustStart(d, 'review', 2);
    await transition(d, {
      kind: 'step_result', stepID: 'review', spawnN: 2,
      result: result('review', 2, 'gate_failed', { wiID: '', output: lightReviewOutput('[{"severity":"blocking","detail":"d","text_only":true}]') }),
    });
    await mustStart(d, 'build', 3);
    await transition(d, { kind: 'step_result', stepID: 'build', spawnN: 3, result: completedResult('build', 3, '{"ok":2}') });
    const snap = cloneExec(d.exec);
    const st = stepOf(snap, 'build')!;
    assert.equal(st.status, capsule.StepDone);
    assert.equal(st.attempts!.at(-1)!.cause, 'accepted');
    assert.equal(Number(snap.rewind_stats?.count), 1);
  });
});

test('TestTransitionGateFailRewind', T, async () => {
  await withEnv([spec('build'), spec('polish'), gateSpec('check', 'build')], async ({ d }) => {
    await mustInit(d);
    for (const [id, n] of [['build', 1], ['polish', 2]] as const) {
      await mustStart(d, id, n);
      await transition(d, { kind: 'step_result', stepID: id, spawnN: n, result: completedResult(id, n, '{"ok":true}') });
    }
    await mustStart(d, 'check', 3);
    await transition(d, {
      kind: 'step_result', stepID: 'check', spawnN: 3,
      result: result('check', 3, 'gate_failed', { wiID: '', output: new GoRawJSON('{"verdict":"fail","fail_reason":"tests red"}') }),
    });
    const snap = cloneExec(d.exec);
    for (const [id, cause] of [['build', CauseGateFailRewind], ['polish', CauseSupersededByRewind]] as const) {
      const st = stepOf(snap, id)!;
      assert.equal(st.status, capsule.StepPending, `${id} must be reset pending`);
      assert.equal(st.attempts?.length, 2);
      assert.equal(st.attempts![0]!.cause, 'accepted');
      const att = st.attempts![1]!;
      assert.equal(att.cause, cause);
      assert.equal(att.rewind_gate, 'check');
      assert.notEqual(att.archived_at ?? '', '');
      assert.equal(Number(att.attempt_seq), 2);
      assert.ok(att.consumed_budget);
    }
    const chk = stepOf(snap, 'check')!;
    assert.equal(chk.status, capsule.StepInProgress);
    assert.equal(chk.attempts?.length, 1);
    assert.equal(chk.attempts![0]!.cause, CauseGateFailVerdict);
    assert.equal(snap.current_step, 'build');
    assert.equal(Number(snap.rewind_stats?.count), 1);
    assert.deepEqual(snap.rewind_stats?.rewinds, [{ gate: 'check', to_step: 'build', class: capsule.RewindCharged }]);
  });
});

test('TestTransitionGateFailBounds', T, async () => {
  await withEnv([spec('a'), gateSpec('check', 'a')], async ({ d }) => {
    d.workflow.maxRewinds = 1;
    await mustInit(d);
    const fail = async (n: number, perOwner: boolean): Promise<void> => {
      await mustStart(d, 'a', n);
      await transition(d, { kind: 'step_result', stepID: 'a', spawnN: n, result: completedResult('a', n) });
      await mustStart(d, 'check', n + 1);
      const res = result('check', n + 1, 'gate_failed', { wiID: '', output: null });
      if (perOwner) res.handoff = { status: 'fail', per_owner: '2026-11-11T09:00:00Z' };
      await transition(d, { kind: 'step_result', stepID: 'check', spawnN: n + 1, result: res });
    };
    await fail(1, true);
    assert.equal(rewindBudgetSpent(d.workflow, cloneExec(d.exec)), '', "an owner's rewind is charged to nothing");
    await fail(3, false);
    const snap = cloneExec(d.exec);
    assert.equal(snap.workflow_status, StatusRunning);
    assert.equal(Number(snap.rewind_stats?.count), 2);
    assert.equal(snap.current_step, 'a');
    assert.match(rewindBudgetSpent(d.workflow, snap), /1 of max_rewinds 1/);
  });
});

test('TestTransitionGateFailTerminate', T, async () => {
  await withEnv([spec('a'), { id: 'check', gate: true }], async ({ d }) => {
    await mustInit(d);
    await mustStart(d, 'a', 1);
    await transition(d, { kind: 'step_result', stepID: 'a', spawnN: 1, result: completedResult('a', 1) });
    await mustStart(d, 'check', 2);
    await transition(d, { kind: 'step_result', stepID: 'check', spawnN: 2, result: result('check', 2, 'gate_failed', { wiID: '', output: null }) });
    assert.equal(d.exec.workflow_status, StatusFailedGate);
    await rejects(transition(d, { kind: 'step_start', stepID: 'a', spawnN: 3 }), 'a terminal workflow must refuse further transitions');
  });
});

test('TestTransitionTerminalValidation', T, async () => {
  await withEnv([spec('a'), spec('b')], async ({ d }) => {
    await mustInit(d);
    await rejects(transition(d, { kind: 'terminal', status: 'wrapped', spawnN: 0 }), 'a status outside the closed set');
    await rejects(transition(d, { kind: 'terminal', status: StatusCompleted, spawnN: 0 }), 'completed with steps pending');
    await transition(d, { kind: 'terminal', status: StatusFailedGate, reason: 'owner kill', spawnN: 0 });
    await rejects(transition(d, { kind: 'terminal', status: StatusFailedGate, spawnN: 0 }), 'terminal-on-terminal');
  });
});

test('TestTransitionPersistFailureFailsTheDriver', T, async () => {
  await withEnv([spec('a')], async ({ d, execPath, dir }) => {
    await mustInit(d);
    const onDisk = Number((await readExec(execPath)).version);
    // A directory at the target path: the tmp write succeeds, the rename cannot replace a directory.
    const other = await mkdtemp(join(tmpdir(), 'd2a-occupied-'));
    try {
      const occupied = join(other, capsule.ExecutionJSON);
      await mkdir(occupied, { recursive: true });
      d.execPath = occupied;
      await rejects(transition(d, { kind: 'step_start', stepID: 'a', model: 'm', spawnN: 1 }), 'the persist must fail over an occupied path');
      assert.deepEqual(await tmpLeftovers(occupied), [], 'the tmp file must be cleaned on failure');
      assert.equal(d.spawnN, 0, 'the spawn counter must not advance over a failed start');
      d.execPath = execPath;
      const e = await rejects(transition(d, { kind: 'terminal', status: StatusFailedGate, spawnN: 0 }), 'a failed driver must refuse every further transition');
      assert.match(String((e as Error).message), /persist failed/);
      assert.equal(Number((await readExec(execPath)).version), onDisk, 'a failed driver wrote execution.json');
      // not ported: d.Run returning the persist failure (D2c loop)
      const d2 = await openDriver({ wiID: 'wi_t1', capsuleDir: dir, lane: d.lane, cfg: {} });
      const snap = cloneExec(d2.exec);
      assert.equal(Number(snap.version), onDisk);
      assert.equal(snap.current_step, '');
      assert.equal(stepOf(snap, 'a')?.status, capsule.StepPending);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });
});

test('TestTransitionRefusalMutatesNothing', T, async () => {
  await withEnv([spec('a')], async ({ d }) => {
    await mustInit(d);
    await mustStart(d, 'a', 1);
    const before = cloneExec(d.exec);
    await rejects(
      transition(d, { kind: 'step_result', stepID: 'a', spawnN: 1, wallMs: 5000, result: result('a', 1, 'weird' as StepResult['outcome'], { wiID: '' }) }),
      'an outcome outside the closed set must be refused',
    );
    const after = cloneExec(d.exec);
    assert.equal(after.version, before.version);
    assert.equal(stepOf(after, 'a')?.dispatch, stepOf(before, 'a')?.dispatch);
    assert.equal(Number(stepOf(after, 'a')?.budget_consumed?.wall_ms ?? 0), 0);
    assert.equal(Number(after.budget_consumed?.wall_ms ?? 0), 0);
  });
});

test('TestInterruptedArchiveRecordsTreeHash', T, async () => {
  await withEnv([spec('a')], async ({ d, execPath }) => {
    await mustInit(d);
    await mustStart(d, 'a', 1);
    await transition(d, { kind: 'interrupted', reason: 'driver_stalled', spawnN: 1, treeHash: 'interrupted-hash' });
    const at = stepOf(await readExec(execPath), 'a')!.attempts!;
    assert.equal(at.length, 1);
    assert.equal(at[0]!.tree_hash, 'interrupted-hash');
    assert.equal(at[0]!.failure_cause, FailDriverRelaunch);
  });
});

test('TestVerdictForIgnoresRewindTo', T, async () => {
  await withEnv([spec('spec'), spec('code'), spec('fix'), spec('verification'), spec('review'), gateSpec('deliver', 'fix')], async ({ d }) => {
    const res = result('deliver', 1, 'gate_failed', { wiID: '', output: new GoRawJSON('{"verdict":"fail","rewind_to":"verification"}') });
    assert.equal(verdictFor(d, 'deliver', res).targetStep, 'fix');
  });
});

test('TestStepEventsCarryCandidateIdentity', T, async () => {
  await withEnv([spec('a')], async ({ d, log }) => {
    d.cands = new Map([['a', ['pi:a', 'pi:b']]]);
    await mustInit(d);
    await transition(d, { kind: 'step_start', stepID: 'a', model: 'a', candidate: 'pi:a', spawnN: 1 });
    await transition(d, { kind: 'step_failed', stepID: 'a', spawnN: 1, failure: { cause: FailExitModel, detail: 'provider died' } });
    const start = log.find((e) => e.kind === 'step_started')?.body;
    const fail = log.find((e) => e.kind === 'step_failed')?.body;
    assert.equal(start?.['candidate'], 'pi:a');
    assert.equal(fail?.['candidate'], 'pi:a', "the dying dispatch's candidate, not its successor");
    assert.equal(stepOf(d.exec, 'a')?.candidate, 'pi:b');
    for (const e of log) if (e.kind === 'step_dead') assert.ok(!('candidate' in e.body));
  });
});

test('TestGateFailWithoutOnFailEmitsTerminal', T, async () => {
  await withEnv([spec('a'), { id: 'check', gate: true }], async ({ d, log }) => {
    await mustInit(d);
    await mustStart(d, 'a', 1);
    await resultAt(d, 'a', 1, 'completed', '{}');
    await mustStart(d, 'check', 2);
    await resultAt(d, 'check', 2, 'gate_failed', '{"verdict":"fail","fail_reason":"r"}');
    const kinds = log.map((e) => e.kind);
    const terminal = log.find((e) => e.kind === 'terminal')?.body;
    assert.equal(terminal?.['status'], StatusFailedGate);
    assert.equal(terminal?.['gate'], 'check');
    const i = kinds.indexOf('gate_verdict');
    const j = kinds.indexOf('terminal');
    assert.ok(i >= 0 && j > i, `terminal follows the gate_verdict: ${kinds.join(',')}`);
  });
});

// dev.30 D2a: two behaviours inherited from Go, fixed as bugs (owner 12-04).

test('an epic resume that moves the position records it: owner_rewind, then epic_resume; a stale marker records nothing', T, async () => {
  await withEnv([spec('plan'), spec('impl'), spec('review')], async ({ d, log }) => {
    await mustInit(d);
    await mustStart(d, 'plan', 1);
    await resultAt(d, 'plan', 1, 'completed', '{}');
    await mustStart(d, 'impl', 2);
    await resultAt(d, 'impl', 2, 'completed', '{}');
    await mustStart(d, 'review', 3);
    log.length = 0;
    const ownerRewind = { to: 'impl', reason: 'children changed: c1 failed', by: 'daemon' };
    await transition(d, { kind: 'epic_resume', spawnN: 3, ownerRewind });
    assert.deepEqual(log.map((e) => e.kind), ['owner_rewind', 'epic_resume']);
    assert.deepEqual([log[0]!.body['from'], log[0]!.body['to']], ['review', 'impl']);
    assert.deepEqual(log[1]!.body, { spawn_n: 3, to: 'impl', reason: 'children changed: c1 failed' });
    assert.equal(d.exec.current_step, 'impl');
    log.length = 0;
    await transition(d, { kind: 'epic_resume', spawnN: 3, ownerRewind: { ...ownerRewind, to: 'review' } });
    assert.deepEqual(log, [], 'a marker naming no step behind the position moves nothing and records nothing');
  });
});

test('a refused step_result leaves nothing behind: the next write does not carry its changes', T, async () => {
  await withEnv([spec('a'), spec('b')], async ({ d, execPath }) => {
    await mustInit(d);
    await mustStart(d, 'a', 1);
    const before = cloneExec(d.exec);
    // an intent with no owner message is refused after the step's dispatch was cleared and its wall booked
    const intent = { kind: 'retry', replyAt: 'q1', to: '', reason: 'r' } as unknown as StepResult['intent'];
    const err = await rejects(
      transition(d, { kind: 'step_result', stepID: 'a', spawnN: 1, wallMs: 700, result: result('a', 1, 'intent', { intent }) }),
      'an intent without its owner message is refused',
    );
    assert.match((err as Error).message, /carries the intent and the owner message/);
    assert.deepEqual(cloneExec(d.exec), before, 'the refused write left the live copy as it was');
    await transition(d, { kind: 'step_result', stepID: 'a', spawnN: 1, result: completedResult('a', 1) });
    const exec = await readExec(execPath);
    assert.equal(Number(stepOf(exec, 'a')?.budget_consumed?.wall_ms ?? 0), 0, "the refused write's 700 ms never reached the file");
    assert.equal(Number(exec.budget_consumed?.wall_ms ?? 0), 0);
  });
});
