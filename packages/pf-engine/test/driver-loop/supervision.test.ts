// The dispatch supervision (polyforge#286 dev.29 D2c): ports of internal/polyforge/driver/supervision_test.go by
// name — the verdict fence, a result racing a verdict, the stalled verdict, cancellation, the facts on the
// contract, a failing event log, a startup model fault and the failure archive's tree hash.
//
// D2e adds the other 6 by name: the owner's continue and a gate rewind reset the ledger, the relaxed bounds survive
// a restart, T accumulates across dispatches, the per-step thresholds from the lane and the tree hash off the lock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { capsule } from '@polyforge/pf-core';
import type { driver } from '../../src/seams/index.ts';
import { CauseStepTimeoutLongTask, GranularityMessage, GranularityToken, Link, type StepStarted } from '../../src/supervise/index.ts';
import { ExitedError } from '../../src/driver/prompt/index.ts';
import {
  CauseInfraFailure,
  FailExitOther,
  FailHarnessSilent,
  loadWorkflow,
  StatusBlocked,
  StatusCompleted,
  StatusRunning,
  treeHashSeams,
  type DriverCore,
} from '../../src/driver/state/index.ts';
import { newDriver, resumeCurrent, run, spawnN } from '../../src/driver/loop/driver.ts';
import { effectiveThresholdsLocked, ErrDriverStalled } from '../../src/driver/loop/supervision.ts';
import { writeLane } from '../driver-state/helpers.ts';
import { done, failEntryFor, FakeSpawner, gateFAIL, gateSpec, runEnv, spec, testLane, waitUntil, type Env } from './helpers.ts';

const bg = (): AbortSignal => AbortSignal.timeout(15_000);

async function execOf(env: Env): Promise<capsule.Execution> {
  return JSON.parse(await readFile(env.execPath, 'utf8')) as capsule.Execution;
}

/** Go newChainEnv: one step with a candidate chain (bare ids take the pi: prefix). */
function chainEnv(id: string, ...models: string[]): Promise<Env> {
  const list = models.map((m) => (m.startsWith('pi:') || m.startsWith('claude:') ? m : 'pi:' + m));
  return runEnv([spec(id)], (c) => {
    c.compose = async () => new Map([[id, list]]);
  });
}

const models = (env: Env): string[] => env.sp.spawns.map((s) => s.model ?? '');
const exitErr = (code: number, lastError: string): { err: ExitedError } => ({ err: new ExitedError({ step: 's', spawnN: 1, exitCode: code, lastError }) });

test('TestVerdictFenceStaleSpawnIgnoredOneFailurePerDispatch', { timeout: 20_000 }, async () => {
  const env = await runEnv([spec('s')]);
  try {
    env.sp.script = [{ hold: true }, done()];
    const feeder = (async () => {
      await waitUntil('the first dispatch', () => env.sp.dispatched().length >= 1);
      env.link.verdict({ kind: 'step_dead', step: 's', spawnN: 99, cause: 'model_hung', evidence: '' });
      env.link.verdict({ kind: 'step_dead', step: 'other', spawnN: 1, cause: 'model_hung', evidence: '' });
      await new Promise((r) => setTimeout(r, 50));
      env.link.verdict({ kind: 'step_dead', step: 's', spawnN: 1, cause: 'harness_silent', evidence: 'e' });
      env.link.verdict({ kind: 'step_dead', step: 's', spawnN: 1, cause: 'tool_hung', evidence: 'e2' });
    })();
    await run(env.d, bg());
    await feeder;
    const st = (await execOf(env)).steps!.s!;
    const infra = (st.attempts ?? []).filter((a) => a.cause === CauseInfraFailure);
    assert.deepEqual(
      infra.map((a) => a.failure_cause),
      [FailHarnessSilent],
      'one failure record per dispatch (the first verdict)',
    );
    assert.equal(Number(st.supervision?.failure_count), 1);
    assert.equal(env.sp.runs[0]!.terminated, true, 'the verdict kills the step process');
    assert.equal(env.log.count('step_dead'), 1, 'step_dead consumed once');
    assert.ok(env.log.count('verdict_stale') >= 2, 'stale verdicts are reported discarded');
  } finally {
    await env.cleanup();
  }
});

test('TestResultThatRacedAVerdictWins', { timeout: 20_000 }, async () => {
  const env = await runEnv([spec('s')]);
  try {
    env.sp.script = [done()];
    env.link.verdict({ kind: 'step_dead', step: 's', spawnN: 1, cause: 'model_hung', evidence: '' });
    await run(env.d, bg());
    const st = (await execOf(env)).steps!.s!;
    assert.equal(st.status, capsule.StepDone);
    assert.equal(st.supervision ?? null, null, 'a delivered result stands');
  } finally {
    await env.cleanup();
  }
});

test('TestDriverStalledVerdictEndsRunForRelaunch', { timeout: 20_000 }, async () => {
  const env = await runEnv([spec('s')]);
  try {
    env.sp.script = [done()];
    env.link.verdict({ kind: 'driver_stalled', durationMs: 11 * 60_000, phase: 'between_steps' });
    await assert.rejects(run(env.d, bg()), (e) => e === ErrDriverStalled);
    assert.deepEqual(env.sp.dispatched(), [], 'a stalled driver dispatches nothing');
  } finally {
    await env.cleanup();
  }
});

test('TestCancellationIsNotAFailureAndStaysUncounted', { timeout: 20_000 }, async () => {
  const env = await chainEnv('s', 'a', 'b');
  try {
    env.sp.script = [{ hold: true }];
    const ctl = new AbortController();
    const p = run(env.d, ctl.signal).then(
      () => null,
      (e: unknown) => e,
    );
    await waitUntil('dispatch', () => env.sp.dispatched().length === 1);
    ctl.abort();
    const err = await p;
    let canceled = false;
    for (let e: unknown = err; e; e = (e as { cause?: unknown }).cause) if ((e as Error).name === 'AbortError') canceled = true;
    assert.ok(canceled, `run = ${String(err)}`);
    const st = (await execOf(env)).steps!.s!;
    assert.equal(Number(st.supervision?.failure_count ?? 0), 0, 'a cancellation is not a failure');
    assert.ok(!(st.attempts ?? []).some((a) => a.cause === CauseInfraFailure), 'nothing archived');
  } finally {
    await env.cleanup();
  }
});

test('TestFactsOutOnTheContract', { timeout: 20_000 }, async () => {
  const env = await chainEnv('grill', 'm1');
  try {
    env.sp.script = [done()];
    await run(env.d, bg());
    const kinds: string[] = [];
    const versions: number[] = [];
    for (const f of env.link.facts.drain()) {
      switch (f.kind) {
        case 'step_started':
          kinds.push(`started#${f.spawnN}(${f.step},${f.model})`);
          assert.ok(f.harness === 'pi' && (f.thresholds.silenceMs ?? 0) > 0 && f.startedAt !== undefined, `step_started fields: ${JSON.stringify(f)}`);
          break;
        case 'step_ended':
          kinds.push(`ended#${f.spawnN}(${f.outcome})`);
          break;
        case 'step_waiting_human':
          kinds.push(`waiting(${f.questionId})`);
          break;
        case 'exec_committed':
          versions.push(f.version);
          break;
      }
    }
    assert.deepEqual(kinds, ['started#1(grill,m1)', 'ended#1(result)']);
    assert.ok(versions.length > 0, 'every committed transition announces its version');
    for (let i = 1; i < versions.length; i++) assert.ok(versions[i]! > versions[i - 1]!, `versions increase: ${versions}`);
  } finally {
    await env.cleanup();
  }
});

test('TestEventAppendFailureNeverBreaksTheRun', { timeout: 20_000 }, async () => {
  const failing: driver.EventLogger = { append: async () => Promise.reject(new Error('log down')) };
  const env = await runEnv([spec('s')], (c) => void (c.log = failing));
  try {
    env.sp.script = [exitErr(1, ''), done()];
    await run(env.d, bg());
    assert.equal((await execOf(env)).workflow_status, StatusCompleted, 'execution.json stays the authority');
  } finally {
    await env.cleanup();
  }
});

test('TestStartupDeathWithModelStderrAdvancesCandidate', { timeout: 20_000 }, async () => {
  const env = await chainEnv('s', 'a', 'b');
  try {
    env.sp.script = [
      {
        spawnErr: new Error(
          'runtime: initial prompt injection failed (process torn down): write |1: broken pipe; harness stderr: Error: model "a" not found',
        ),
      },
      done(),
    ];
    await run(env.d, bg());
    assert.deepEqual(models(env), ['a', 'b'], 'a startup model fault advances the candidate');
  } finally {
    await env.cleanup();
  }
});

for (const [name, fn, want] of [
  ['TestStepFailureArchivesTreeHash', async () => 'hash-from-probe', 'hash-from-probe'],
  ['TestStepFailureTreeHashErrorRecordsNone', async () => Promise.reject(new Error('hashing unavailable')), undefined],
] as const) {
  test(name, { timeout: 20_000 }, async () => {
    const old = treeHashSeams.fn;
    treeHashSeams.fn = fn as (dir: string) => Promise<string>;
    const env = await runEnv([spec('s')], (c) => void (c.link = null));
    try {
      env.sp.script = [{ err: new ExitedError({ step: 's', exitCode: 0, turnOK: true }) }, done()];
      await run(env.d, bg());
      const at = (await execOf(env)).steps!.s!.attempts ?? [];
      assert.ok(at.length > 0);
      assert.equal(at[0]!.tree_hash, want);
    } finally {
      treeHashSeams.fn = old;
      await env.cleanup();
    }
  });
}

// ---------------------------------------------------------------------------
// D2e: the remaining tests of supervision_test.go, by name.

const MIN = 60_000;

test('TestHumanContinueResetsCounter', { timeout: 20_000 }, async () => {
  const env = await runEnv([spec('s')]);
  try {
    env.sp.script = [failEntryFor(FailExitOther), failEntryFor(FailExitOther), failEntryFor(FailExitOther)];
    await run(env.d, bg());
    assert.equal((await execOf(env)).workflow_status, StatusBlocked, 'setup: the step must be blocked');
    await resumeCurrent(env.d);
    const x = await execOf(env);
    assert.equal(x.workflow_status, StatusRunning, 'continue must unblock');
    assert.equal(x.blocked_reason ?? '', '', 'continue must clear the reason');
    // Go dereferences Supervision here: it is present after the continue
    const sup = x.steps!.s!.supervision;
    assert.ok(sup !== undefined && sup !== null, 'the continue keeps the supervision record');
    assert.equal(Number(sup.failure_count ?? 0), 0, 'a human continue resets the counter');
  } finally {
    await env.cleanup();
  }
});

test('TestGateRewindIntoStepResetsLedger', { timeout: 20_000 }, async () => {
  const env = await runEnv([spec('fix'), gateSpec('review', 'fix')]);
  try {
    env.sp.script = [
      failEntryFor(FailExitOther), // fix fails once
      done(),
      gateFAIL(), // the gate FAILs: rewind into fix
      { hold: true },
    ];
    const ctl = new AbortController();
    const running = run(env.d, ctl.signal).catch(() => undefined);
    await waitUntil('the post-rewind fix dispatch', () => env.sp.dispatched().length >= 4);
    ctl.abort();
    await running;
    const st = (await execOf(env)).steps!.fix!;
    assert.equal(st.supervision ?? null, null, `a gate rewind into the step resets its failure ledger: ${JSON.stringify(st.supervision)}`);
  } finally {
    await env.cleanup();
  }
});

test('TestRelaxedBoundsSurviveRestart', { timeout: 20_000 }, async () => {
  // the persisted relaxed Y/T are re-sent on step_started after a restart (a new driver over the same
  // execution.json), and the restart re-dispatch is NOT a counted failure
  const env = await runEnv([spec('s')]);
  try {
    env.sp.script = [{ hold: true }, { hold: true }];
    const ctl = new AbortController();
    const feeding = (async () => {
      await waitUntil('dispatch 1', () => env.sp.dispatched().length >= 1);
      env.link.verdict({ kind: 'step_dead', step: 's', spawnN: 1, cause: CauseStepTimeoutLongTask, evidence: 'x' });
    })();
    const running = run(env.d, ctl.signal).catch(() => undefined);
    await waitUntil('second dispatch', () => env.sp.dispatched().length >= 2);
    ctl.abort(); // the daemon goes away mid-dispatch
    await running;
    await feeding;

    // restart: a fresh driver over the same file
    const sp2 = new FakeSpawner([done()]);
    const link2 = new Link('wi_run');
    const d2 = await newDriver({
      wi: { id: 'wi_run', capsuleDir: dirname(env.execPath), bundleName: 'b' },
      execPath: env.execPath,
      workflow: testLane(4, spec('s')),
      spawner: sp2,
      link: link2,
      spawnN: spawnN(env.d),
      limits: { stepTimeoutMs: 60 * MIN },
    });
    await run(d2, bg());
    let th: StepStarted['thresholds'] | null = null;
    for (const f of link2.facts.drain()) if (f.kind === 'step_started') th = f.thresholds;
    // the first run's T (90m default) doubled
    assert.equal(th?.stepTimeoutMs, 180 * MIN, `after a restart step_started must carry the relaxed T (3h), got ${JSON.stringify(th)}`);
    const st = (await execOf(env)).steps!.s!;
    assert.equal(Number(st.supervision?.failure_count), 1, `restart must not count: ${JSON.stringify(st.supervision)}`);
  } finally {
    await env.cleanup();
  }
});

test('TestStepTimeoutAccumulatesAcrossDispatches', { timeout: 20_000 }, async () => {
  // T runs over the step's CUMULATIVE runtime: the second dispatch is told how much of T earlier dispatches already
  // used. The clock advances 7 minutes on every reading, so each dispatch "takes" 7m.
  let tick = 0;
  const env = await runEnv([spec('s')], (c) => {
    c.now = () => new Date(1_000_000_000 + ++tick * 7 * MIN);
  });
  try {
    env.sp.script = [exitErr(1, ''), done()];
    await run(env.d, bg());
    const started = env.link.facts.drain().filter((f): f is StepStarted => f.kind === 'step_started');
    assert.equal(started.length, 2, 'step_started facts');
    assert.equal(started[0]!.thresholds.priorRuntimeMs ?? 0, 0, 'the first dispatch has no prior runtime');
    const prior = started[1]!.thresholds.priorRuntimeMs ?? 0;
    assert.ok(prior >= 7 * MIN, `second dispatch prior runtime ${prior}ms, want at least the first dispatch's 7m`);
    const wall = Number((await execOf(env)).steps!.s!.budget_consumed?.wall_ms ?? 0);
    assert.ok(wall >= 7 * MIN, `the finished dispatches' wall time must be booked: ${wall}ms`);
  } finally {
    await env.cleanup();
  }
});

// budget.wall_minutes is the ONLY per-step threshold face left (polyforge#147 C5 retired the per-step
// silence_minutes / tool_minutes overrides; the global defaults hold for every step).
test('TestStepOverridesFromWorkflowFrontmatter', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'd2e-thr-'));
  try {
    const bundle = writeLane(
      join(dir, 'workflows'),
      'b',
      'steps:\n' + '  - { id: slow, budget: { wall_minutes: 45 } }\n' + '  - { id: small, budget: { wall_minutes: 15 } }\n' + '  - { id: plain }\n',
    );
    const wf = await loadWorkflow(bundle);
    assert.equal(wf.step('slow')?.wallMinutes, 45, `overrides parsed as ${JSON.stringify(wf.step('slow'))}`);
    const d: DriverCore = await newDriver({
      wi: { id: 'wi', capsuleDir: dir, bundleName: 'b' },
      bundleDir: bundle,
      workflow: wf,
      spawner: new FakeSpawner(),
      limits: { toolMs: 30 * MIN, stepTimeoutMs: 90 * MIN },
    });
    const th = effectiveThresholdsLocked(d, 'slow', GranularityToken);
    const small = effectiveThresholdsLocked(d, 'small', GranularityToken);
    const plain = effectiveThresholdsLocked(d, 'plain', GranularityToken);
    const msg = effectiveThresholdsLocked(d, 'plain', GranularityMessage);
    // T = max(3 x wall_minutes, global default): wall_minutes is an estimate
    assert.equal(small.stepTimeoutMs, 90 * MIN, 'a 15m estimate must not shrink T below the 90m global default');
    assert.deepEqual(
      [th.stepTimeoutMs, th.silenceMs, th.toolMs],
      [135 * MIN, 10 * MIN, 30 * MIN],
      'slow step thresholds (only the wall estimate is honored)',
    );
    assert.deepEqual([plain.stepTimeoutMs, plain.toolMs, plain.silenceMs], [90 * MIN, 30 * MIN, 10 * MIN], 'plain step takes the global defaults');
    assert.equal(msg.silenceMs, 30 * MIN, 'a message-level harness defaults X to 30m');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * Whether d's transition lock is free right now (Go d.mu.TryLock): a probe section runs at once when nothing holds
 * the lock; held, it waits behind the holder and the bound answers false (the probe then runs later, harmlessly).
 */
async function lockFree(d: DriverCore, boundMs = 500): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), boundMs)));
  try {
    return await Promise.race([d.mu.run(() => true), bound]);
  } finally {
    clearTimeout(timer);
  }
}

// The hash reads the filesystem, so it must run with the driver's transition lock free (AGENTS.md: no I/O under
// the job-table lock). The probe only succeeds when it can take d.mu itself.
test('TestTreeHashRunsOffTheDriverLock', { timeout: 20_000 }, async () => {
  const env = await runEnv([spec('s')], (c) => void (c.link = null));
  const old = treeHashSeams.fn;
  try {
    let sawLockFree = false;
    treeHashSeams.fn = async () => {
      if (await lockFree(env.d)) sawLockFree = true;
      return 'lock-probe-hash';
    };
    env.sp.script = [{ err: new ExitedError({ step: 's', exitCode: 0, turnOK: true }) }, done()];
    await run(env.d, bg());
    assert.ok(sawLockFree, 'the tree hash probe ran while the driver lock was held (I/O under the lock)');
    const at = (await execOf(env)).steps!.s!.attempts ?? [];
    assert.ok(at.length > 0);
    assert.equal(at[0]!.tree_hash, 'lock-probe-hash', 'the archive must carry the probe hash');
  } finally {
    treeHashSeams.fn = old;
    await env.cleanup();
  }
});
