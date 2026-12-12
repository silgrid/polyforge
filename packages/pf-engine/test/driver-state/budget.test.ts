// The step runtime T and the transient backoff (polyforge#286 dev.29 D2a). Ports of d6_budget_test.go
// (TestD6NonTimeoutDeathsNeverRelax, TestD6RewindZeroesTheStepBudget, TestD6GateFailRewindZeroesTheGateBudget,
// TestAcceptedAttemptSeqAndClock, TestD6RelaunchBeforeTheNextDispatchBooksOnce) and d7_ratelimit_test.go
// (TestD7BackoffDoublesAndCaps, TestD7RateLimitStreakResetsOnAnotherCause). The d6 tests that run the loop
// (PauseCycles, HangRelaunchLoop, SuccessorRunsUnderTheRelaxedBound, …) are D2c's.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as capsule from '../../../execution/src/capsule/index.ts';
import { decode } from '../../../contract/index.ts';
import {
  CauseInfraFailure,
  FailExitModel,
  FailExitOther,
  FailRateLimited,
  FailUpstreamTransient,
  stepOf,
  TransientBackoffMax,
  transientBackoff,
  transientStreak,
  transition,
  type StepSpec,
} from '../../src/driver/state/index.ts';
import { completedResult, gateSpec, mustInit, mustStart, result, spec, testEnv, type TestEnv } from './helpers.ts';

const T = { timeout: 30_000 };

async function readExec(path: string): Promise<capsule.Execution> {
  return decode(capsule.Execution, await readFile(path, 'utf8'));
}

async function withEnv(steps: StepSpec[], fn: (e: TestEnv) => Promise<void>, extra = {}): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'd2a-'));
  try {
    await fn(await testEnv(dir, steps, extra));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('TestD6NonTimeoutDeathsNeverRelax', T, async () => {
  // Go: failOnce runs the loop over a dispatch whose exit the driver classifies (D2c) as the cause; the decision
  // that must not relax T is the step_failed write's, driven here with the cause the classification answers.
  for (const cause of [FailExitModel, FailExitOther]) {
    await withEnv([spec('s')], async ({ d, execPath }) => {
      d.cands = new Map([['s', ['pi:a', 'pi:b']]]);
      await mustInit(d);
      await transition(d, { kind: 'step_start', stepID: 's', model: 'a', candidate: 'pi:a', spawnN: 1 });
      await transition(d, { kind: 'step_failed', stepID: 's', spawnN: 1, failure: { cause, detail: 'died' } });
      const st = stepOf(await readExec(execPath), 's')!;
      assert.ok(!st.supervision || Number(st.supervision.relaxed_wall_ms ?? 0) === 0, `${cause} relaxed T — only timeout-class deaths relax`);
    });
  }
});

test('TestD6RewindZeroesTheStepBudget', T, async () => {
  await withEnv([spec('a'), gateSpec('g', 'a')], async ({ d, execPath }) => {
    await mustInit(d);
    await mustStart(d, 'a', 1);
    await transition(d, { kind: 'step_result', stepID: 'a', spawnN: 1, result: completedResult('a', 1), wallMs: 5000 });
    await mustStart(d, 'g', 2);
    await transition(d, { kind: 'step_result', stepID: 'g', spawnN: 2, result: result('g', 2, 'gate_failed', { wiID: '', output: null }) });
    await mustStart(d, 'a', 3);
    const st = stepOf(await readExec(execPath), 'a')!;
    assert.equal(Number(st.budget_consumed?.wall_ms ?? 0), 0, 'a rewound rerun starts from a zeroed T');
    let archived = 0;
    for (const a of st.attempts ?? []) if (a.consumed_budget) archived = Number(a.consumed_budget.wall_ms ?? 0);
    assert.equal(archived, 5000, "the archived attempt keeps the old window's accounting");
  });
});

test('TestD6GateFailRewindZeroesTheGateBudget', T, async () => {
  await withEnv([spec('a'), gateSpec('g', 'a')], async ({ d, execPath }) => {
    await mustInit(d);
    await mustStart(d, 'a', 1);
    await transition(d, { kind: 'step_result', stepID: 'a', spawnN: 1, result: completedResult('a', 1) });
    await mustStart(d, 'g', 2);
    await transition(d, { kind: 'step_result', stepID: 'g', spawnN: 2, wallMs: 7000, result: result('g', 2, 'gate_failed', { wiID: '', output: null }) });
    assert.equal(Number(stepOf(await readExec(execPath), 'g')?.budget_consumed?.wall_ms ?? 0), 0);
  });
});

test('TestAcceptedAttemptSeqAndClock', T, async () => {
  await withEnv([spec('a')], async ({ d, execPath }) => {
    await mustInit(d);
    await mustStart(d, 'a', 1);
    stepOf(d.exec, 'a')!.attempts = [
      { cause: CauseInfraFailure, attempt_seq: 1 },
      { cause: CauseInfraFailure, attempt_seq: 3 },
    ];
    await transition(d, { kind: 'step_result', stepID: 'a', spawnN: 1, result: completedResult('a', 1) });
    const last = stepOf(await readExec(execPath), 'a')!.attempts!.at(-1)!;
    assert.equal(last.cause, 'accepted');
    assert.equal(Number(last.attempt_seq), 4);
    assert.ok((last.archived_at ?? '').startsWith('2026-09-20T'), `archived at ${last.archived_at}, want the driver's (fake) clock`);
  });
});

test('TestD6RelaunchBeforeTheNextDispatchBooksOnce', T, async () => {
  let at = 1_700_000_000_000;
  await withEnv(
    [spec('a')],
    async ({ d, execPath }) => {
      await mustInit(d);
      await mustStart(d, 'a', 1);
      at += 3000;
      const relaunch = { kind: 'interrupted' as const, reason: 'driver_stalled', bookWall: true, spawnN: 1 };
      await transition(d, relaunch);
      at += 2000;
      await transition(d, relaunch);
      assert.equal(Number(stepOf(await readExec(execPath), 'a')?.budget_consumed?.wall_ms), 5000, 'booked 3s + 2s (no re-booking)');
    },
    { now: () => new Date(at) },
  );
});

test('TestD7BackoffDoublesAndCaps', T, () => {
  const want = [1, 2, 4, 8, 16, 32, 64, 128, 180, 180].map((s) => s * 1000);
  want.forEach((w, i) => assert.equal(transientBackoff(i), w, `backoff after ${i} throttles`));
  assert.equal(transientBackoff(40), TransientBackoffMax);
  assert.equal(TransientBackoffMax, 3 * 60_000);
});

test('TestD7RateLimitStreakResetsOnAnotherCause', T, () => {
  const att = (cause: string): capsule.Attempt => ({ cause: CauseInfraFailure, failure_cause: cause });
  const cases: [string, capsule.Attempt[] | null, number][] = [
    ['none', null, 0],
    ['one', [att(FailRateLimited)], 1],
    ['three', [att(FailRateLimited), att(FailRateLimited), att(FailRateLimited)], 3],
    ['interrupted', [att(FailRateLimited), att(FailExitOther), att(FailRateLimited)], 1],
    ['trailing other', [att(FailRateLimited), att(FailExitModel)], 0],
    ['an upstream transient climbs the same ladder', [att(FailUpstreamTransient), att(FailRateLimited)], 2],
    ['across a restart', [att(FailRateLimited), att(FailRateLimited), att('daemon_restart')], 2],
    ['across a relaunch', [att(FailRateLimited), att('driver_relaunch'), att(FailRateLimited)], 2],
  ];
  // the attempts name no candidate: the streak of the unnamed one (every entry is on it)
  for (const [name, attempts, want] of cases) assert.equal(transientStreak(attempts, ''), want, name);
  // G9FIX: the streak is per candidate — a death on another candidate ends it
  const on = (cause: string, candidate: string): capsule.Attempt => ({ cause: CauseInfraFailure, failure_cause: cause, candidate });
  assert.equal(transientStreak([on(FailRateLimited, 'pi:a'), on(FailRateLimited, 'pi:b'), on(FailRateLimited, 'pi:b')], 'pi:b'), 2);
  assert.equal(transientStreak([on(FailRateLimited, 'pi:a'), on(FailRateLimited, 'pi:a')], 'pi:b'), 0);
});
